import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { setImmediate as afterIo } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { Markdown } from "@earendil-works/pi-tui";
import diagrams from "../index.ts";
import { PreviewCache } from "../src/preview.ts";

process.env.PI_IMAGE_PROTOCOL = "kitty";
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const REFERENCE = "![系统架构](./examples/architecture.svg)";
const reply = (text, stopReason = "pending") => ({ role: "assistant", content: [{ type: "text", text }], stopReason });
const renderContext = (isStreaming = false) => ({ messageType: "assistant", isStreaming, availableWidth: 100 });

function harness(t, { branch = [], mode = "tui", model = { input: ["text", "image"] }, tui = { invalidate() {}, requestRender() {} } } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const widgets = new Map();
  let render;
  const settings = {};
  const pi = {
    getSettings: () => settings,
    on: (name, callback) => handlers.set(name, callback),
    registerTool: (definition) => tools.set(definition.name, definition),
    registerMarkdownTransformer: (callback, options) => {
      assert.deepEqual(options, { messageTypes: ["assistant"] });
      render = callback;
    },
  };
  diagrams(pi);
  const ui = {
    setWidget(key, factory, options) {
      widgets.get(key)?.component.dispose?.();
      if (factory) widgets.set(key, { component: factory(tui), options });
      else widgets.delete(key);
    },
  };
  const ctx = { cwd: ROOT, mode, model, ui, sessionManager: { getBranch: () => branch } };
  const dispatch = (name, event) => handlers.get(name)(event, ctx);
  const emit = (name, message) => dispatch(name, { message });
  const review = (id, path, signal) => tools.get("diagram_preview").execute(id, { path }, signal, undefined, ctx);
  t.after(() => emit("session_shutdown"));
  return { dispatch, emit, render, review, settings, tools, widgets };
}

test("adds the bundled guidance as one prompt section, preserving existing instructions", async (t) => {
  const active = harness(t);
  const event = {
    systemPrompt: "Existing system prompt, including AGENTS.md",
    systemPromptOptions: { sections: { project: "Keep this" } },
  };
  const guidance = (await readFile(new URL("../guidance.md", import.meta.url), "utf8")).trim();
  assert.equal(active.dispatch("before_agent_start", event), undefined);
  active.dispatch("before_agent_start", event);
  assert.equal(event.systemPrompt, "Existing system prompt, including AGENTS.md");
  assert.deepEqual(event.systemPromptOptions.sections, { project: "Keep this", pi_cc_diagrams: guidance });
  assert.match(guidance, /A\["标签"\]/);
  assert.match(guidance, /!\[图名\]\(\.\/docs\/diagrams\/architecture\.svg\)/);
  assert.match(guidance, /直线流程不画图/);
  assert.match(guidance, /接收 → 校验 → 入队/);
  assert.match(guidance, /用户明确要求图/);
  assert.match(guidance, /先预检，再交付/);
  assert.match(guidance, /`diagram_preview`/);
  assert.match(guidance, /白底浅色画布/);
  assert.ok(guidance.length <= 650, `guidance.md too large: ${guidance.length} chars`);
  const previewTool = active.tools.get("diagram_preview");
  const previewSize = JSON.stringify({ name: previewTool.name, description: previewTool.description, parameters: previewTool.parameters }).length;
  assert.ok(previewSize <= 400, `diagram_preview schema too large: ${previewSize} chars`);
});

test("does not add diagram guidance outside preview mode or to a forced prompt", (t) => {
  const rpc = harness(t, { mode: "rpc" });
  const event = { systemPromptOptions: {} };
  rpc.dispatch("before_agent_start", event);
  assert.deepEqual(event.systemPromptOptions, {});

  const tui = harness(t);
  const custom = { systemPromptOptions: { forceSystemPrompt: "Exact prompt" } };
  tui.dispatch("before_agent_start", custom);
  assert.deepEqual(custom.systemPromptOptions, { forceSystemPrompt: "Exact prompt" });

  tui.dispatch("before_agent_start", event);
  assert.ok(event.systemPromptOptions.sections.pi_cc_diagrams);
  tui.settings.terminal = { showImages: false };
  tui.dispatch("before_agent_start", event);
  assert.deepEqual(event.systemPromptOptions.sections, {});
});

