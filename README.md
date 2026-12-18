# pi-cc-diagrams

Preview a project SVG in place in a Pi assistant reply. The extension uses a local `resvg` subprocess and Pi's Kitty image component; the session and exported Markdown still contain the original SVG reference. It does not change Pi's built-in Mermaid rendering.

## Install

Requires Pi ≥ 1.10.0, Node ≥ 22.19, and a terminal with Kitty graphics for inline previews (such as Rex outside tmux/screen).

```sh
pi install npm:pi-cc-diagrams
```

Or try it for one session without adding it to your Pi settings:

```sh
pi -e npm:pi-cc-diagrams
```

## Try the bundled example in Rex

Run Pi from a checkout so the sample SVG is in the working directory:

```sh
git clone https://github.com/tarnish233/pi-cc-diagrams.git
cd pi-cc-diagrams
npm ci --ignore-scripts
pi -e ./index.ts
```

In that session, try a request without any Markdown syntax:

> 简要说明订单受理的「接收、校验、入队」三步，再展示已有的完整交互图 `examples/architecture-interactive.svg`。不要新建文件，也不要打开浏览器。

## Chart guidance

In an interactive Kitty terminal with images enabled, the plugin adds [`guidance.md`](guidance.md) as a named system-prompt section. It keeps `AGENTS.md` and other sections intact and does not change a forced system prompt. Use text for a plain sequence, native Mermaid when a compact diagram clarifies relationships, and a single original SVG for dense or interactive diagrams.

For SVGs, save the file before referring to it in an assistant reply:

```markdown
The architecture looks like this:

![Order flow](./docs/diagrams/orders.svg)

The queue separates acceptance from processing.
```

Use regular `mermaid` fences for compact diagrams that add clarity. A supported SVG reference is a standalone Markdown image in the top level of a reply, with a local project-relative `.svg` path. File names with spaces can use `%20` or angle brackets. References inside quotes, lists or code samples are not previewed.

## Review before delivery

For a new or modified SVG, the guidance asks the model to save it, call `diagram_preview` with its project-relative path, fix any clipping, overlaps, or ambiguous arrows in the same file, and check again before replying. The tool uses the same local renderer and cache as the inline preview. An unchanged SVG doesn't need to be rasterized again at delivery.

The tool result visible in the conversation is text only. When the selected model accepts images and Pi allows image input, the draft PNG is sent to that model as part of its next request, not stored in the tool result or published as a second image. Otherwise the tool reports renderability and dimensions, not a visual pass. Previewing does not run the SVG's scripts or open a browser.

## Behavior and limits

- As a complete paragraph streams in, the extension queues one local conversion. Closing a reply or reopening a session only waits briefly: if the PNG is not ready yet, Pi shows the link and updates it in place when the PNG arrives, even without more text. Rasterization never runs in the Markdown render hook.
- The target must resolve to a regular file under the working directory. The renderer strips scripts, event handlers, and link destinations from an in-memory copy, never from the original SVG. External resources, embedded images, and HTML/`foreignObject` are still unsupported in previews. For Mermaid-generated SVG, turn off HTML labels. On macOS the preview prefers Helvetica with Hiragino Sans GB when installed for faster Chinese text layout; comparison with the original SVG may show font differences.
- At most two previews are prepared per reply. Files over 512 KiB, rasterization errors, and timeouts fall back to a link. Inline previews fit the pane, use Pi’s `terminal.imageWidthCells` (60 columns by default), and occupy at most 28 rows. Small previews are not stretched to fill that space. PNG resolution is unchanged; open the original SVG for full-size detail.
- Non-Kitty terminals, a narrow pane, or Pi's disabled **Show images** setting also fall back to links. No browser opens automatically. PNG previews stay in a small in-memory cache; the most recent references are prewarmed from their local SVGs when the session opens again. Use a new file name for a revised diagram if its original version matters in history.

## Interactive example

Use [`examples/architecture-interactive.svg`](examples/architecture-interactive.svg) as the only Markdown image reference. Pi renders it as a static PNG and produces one link to that same SVG. Open the original directly in a browser to zoom, drag the diagram, and click nodes for details. No separate static SVG, server, or CDN is needed. For SVGs whose JavaScript builds content on load, include initial geometry in the SVG markup so it is visible in the preview.

## Development

```sh
npm test
npm run typecheck
```
