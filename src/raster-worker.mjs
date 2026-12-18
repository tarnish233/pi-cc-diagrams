import { existsSync, readFileSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";

const SVG_NS = "http://www.w3.org/2000/svg";
const BLOCKED_ELEMENTS = new Set(["foreignobject", "image", "feimage", "link"]);
const FRAGMENT = /^#[\p{L}\p{N}_.:-]+$/u;
const LOCAL_CSS_URL = /^url\s*\(\s*(?:"#[\p{L}\p{N}_.:-]+"|'#[\p{L}\p{N}_.:-]+'|#[\p{L}\p{N}_.:-]+)\s*\)/iu;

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

function fonts() {
  if (process.platform === "darwin") {
    // Keep Latin styling and a CJK fallback without scanning all system fonts.
    // Hiragino Sans GB is substantially faster than STHeiti for text-heavy SVGs.
    const hiragino = "/System/Library/Fonts/Hiragino Sans GB.ttc";
    const cjk = existsSync(hiragino) ? hiragino : "/System/Library/Fonts/STHeiti Medium.ttc";
    const paths = ["/System/Library/Fonts/Helvetica.ttc", cjk];
    if (paths.every(existsSync)) {
      return { loadSystemFonts: false, fontFiles: paths, defaultFontFamily: "Helvetica", sansSerifFamily: "Helvetica" };
    }
  }
  return { loadSystemFonts: true };
}

try {
  const original = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(0));
  const svg = staticPreviewSource(original);
  // Probe intrinsic dimensions cheaply before loading fonts or allocating pixels.
  const { width, height } = new Resvg(svg, { font: { loadSystemFonts: false } });
  if (!Number.isFinite(width * height) || width < 1 || height < 1) throw new Error("Invalid SVG dimensions");
  const scale = Math.min(1.5, 1799 / width, 1799 / height, Math.sqrt(1_950_000 / (width * height)));
  const image = new Resvg(svg, { font: fonts(), fitTo: { mode: "zoom", value: scale } });
  process.stdout.write(image.render().asPng());
} catch (error) {
  process.stderr.write(String(error?.message ?? error).slice(0, 360));
  process.exitCode = 1;
}
