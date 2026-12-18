import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { normalizeSvgPath } from "./markdown.ts";
import type { Preview, PreviewCache } from "./preview.ts";

const TOOL_NAME = "diagram_preview";
const MAX_DRAFT_IMAGES = 4;

async function untilCancelled<T>(job: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return job;
  let onAbort: () => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("SVG preview cancelled"));
  });
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    signal.throwIfAborted();
    return await Promise.race([job, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

export function registerDiagramReview(pi: ExtensionAPI, getCache: () => PreviewCache | undefined): void {
  const draftImages = new Map<string, Preview>();
  const visionAvailable = (ctx: ExtensionContext) =>
    ctx.model?.input.includes("image") === true && pi.getSettings().images?.blockImages !== true;

  pi.registerTool({
    name: TOOL_NAME,
    label: "SVG 预检",
    description: "Preview a local SVG draft using the same static renderer as the final Rex inline image. Inspects renderability and sends a private PNG to an image-capable model. Does not execute SVG scripts or publish the draft.",
    promptSnippet: "Inspect a saved SVG draft before delivering it",
    exposure: "model-only",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      path: Type.String({ minLength: 1, maxLength: 1024, description: "Project-relative path to the saved .svg file." }),
    }),
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      signal?.throwIfAborted();
      const path = normalizeSvgPath(params.path);
      if (!path) throw new Error("SVG 预检只接受工作区内的相对 .svg 路径。");
      const work = getCache()?.prepare(path);
      if (!work) throw new Error("SVG 预检暂不可用（会话未就绪或渲染器繁忙）。");
      const result = await untilCancelled(work, signal);
      signal?.throwIfAborted();
      if (!result.ok) throw new Error(`SVG 预检失败：${result.reason}`);

      const { preview } = result;
      const visual = visionAvailable(ctx);
      if (visual) {
        draftImages.set(toolCallId, preview);
        if (draftImages.size > MAX_DRAFT_IMAGES) {
          const oldest = draftImages.keys().next().value;
          if (oldest !== undefined) draftImages.delete(oldest);
        }
      }
      const next = visual
        ? "请看随这个结果发给你的 PNG，检查文字裁切、重叠、字号及连线；渲染成功不等于视觉验收通过。"
        : "当前模型无法接收图片，或已禁用图片输入。只完成了渲染与尺寸检查，不要声称已看过预览。";
      return {
        content: [{ type: "text", text: `SVG 已渲染：${preview.width}×${preview.height}。${next}` }],
        details: { path, width: preview.width, height: preview.height, visual },
      };
    },
  });

  // Put the PNG only in the request following its tool-call batch. The actual
  // tool result stays text-only, so Pi neither shows nor persists draft images.
  // Keep the system and other messages unchanged, including prompt patches.
  pi.on("context_with_system", (event, ctx) => {
    if (draftImages.size === 0 || !visionAvailable(ctx)) return;
    let messages: typeof event.messages | undefined;
    for (let i = event.messages.length - 1; i >= 0; i--) {
      const message = event.messages[i];
      if (!message || message.role === "assistant" || message.role === "user") break;
      if (message.role !== "toolResult" || message.toolName !== TOOL_NAME || message.isError) continue;
      const image = draftImages.get(message.toolCallId);
      if (!image) continue;
      (messages ??= [...event.messages])[i] = {
        ...message,
        content: [...message.content, { type: "image", mimeType: "image/png", data: image.base64 }],
      };
    }
    if (messages) return { messages };
  });

  const clearDrafts = () => { draftImages.clear(); };
  pi.on("agent_settled", clearDrafts);
  pi.on("session_shutdown", clearDrafts);
}
