import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MAX_SVG_BYTES, PreviewCache, rasterizeSvg, readProjectSvg } from "../src/preview.ts";

const document = (body, width = 120, height = 80) => Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 120 80">${body}</svg>`,
);
const rect = (color) => `<rect width="120" height="80" fill="${color}"/>`;
const signature = Buffer.from("89504e470d0a1a0a", "hex");

async function temp(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cc-diagrams-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("rasterizes the bundled example and limits large intrinsic dimensions", async () => {
  const sample = await readFile(new URL("../examples/architecture.svg", import.meta.url));
  const png = await rasterizeSvg(sample);
  assert.ok(png.subarray(0, 8).equals(signature));
  assert.equal(png.readUInt32BE(16), 1440);
  assert.equal(png.readUInt32BE(20), 720);
  const large = await rasterizeSvg(document(rect("blue"), 8000, 6000));
  assert.ok(large.readUInt32BE(16) <= 1800 && large.readUInt32BE(20) <= 1800);
  assert.ok(large.readUInt32BE(16) * large.readUInt32BE(20) < 2_000_000);
});

test("ignores SVG scripts and event handlers in the PNG preview", async () => {
  const blue = document(rect("blue"));
  const interactive = document([
    '<script><![CDATA[document.querySelector("rect").setAttribute("fill", "red");]]></script>',
    '<rect width="120" height="80" fill="blue" onclick="this.setAttribute(\'fill\', \'red\')"/>',
  ].join(""));
  assert.deepEqual(await rasterizeSvg(interactive), await rasterizeSvg(blue));
});

test("rejects unsupported SVG rather than loading resources or silently dropping HTML labels", async () => {
  await assert.rejects(rasterizeSvg(document('<use href="file:///etc/hosts"/>')), /Nonlocal SVG reference/);
  await assert.rejects(rasterizeSvg(document('<style>.edge{fill:url(https://example.test/image)}</style>')), /Nonlocal SVG URL/);
  await assert.rejects(rasterizeSvg(document('<foreignObject width="30" height="30"/>')), /foreignobject/);
  await assert.rejects(rasterizeSvg(Buffer.from('<!DOCTYPE svg><svg xmlns="http://www.w3.org/2000/svg"/>')), /declarations/);
  await assert.rejects(rasterizeSvg(Buffer.alloc(MAX_SVG_BYTES + 1)), /size limit/);
  const aborter = new AbortController();
  const pending = rasterizeSvg(document(rect("blue")), aborter.signal);
  aborter.abort();
  await assert.rejects(pending, /cancelled/);
});

test("reads only small regular project files and rejects symlink escapes", async (t) => {
  const project = await temp(t);
  const unrelated = await temp(t);
  const svg = document(rect("blue"));
  const outside = join(unrelated, "outside.svg");
  await writeFile(join(project, "ok.svg"), svg);
  await writeFile(outside, svg);
  await symlink(outside, join(project, "escape.svg"));
  await writeFile(join(project, "huge.svg"), Buffer.alloc(MAX_SVG_BYTES + 1));
  assert.deepEqual(await readProjectSvg(project, "./ok.svg"), svg);
  await assert.rejects(readProjectSvg(project, "escape.svg"), /outside the project/);
  await assert.rejects(readProjectSvg(project, outside), /project-relative/);
  await assert.rejects(readProjectSvg(project, "huge.svg"), /small regular file/);
});

test("coalesces conversions, reuses identical content and invalidates a changed or missing SVG", async (t) => {
  const project = await temp(t);
  let changes = 0;
  const cache = new PreviewCache(project, () => { changes++; });
  t.after(() => cache.close());
  const path = join(project, "arch.svg");
  await writeFile(path, document(rect("blue")));
  const firstJob = cache.prepare("arch.svg");
  assert.equal(cache.prepare("arch.svg"), firstJob);
  await firstJob;
  const first = cache.get("arch.svg");
  assert.ok(first?.base64);
  assert.equal(changes, 1);
  await cache.prepare("arch.svg");
  assert.equal(cache.get("arch.svg"), first);
  assert.equal(changes, 1);
  await writeFile(path, document(rect("red")));
  await cache.prepare("arch.svg");
  assert.notEqual(cache.get("arch.svg")?.digest, first.digest);
  assert.equal(changes, 2);
  await rm(path);
  await cache.prepare("arch.svg");
  assert.equal(cache.get("arch.svg"), undefined);
  assert.equal(changes, 3);
  cache.close();
  assert.equal(cache.prepare("arch.svg"), undefined);
});

test("falls back cleanly to @resvg/resvg-js when resvg CLI is disabled", async (t) => {
  const previous = process.env.PI_CC_DIAGRAMS_RESVG;
  process.env.PI_CC_DIAGRAMS_RESVG = "none";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_CC_DIAGRAMS_RESVG;
    else process.env.PI_CC_DIAGRAMS_RESVG = previous;
  });
  const sample = await readFile(new URL("../examples/architecture.svg", import.meta.url));
  const png = await rasterizeSvg(sample);
  assert.ok(png.subarray(0, 8).equals(signature));
  assert.equal(png.readUInt32BE(16), 1440);
  assert.equal(png.readUInt32BE(20), 720);
});
