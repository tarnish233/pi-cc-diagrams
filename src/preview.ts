import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isRelativeSvgPath } from "./markdown.ts";

export const MAX_SVG_BYTES = 512 * 1024;
const MAX_PNG_BYTES = 1024 * 1024;
const MAX_CACHED_FILES = 12;
const MAX_CONCURRENT = 2;
// UI hooks wait for less time; this is the hard limit on background work.
const WORKER_TIMEOUT_MS = 8000;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a", "hex");
const workerPath = fileURLToPath(new URL("./raster-worker.mjs", import.meta.url));

function inside(root: string, target: string): boolean {
  const path = relative(root, target);
  return Boolean(path) && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`);
}

export async function readProjectSvg(cwd: string, path: string): Promise<Buffer> {
  if (!isRelativeSvgPath(path)) throw new Error("Expected a project-relative SVG path");
  const root = await realpath(cwd);
  const target = await realpath(resolve(root, path));
  if (!inside(root, target)) throw new Error("SVG is outside the project");

  // Never wait on a FIFO, and don't follow a last-component symlink if the
  // checked path is replaced before open(). Read no more than the fixed cap.
  const file = await open(target, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_SVG_BYTES) throw new Error("SVG is not a small regular file");
    const data = Buffer.allocUnsafe(MAX_SVG_BYTES + 1);
    let size = 0;
    while (size < data.length) {
      const { bytesRead } = await file.read(data, size, data.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    if (size > MAX_SVG_BYTES) throw new Error("SVG exceeds the size limit");
    return data.subarray(0, size);
  } finally {
    await file.close();
  }
}

export async function rasterizeSvg(svg: Buffer, signal = new AbortController().signal): Promise<Buffer> {
  signal.throwIfAborted();
  if (svg.length > MAX_SVG_BYTES) throw new Error("SVG exceeds the size limit");
  return new Promise((resolvePng, reject) => {
    const child = spawn(process.execPath, [workerPath], {
      cwd: dirname(workerPath),
      stdio: ["pipe", "pipe", "pipe"],
      env: Object.fromEntries(["HOME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "FONTCONFIG_PATH", "TEMP", "SYSTEMROOT", "PI_CC_DIAGRAMS_RESVG"]
        .map((name) => [name, process.env[name]])),
    });
    let done = false;
    let size = 0;
    let stderr = "";
    const chunks: Buffer[] = [];
    const stop = (error?: Error, png?: Buffer) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error) {
        child.kill("SIGKILL");
        reject(error);
      } else if (png) {
        resolvePng(png);
      }
    };
    const abort = () => stop(new Error("SVG preview cancelled"));
    const timer = setTimeout(() => stop(new Error("SVG preview timed out")), WORKER_TIMEOUT_MS);
    timer.unref();
    signal.addEventListener("abort", abort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_PNG_BYTES) stop(new Error("SVG preview exceeds the PNG size limit"));
      else chunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr = (stderr + chunk.toString("utf8")).slice(0, 400); });
    child.stdin.on("error", () => { /* close/error reports the worker result */ });
    child.once("error", (error) => stop(error));
    child.once("close", (code) => {
      if (done) return;
      const png = Buffer.concat(chunks, size);
      if (code === 0 && png.length >= 24 && png.subarray(0, PNG_HEADER.length).equals(PNG_HEADER)) stop(undefined, png);
      else stop(new Error(stderr || "SVG renderer failed"));
    });
    child.stdin.end(svg);
  });
}

export interface Preview {
  digest: string;
  base64: string;
  width: number;
  height: number;
}

export type PreviewOutcome = { ok: true; preview: Preview } | { ok: false; reason: string };

export class PreviewCache {
  private readonly controller = new AbortController();
  private readonly pending = new Map<string, Promise<PreviewOutcome>>();
  private readonly ready = new Map<string, Preview>();
  private readonly onChange?: () => void;
  readonly cwd: string;

  constructor(cwd: string, onChange?: () => void) {
    this.cwd = cwd;
    this.onChange = onChange;
  }

  get(path: string): Preview | undefined {
    const preview = this.ready.get(path);
    if (preview) {
      this.ready.delete(path);
      this.ready.set(path, preview);
    }
    return preview;
  }

  prepare(path: string): Promise<PreviewOutcome> | undefined {
    if (this.controller.signal.aborted) return;
    const pending = this.pending.get(path);
    if (pending) return pending;
    if (this.pending.size >= MAX_CONCURRENT) return;
    const work = this.render(path).finally(() => this.pending.delete(path));
    this.pending.set(path, work);
    return work;
  }

  private async render(path: string): Promise<PreviewOutcome> {
    let changed: boolean;
    let outcome: PreviewOutcome;
    try {
      const data = await readProjectSvg(this.cwd, path);
      this.controller.signal.throwIfAborted();
      const digest = createHash("sha256").update(data).digest("hex");
      const current = this.get(path);
      if (current?.digest === digest) return { ok: true, preview: current };
      const png = await rasterizeSvg(data, this.controller.signal);
      this.controller.signal.throwIfAborted();
      const preview = { digest, base64: png.toString("base64"), width: png.readUInt32BE(16), height: png.readUInt32BE(20) };
      this.ready.delete(path);
      this.ready.set(path, preview);
      if (this.ready.size > MAX_CACHED_FILES) {
        const oldest = this.ready.keys().next().value;
        if (oldest !== undefined) this.ready.delete(oldest);
      }
      changed = true;
      outcome = { ok: true, preview };
    } catch (error) {
      // Reply rendering falls back to a link; the review tool can report why.
      changed = this.ready.delete(path);
      const reason = error instanceof Error ? error.message : String(error);
      outcome = { ok: false, reason: reason.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 400) };
    }
    if (changed && !this.controller.signal.aborted) this.onChange?.();
    return outcome;
  }

  close(): void {
    this.controller.abort();
    this.ready.clear();
  }
}

export async function waitForPreviews(pending: Iterable<Promise<unknown>>, budget: number): Promise<void> {
  const jobs = [...pending];
  if (jobs.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(jobs),
      new Promise<void>((done) => { timer = setTimeout(done, budget); timer.unref(); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
