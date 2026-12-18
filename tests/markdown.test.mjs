import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { getCellDimensions, Markdown, setCellDimensions } from "@earendil-works/pi-tui";
import { inlineSvgMarkdown } from "../src/inline.ts";
import { findSvgReferences, scanSource } from "../src/markdown.ts";
import { rasterizeSvg } from "../src/preview.ts";

process.env.PI_IMAGE_PROTOCOL = "kitty";

const REFERENCE = "![系统架构](./docs/a.svg)";
const isImageLine = (line) => line.includes("\x1b_G");

async function makePreview(svg, digest) {
  const png = await rasterizeSvg(svg);
  return { digest, base64: png.toString("base64"), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
}

function kittySize(text) {
  const command = /\x1b_G([^;]+);/.exec(text)?.[1] ?? "";
  const fields = new Map(command.split(",").map((field) => field.split("=")));
  assert.ok(fields.has("c") && fields.has("r"), "expected a Kitty image placement");
  return [Number(fields.get("c")), Number(fields.get("r"))];
}

function paths(text, streaming = false) {
  return findSvgReferences(scanSource(text, streaming)).map((ref) => ref.path);
}

test("recognizes a complete standalone SVG reference, including a spaced path", () => {
  const source = `Intro\n\n${REFERENCE}\r\n\r\n![Next](<./docs/my diagram.SVG>)\n\nText after`;
  assert.deepEqual(paths(source), ["docs/a.svg", "docs/my diagram.SVG"]);
  assert.deepEqual(paths(source, true), ["docs/a.svg", "docs/my diagram.SVG"]);
  assert.deepEqual(paths(`Intro\n\n${REFERENCE}`, true), []);
  assert.deepEqual(paths(`Intro\n\n${REFERENCE}`), ["docs/a.svg"]);
});

test("skips code, prose, quotes, outside paths, URLs and ordinary images", () => {
  const snippets = [
    `\`\`\`markdown\n${REFERENCE}\n\`\`\``,
    `> ${REFERENCE}`,
    `- ${REFERENCE}`,
    `Text ${REFERENCE}`,
    `${REFERENCE}\ncontinued on the next line`,
    "![x](https://example.test/a.svg)",
    "![x](file:///tmp/a.svg)",
    "![x](/tmp/a.svg)",
    "![x](../a.svg)",
    "![x](docs/%2e%2e/a.svg)",
    "![x](docs/a.png)",
  ];
  for (const snippet of snippets) {
    assert.deepEqual(paths(snippet), [], snippet);
    assert.equal(inlineSvgMarkdown(snippet, { streaming: false, width: 80, lookup: () => undefined }), snippet);
  }
  const source = `Before\n\n\`\`\`mermaid\nflowchart TD\nA["Input"] --> B["Output"]\n\`\`\`\n\n${REFERENCE}\n\nAfter`;
  const transformed = inlineSvgMarkdown(source, { streaming: false, width: 80, lookup: () => undefined });
  assert.match(transformed, /```mermaid\nflowchart TD\nA\["Input"\] --> B\["Output"\]\n```/);
  assert.match(transformed, /\[系统架构 · docs\/a\.svg\]/);
  assert.doesNotMatch(transformed, /\x1b_G/);
});

test("Pi Markdown keeps two images in place, with captions and reflow", async () => {
  const source = ["第一段", REFERENCE, "中间段", REFERENCE, "末段"].join("\n\n");
  const identity = (value) => value;
  const theme = new Proxy({}, {
    get: (_target, key) => key === "codeBlockIndent" || key === "highlightCode" ? undefined : identity,
  });
  const images = new Map();
  const svg = await readFile(new URL("../examples/architecture.svg", import.meta.url));
  const preview = await makePreview(svg, "diagram");
  const markdown = new Markdown(source, 1, 0, theme, undefined, {
    transform: (text, width) => inlineSvgMarkdown(text, {
      streaming: false, width, lookup: () => preview, liveImages: images,
    }),
  });
  const layouts = [];
  for (const width of [100, 42, 100]) {
    const lines = markdown.render(width);
    const ids = lines.map((line, index) => isImageLine(line) ? index : -1).filter((i) => i >= 0);
    const [before, middle, after] = ["第一段", "中间段", "末段"].map((text) => lines.findIndex((line) => line.includes(text)));
    assert.equal(ids.length, 2);
    assert.ok(before >= 0 && before < ids[0] && ids[0] < middle && middle < ids[1] && ids[1] < after);
    assert.notEqual(lines[ids[0]], lines[ids[1]]);
    layouts.push(middle - ids[0]);
  }
  assert.ok(layouts[0] > layouts[1]);
  assert.equal(layouts[0], layouts[2]);
  assert.equal(markdown.render(20).some(isImageLine), false);
  assert.ok(source.includes(REFERENCE));
});

test("new previews fit the pane and Pi's preferred width without enlarging the PNG", async (t) => {
  const previous = getCellDimensions();
  t.after(() => setCellDimensions(previous));
  setCellDimensions({ widthPx: 10, heightPx: 20 });
  const create = (width, height) => makePreview(Buffer.from(
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
    '"><rect width="100%" height="100%" fill="blue"/></svg>',
  ), width + 'x' + height);
  const [small, wide, tall] = await Promise.all([create(200, 80), create(720, 240), create(540, 720)]);
  const liveImages = new Map();
  const render = (preview, width = 160, imageWidth) => inlineSvgMarkdown(REFERENCE + "\n\n", {
    streaming: true, width, imageWidth, lookup: () => preview, liveImages,
  });

  assert.deepEqual(kittySize(render(small)), [30, 6]);
  assert.equal(kittySize(render(wide))[0], 60);
  assert.equal(kittySize(render(wide, 35))[0], 33);
  assert.equal(kittySize(render(wide, 160, 42))[0], 42);
  assert.equal(kittySize(render(wide, 160, 80))[0], 80);
  assert.deepEqual(kittySize(render(tall)), [42, 28]);

  const png = [...render(wide).matchAll(/\x1b_G[^;]+;([A-Za-z0-9+/=]+)\x1b\\/g)]
    .map((chunk) => chunk[1]).join("");
  assert.equal(png, wide.base64, "display sizing must not resample the PNG");

  // A late cell-size report must not reuse the previous streaming placement.
  setCellDimensions({ widthPx: 10, heightPx: 16 });
  assert.deepEqual(kittySize(render(tall)), [34, 28]);
});
