import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Resvg } from "@resvg/resvg-js";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";

const SVG_NS = "http://www.w3.org/2000/svg";
const BLOCKED_ELEMENTS = new Set(["foreignobject", "image", "feimage", "link"]);
const FRAGMENT = /^#[\p{L}\p{N}_.:-]+$/u;
const LOCAL_CSS_URL = /^url\s*\(\s*(?:"#[\p{L}\p{N}_.:-]+"|'#[\p{L}\p{N}_.:-]+'|#[\p{L}\p{N}_.:-]+)\s*\)/iu;
const FONT_EXT = /\.(?:ttf|otf|ttc)$/i;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a", "hex");

function checkStyle(value) {
  const css = value.replace(/\/\*[\s\S]*?\*\//g, "");
  if (/\\|@\s*(?:import|font-face)\b/i.test(css)) throw new Error("External SVG styles are not supported");
  for (const match of css.matchAll(/\burl\s*\(/gi)) {
    if (!LOCAL_CSS_URL.test(css.slice(match.index))) throw new Error("Nonlocal SVG URL");
  }
}

function staticPreviewSource(svg) {
  if (/<!\s*(?:doctype|entity)\b|<\?(?!xml\s)/i.test(svg)) throw new Error("SVG declarations are not supported");
  const document = new DOMParser({ onError: (_level, message) => { throw new Error(message); } })
    .parseFromString(svg, "image/svg+xml");
  const root = document.documentElement;
  if (root?.localName !== "svg" || root.namespaceURI !== SVG_NS) throw new Error("Not an SVG document");

  // Keep the original file intact. resvg only sees a static copy, with no
  // scripts, event handlers, or navigation targets from the interactive SVG.
  for (const script of Array.from(root.getElementsByTagName("*")).filter((el) => el.localName.toLowerCase() === "script")) {
    script.parentNode?.removeChild(script);
  }
  for (const element of [root, ...Array.from(root.getElementsByTagName("*"))]) {
    const name = element.localName.toLowerCase();
    if (element.namespaceURI !== SVG_NS || BLOCKED_ELEMENTS.has(name)) throw new Error(`Unsupported SVG element: ${name}`);
    if (name === "style") checkStyle(element.textContent ?? "");
    for (const attribute of Array.from(element.attributes)) {
      const key = attribute.localName.toLowerCase();
      if (key.startsWith("on") || (name === "a" && key === "href")) {
        element.removeAttributeNode(attribute);
        continue;
      }
      if (key === "base") throw new Error("Unsupported SVG attribute");
      if ((key === "href" || key === "src") && !FRAGMENT.test(attribute.value.trim())) {
        throw new Error("Nonlocal SVG reference");
      }
      if (key === "style" || /url|\\|\/\*/i.test(attribute.value)) checkStyle(attribute.value);
    }
  }
  return new XMLSerializer().serializeToString(root);
}

function collectFonts(dir, depth = 0, out = []) {
  if (depth > 3 || !existsSync(dir)) return out;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectFonts(full, depth + 1, out);
    else if (entry.isFile() && FONT_EXT.test(entry.name)) out.push(full);
  }
  return out;
}

function fonts() {
  if (process.platform === "darwin") {
    // Keep Latin styling, monospace, and a CJK fallback without scanning all system fonts.
    // Hiragino Sans GB is substantially faster than STHeiti for text-heavy SVGs.
    const hiragino = "/System/Library/Fonts/Hiragino Sans GB.ttc";
    const cjk = existsSync(hiragino) ? hiragino : "/System/Library/Fonts/STHeiti Medium.ttc";
    const menlo = "/System/Library/Fonts/Menlo.ttc";
    const paths = ["/System/Library/Fonts/Helvetica.ttc", cjk];
    if (paths.every(existsSync)) {
      const hasMenlo = existsSync(menlo);
      return {
        loadSystemFonts: false,
        fontFiles: hasMenlo ? [...paths, menlo] : paths,
        defaultFontFamily: "Helvetica",
        sansSerifFamily: "Helvetica",
        ...(hasMenlo ? { monospaceFamily: "Menlo" } : {}),
      };
    }
  }
  if (process.platform === "linux") {
    const linuxFiles = [
      ...collectFonts(join(homedir(), ".local/share/fonts")),
      ...[
        "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSansMono-Bold.ttf",
      ].filter(existsSync),
    ];
    const uniqueFiles = [...new Set(linuxFiles)];
    if (uniqueFiles.length) {
      const hasDejaVu = uniqueFiles.some((p) => p.endsWith("DejaVuSans.ttf"));
      return {
        loadSystemFonts: false,
        fontFiles: uniqueFiles,
        ...(hasDejaVu ? { defaultFontFamily: "DejaVu Sans", sansSerifFamily: "DejaVu Sans", monospaceFamily: "DejaVu Sans Mono" } : {}),
      };
    }
  }
  return { loadSystemFonts: true };
}

function renderWithCli(svg, scale, fontCfg) {
  const override = process.env.PI_CC_DIAGRAMS_RESVG?.trim();
  if (override === "none") return null;
  const candidates = [...new Set([
    override || null,
    "resvg",
    "/opt/homebrew/bin/resvg",
    "/usr/local/bin/resvg",
  ].filter(Boolean))];

  const args = ["--quiet", "--zoom", String(scale)];
  if (fontCfg.loadSystemFonts === false) args.push("--skip-system-fonts");
  for (const file of fontCfg.fontFiles ?? []) args.push("--use-font-file", file);
  if (fontCfg.defaultFontFamily) args.push("--font-family", fontCfg.defaultFontFamily);
  if (fontCfg.sansSerifFamily) args.push("--sans-serif-family", fontCfg.sansSerifFamily);
  if (fontCfg.monospaceFamily) args.push("--monospace-family", fontCfg.monospaceFamily);
  args.push("-", "-c");

  for (const bin of candidates) {
    if (isAbsolute(bin) && !existsSync(bin)) continue;
    const res = spawnSync(bin, args, { input: svg, maxBuffer: 2 * 1024 * 1024, timeout: 7500 });
    if (res.status === 0 && Buffer.isBuffer(res.stdout) && res.stdout.length >= 24 && res.stdout.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) {
      return res.stdout;
    }
    if (res.error?.code === "ENOENT") continue;
    // Any non-ENOENT CLI incompatibility falls back cleanly to @resvg/resvg-js.
    return null;
  }
  return null;
}

try {
  const original = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0));
  const svg = staticPreviewSource(original);
  // Probe intrinsic dimensions cheaply before loading fonts or allocating pixels.
  const { width, height } = new Resvg(svg, { font: { loadSystemFonts: false } });
  if (!Number.isFinite(width * height) || width < 1 || height < 1) throw new Error("Invalid SVG dimensions");
  const scale = Math.min(1.5, 1799 / width, 1799 / height, Math.sqrt(1_950_000 / (width * height)));
  const fontCfg = fonts();
  const png = renderWithCli(svg, scale, fontCfg)
    ?? new Resvg(svg, { font: fontCfg, fitTo: { mode: "zoom", value: scale } }).render().asPng();
  process.stdout.write(png);
} catch (error) {
  process.stderr.write(String(error?.message ?? error).slice(0, 360));
  process.exitCode = 1;
}
