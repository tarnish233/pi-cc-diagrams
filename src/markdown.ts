import { isAbsolute, posix, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Marked } from "marked";

const marked = new Marked({ gfm: true });
const MAX_MARKDOWN_LENGTH = 192 * 1024;

export interface SvgReference {
  start: number;
  end: number;
  path: string;
  label: string;
}

export function normalizeMarkdown(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function scanSource(markdown: string, streaming: boolean): string {
  if (markdown.length > MAX_MARKDOWN_LENGTH || !markdown.includes("![")) return "";
  const source = normalizeMarkdown(markdown);
  if (!streaming) return source;
  // Nothing after the last complete paragraph can be known to be standalone yet.
  const boundary = source.lastIndexOf("\n\n");
  return boundary < 0 ? "" : source.slice(0, boundary + 2);
}

export function isRelativeSvgPath(path: string): boolean {
  return path.length > 0 && path.length <= 1024 && /\.svg$/i.test(path) &&
    !isAbsolute(path) && !/[:\\?#\u0000-\u001f\u007f]/.test(path) &&
    !path.split("/").includes("..");
}

export function normalizeSvgPath(path: string): string | undefined {
  return isRelativeSvgPath(path) ? posix.normalize(path) : undefined;
}

function svgPath(href: string): string | undefined {
  try {
    return normalizeSvgPath(decodeURIComponent(href));
  } catch {
    return undefined;
  }
}

// Accept only top-level image paragraphs. Code samples, lists, quotes and
// mixed prose stay untouched, even when they contain a valid local path.
export function findSvgReferences(source: string): SvgReference[] {
  if (!source.includes("![")) return [];
  let cursor = 0;
  const references: SvgReference[] = [];
  for (const block of marked.lexer(source)) {
    if (!source.startsWith(block.raw, cursor)) return [];
    const start = cursor;
    cursor += block.raw.length;
    if (block.type !== "paragraph") continue;
    const image = block.tokens?.[0];
    if (image?.type !== "image" || !image.raw.startsWith("![") || block.raw.trim() !== image.raw.trim()) continue;
    const path = svgPath(image.href);
    if (!path) continue;
    const offset = start + block.raw.indexOf(image.raw);
    references.push({ start: offset, end: offset + image.raw.length, path, label: image.text });
  }
  return references;
}

export function svgLink(reference: SvgReference, cwd?: string): string {
  const safeText = (text: string) => text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[\\`*_[\]<>!~]/g, "\\$&");
  const label = safeText(reference.label.trim() || "SVG");
  const path = safeText(reference.path);
  try {
    const href = cwd ? pathToFileURL(resolve(cwd, reference.path)).href : `./${encodeURI(reference.path)}`;
    return `[${label} · ${path}](<${href}>)`;
  } catch {
    return `${label} · ${path}`;
  }
}
