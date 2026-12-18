import { getCellDimensions, Image } from "@earendil-works/pi-tui";
import { findSvgReferences, normalizeMarkdown, scanSource, svgLink } from "./markdown.ts";
import type { Preview } from "./preview.ts";

export const MAX_IMAGES_PER_REPLY = 2;
const DEFAULT_IMAGE_WIDTH_CELLS = 60; // Match Pi’s default inline image width.
const MAX_PREVIEW_HEIGHT_CELLS = 28;

interface InlineOptions {
  streaming: boolean;
  width: number;
  imageWidth: number | undefined;
  cwd?: string;
  lookup: (path: string) => Preview | undefined;
  liveImages?: Map<string, Image>;
}

function imageMarkdown(image: Image, width: number): string {
  const [sequence, ...rows] = image.render(width);
  if (!sequence?.includes("\x1b_G")) return "";
  // Pi's Markdown passes Kitty lines through unwrapped. Use explicit hard
  // breaks to reserve the additional rows that Image.render() asks for.
  return sequence + "  \n\x1b[0m".repeat(rows.length);
}

export function inlineSvgMarkdown(markdown: string, options: InlineOptions): string {
  const source = scanSource(markdown, options.streaming);
  if (!source) return markdown;
  const refs = findSvgReferences(source);
  if (refs.length === 0) return markdown;

  const text = normalizeMarkdown(markdown);
  const { widthPx, heightPx } = getCellDimensions();
  const preferredWidth = options.imageWidth ?? DEFAULT_IMAGE_WIDTH_CELLS;
  let result = "";
  let cursor = 0;
  for (const [index, ref] of refs.entries()) {
    result += text.slice(cursor, ref.start);
    const preview = index < MAX_IMAGES_PER_REPLY && options.width >= 24 ? options.lookup(ref.path) : undefined;
    if (preview) {
      // Pi's Image fits these bounds to the pane. Also bound both axes by the
      // PNG's own pixels so a small preview is not stretched to the cell limit.
      const maxWidthCells = Math.max(1, Math.min(preferredWidth, Math.floor(preview.width / widthPx)));
      const maxHeightCells = Math.max(1, Math.min(MAX_PREVIEW_HEIGHT_CELLS, Math.floor(preview.height / heightPx)));
      // Keep streaming placements stable as text after the image grows. Every
      // occurrence gets its own Image/Kitty ID, even for a repeated SVG path.
      const key = `${index}:${ref.start}:${preview.digest}:${maxWidthCells}:${widthPx}x${heightPx}`;
      let image = options.liveImages?.get(key);
      if (!image) {
        image = new Image(
          preview.base64, "image/png", { fallbackColor: (s) => s }, { maxWidthCells, maxHeightCells },
          { widthPx: preview.width, heightPx: preview.height },
        );
        const images = options.liveImages;
        if (images) {
          images.set(key, image);
          if (images.size > 12) {
            const oldest = images.keys().next().value;
            if (oldest !== undefined) images.delete(oldest);
          }
        }
      }
      const pixels = imageMarkdown(image, options.width);
      if (pixels) result += `${pixels}\n\n`;
    }
    result += svgLink(ref, options.cwd);
    cursor = ref.end;
  }
  return result + text.slice(cursor);
}