test("diagram review sends a private image only for the latest tool batch and reuses it at delivery", async (t) => {
  const active = harness(t);
  await active.emit("session_start");
  const originalPrepare = PreviewCache.prototype.prepare;
  const jobs = [];
  const paths = [];
  t.mock.method(PreviewCache.prototype, "prepare", function (path) {
    paths.push(path);
    const job = originalPrepare.call(this, path);
    jobs.push(job);
    return job;
  });
  assert.equal(active.tools.get("diagram_preview").exposure, "model-only");
  const review = await active.review("draft-1", "./examples//architecture.svg");
  assert.deepEqual(review.details, { path: "examples/architecture.svg", width: 1440, height: 720, visual: true });
  assert.deepEqual(review.content.map((block) => block.type), ["text"]);
  const system = { role: "system", content: "Keep this prompt" };
  const toolResult = { role: "toolResult", toolName: "diagram_preview", toolCallId: "draft-1", ...review };
  const messages = [system, reply("", "toolUse"), toolResult];
  const request = active.dispatch("context_with_system", { messages });
  assert.equal(request.messages[0], system);
  const image = request.messages[2].content[1];
  assert.equal(image.type, "image");
  assert.equal(image.mimeType, "image/png");
  assert.match(image.data, /^iVBORw0KGgo/);
  assert.equal(toolResult.content.length, 1);

  active.settings.images = { blockImages: true };
  assert.equal(active.dispatch("context_with_system", { messages }), undefined);
  active.settings.images = { blockImages: false };
  assert.equal(active.dispatch("context_with_system", { messages: [...messages, reply("done", "stop")] }), undefined);

  await active.emit("message_end", reply(REFERENCE, "stop"));
  assert.deepEqual(paths, ["examples/architecture.svg", "examples/architecture.svg"]);
  assert.equal((await jobs[0]).preview, (await jobs[1]).preview);
  assert.match(active.render(REFERENCE, renderContext()), /\x1b_G/);
  active.dispatch("agent_settled", {});
  assert.equal(active.dispatch("context_with_system", { messages }), undefined);
});

test("diagram review reports renderability without claiming vision for text-only models", async (t) => {
  const active = harness(t, { model: { input: ["text"] } });
  await active.emit("session_start");
  const review = await active.review("text-review", "examples/architecture.svg");
  assert.equal(review.details.visual, false);
  assert.match(review.content[0].text, /只完成了渲染与尺寸检查/);
  const toolResult = { role: "toolResult", toolName: "diagram_preview", toolCallId: "text-review", ...review };
  assert.equal(active.dispatch("context_with_system", { messages: [toolResult] }), undefined);
  await assert.rejects(active.review("invalid", "../outside.svg"), /工作区内的相对/);
  await assert.rejects(active.review("missing", "examples/not-present.svg"), /ENOENT/);
});

test("converts on a streaming update without waiting, then renders before message_end", async (t) => {
  const active = harness(t);
  await active.emit("session_start");
  const realPrepare = PreviewCache.prototype.prepare;
  const jobs = [];
  t.mock.method(PreviewCache.prototype, "prepare", function (path) {
    const job = realPrepare.call(this, path);
    jobs.push(job);
    return job;
  });
  const initial = `第一段\n\n${REFERENCE}`;
  active.emit("message_start", reply(initial));
  active.emit("message_update", reply(initial));
  assert.equal(jobs.length, 0);
  const complete = `${initial}\n\n下面是解释`;
  const message = reply(complete);
  assert.equal(active.emit("message_update", message), undefined);
  assert.equal(jobs.length, 1);
  assert.doesNotMatch(active.render(complete, renderContext(true)), /\x1b_G/);
  active.emit("message_update", reply(`${complete}还在写。`));
  assert.equal(jobs.length, 1);
  await jobs[0];
  const visible = active.render(`${complete}还在写。`, renderContext(true));
  const image = visible.indexOf("\x1b_G");
  assert.ok(image > visible.indexOf("第一段") && image < visible.indexOf("下面是解释"));
  assert.equal(message.content[0].text, complete);
  assert.equal(jobs.length, 1);
});

