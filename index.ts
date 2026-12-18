import { readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getCapabilities, type Image, type TUI } from "@earendil-works/pi-tui";
import { inlineSvgMarkdown, MAX_IMAGES_PER_REPLY } from "./src/inline.ts";
import { findSvgReferences, scanSource } from "./src/markdown.ts";
import { PreviewCache, waitForPreviews, type PreviewOutcome } from "./src/preview.ts";
import { registerDiagramReview } from "./src/review.ts";

const FINAL_BUDGET_MS = 1200;
const RESUME_BUDGET_MS = 1000;
const REFRESH_WIDGET = "pi-cc-diagrams:refresh";
const GUIDANCE_SECTION = "pi_cc_diagrams";

function textSources(message: { role: string; content?: unknown }, streaming: boolean): string[] {
  if (message.role !== "assistant" || !Array.isArray(message.content)) return [];
  return message.content.flatMap((block) => {
    if (block?.type !== "text" || typeof block.text !== "string") return [];
    const source = scanSource(block.text, streaming);
    return source ? [source] : [];
  });
}

export default function diagrams(pi: ExtensionAPI) {
  const guidance = readFileSync(new URL("./guidance.md", import.meta.url), "utf8").trim();
  let cache: PreviewCache | undefined;
  let tui: TUI | undefined;
  let repaint: ReturnType<typeof setImmediate> | undefined;
  let lastSources: string[] = [];
  const attempts = new Map<string, Promise<PreviewOutcome>>();
  const liveImages = new Map<string, Image>();
  registerDiagramReview(pi, () => cache);

  const usable = () => getCapabilities().images === "kitty" && pi.getSettings().terminal?.showImages !== false;
  const shouldPrepare = (ctx: ExtensionContext) => ctx.mode === "tui" && cache !== undefined && usable();
  function clearRepaint() {
    clearImmediate(repaint);
    repaint = undefined;
    tui = undefined;
  }
  function scheduleRepaint() {
    if (!tui || repaint) return;
    repaint = setImmediate(() => {
      repaint = undefined;
      if (!tui || !usable()) return;
      // The old Markdown frame may have cached a text link at this width.
      // Invalidate it, then let Pi diff the normal frame instead of forcing a redraw.
      tui.invalidate();
      tui.requestRender();
    });
  }
  function resetMessage() {
    lastSources = [];
    attempts.clear();
    liveImages.clear();
  }

  function stage(sources: string[], streaming: boolean) {
    if (streaming && sources.length === lastSources.length && sources.every((source, i) => source === lastSources[i])) return;
    lastSources = sources;
    for (const source of sources) {
      for (const ref of findSvgReferences(source)) {
        if (attempts.size >= MAX_IMAGES_PER_REPLY) return;
        if (attempts.has(ref.path)) continue;
        const job = cache?.prepare(ref.path);
        if (job) attempts.set(ref.path, job);
      }
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    cache?.close();
    clearRepaint();
    cache = new PreviewCache(ctx.cwd, scheduleRepaint);
    resetMessage();
    if (ctx.mode !== "tui") return;
    // The public widget factory exposes Pi's TUI. A zero-line widget below
    // the editor gives us the handle without taking up any screen space.
    ctx.ui.setWidget(REFRESH_WIDGET, (view) => {
      tui = view;
      return {
        render: () => [],
        invalidate() {},
        dispose() { if (tui === view) clearRepaint(); },
      };
    }, { placement: "belowEditor" });
    if (!shouldPrepare(ctx)) return;
    // Warm only a small recent part of the active branch before Pi draws it.
    const files = new Set<string>();
    const jobs: Promise<PreviewOutcome>[] = [];
    recent: for (const entry of ctx.sessionManager.getBranch().slice(-40).reverse()) {
      if (entry.type !== "message") continue;
      for (const source of textSources(entry.message, false)) {
        for (const ref of findSvgReferences(source).reverse()) {
          if (files.has(ref.path)) continue;
          files.add(ref.path);
          const job = cache?.prepare(ref.path);
          if (job) jobs.push(job);
          if (files.size >= MAX_IMAGES_PER_REPLY) break recent;
        }
      }
    }
    await waitForPreviews(jobs, RESUME_BUDGET_MS);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    cache?.close();
    cache = undefined;
    clearRepaint();
    if (ctx.mode === "tui") ctx.ui.setWidget(REFRESH_WIDGET, undefined);
    resetMessage();
  });

  pi.on("before_agent_start", (event, ctx) => {
    const options = event.systemPromptOptions;
    if (ctx.mode !== "tui" || !usable() || !guidance || options.forceSystemPrompt !== undefined) {
      if (options.sections) delete options.sections[GUIDANCE_SECTION];
      return;
    }
    // Use a named section, not a replacement system prompt, so AGENTS.md and
    // other extensions stay intact and Pi can patch just this section.
    (options.sections ??= {})[GUIDANCE_SECTION] = guidance;
  });

  pi.on("message_start", (event) => {
    if (event.message.role === "assistant") resetMessage();
  });

  pi.on("message_update", (event, ctx) => {
    if (event.message.role !== "assistant" || !shouldPrepare(ctx)) return;
    // Pi awaits extension handlers before drawing the next token. Start work
    // without awaiting it so a slow SVG never holds up stream updates.
    stage(textSources(event.message, true), true);
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant" || message.stopReason === "aborted" || message.stopReason === "error" ||
        !shouldPrepare(ctx)) return;
    stage(textSources(message, false), false);
    // Give last-line links a short head start. An unfinished preview can
    // invalidate the rendered link later without waiting for another token.
    await waitForPreviews(attempts.values(), FINAL_BUDGET_MS);
  });

  pi.registerMarkdownTransformer((markdown, context) => {
    if (!markdown.includes("![")) return markdown;
    const terminal = pi.getSettings().terminal;
    const previews = cache && terminal?.showImages !== false && getCapabilities().images === "kitty" ? cache : undefined;
    return inlineSvgMarkdown(markdown, {
      streaming: context.isStreaming,
      width: context.availableWidth,
      imageWidth: terminal?.imageWidthCells,
      cwd: cache?.cwd,
      lookup: (path) => previews?.get(path),
      liveImages: context.isStreaming ? liveImages : undefined,
    });
  }, { messageTypes: ["assistant"] });
}