test("previews a final-line reference and honors disabled images", async (t) => {
  const active = harness(t);
  await active.emit("session_start");
  const final = reply(`说明\n\n${REFERENCE}`, "stop");
  await active.emit("message_end", final);
  const text = final.content[0].text;
  assert.match(active.render(text, renderContext()), /\x1b_G/);
  active.settings.terminal = { showImages: false };
  const fallback = active.render(text, renderContext());
  assert.doesNotMatch(fallback, /\x1b_G/);
  assert.match(fallback, /examples\/architecture.svg/);
});

test("previews the interactive original and generates only one link to it", async (t) => {
  const active = harness(t);
  await active.emit("session_start");
  const original = new URL("../examples/architecture-interactive.svg", import.meta.url);
  const bytes = await readFile(original);
  assert.match(bytes.toString("utf8"), /<script>/);
  const source = "![交互式架构图](./examples/architecture-interactive.svg)";
  await active.emit("message_end", reply(source, "stop"));
  const rendered = active.render(source, renderContext());
  assert.match(rendered, /\x1b_G/);
  assert.deepEqual([...rendered.matchAll(/\]\(<([^>]+)>\)/g)].map((match) => match[1]), [original.href]);
  assert.deepEqual(await readFile(original), bytes);
});

test("session startup prewarms a recent reference for restored messages", async (t) => {
  const active = harness(t, { branch: [{ type: "message", message: reply(REFERENCE, "stop") }] });
  await active.emit("session_start");
  assert.match(active.render(REFERENCE, renderContext()), /\x1b_G/);
});

test("a preview that misses the restore budget repaints the already-rendered link", async (t) => {
  let release;
  let job;
  const gate = new Promise((resolve) => { release = resolve; });
  const originalPrepare = PreviewCache.prototype.prepare;
  t.mock.method(PreviewCache.prototype, "prepare", function (path) {
    job = gate.then(() => originalPrepare.call(this, path));
    return job;
  });

  let markdown;
  const frames = [];
  const active = harness(t, {
    branch: [{ type: "message", message: reply(REFERENCE, "stop") }],
    tui: {
      invalidate: () => markdown.invalidate(),
      requestRender: () => frames.push(markdown.render(100)),
    },
  });
  // The mock holds the worker until after startup returns. Its unref'ed UI
  // budget would otherwise be the only handle keeping this test alive.
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    await active.emit("session_start");
    assert.ok(job);
  } finally {
    clearTimeout(keepAlive);
  }
  assert.equal(active.widgets.size, 1);
  const [{ component, options }] = active.widgets.values();
  assert.equal(options.placement, "belowEditor");
  assert.deepEqual(component.render(100), []);

  const theme = new Proxy({}, {
    get: (_target, key) => key === "codeBlockIndent" || key === "highlightCode" ? undefined : (value) => value,
  });
  markdown = new Markdown(REFERENCE, 0, 0, theme, undefined, {
    transform: (text, width) => active.render(text, { ...renderContext(), availableWidth: width }),
  });
  const first = markdown.render(100).join("\n");
  assert.match(first, /examples\/architecture\.svg/);
  assert.doesNotMatch(first, /\x1b_G/);
  release();
  await job;
  await afterIo();
  assert.equal(frames.length, 1);
  assert.match(frames[0].join("\n"), /\x1b_G/);
  assert.match(frames[0].join("\n"), /examples\/architecture\.svg/);
  active.emit("session_shutdown");
  assert.equal(active.widgets.size, 0);
});
