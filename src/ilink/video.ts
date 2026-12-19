import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { downloadVideo, imageContentFromBytes } from "./media.js";
import { ffmpegPath } from "./tools.js";
import type { ILinkMessageItem } from "../types.js";

function runFfmpeg(args: string[], timeoutMs = 30_000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath(), args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function extractFrames(input: string, dir: string): Promise<string[]> {
  return (async () => {
    const pattern = join(dir, "scene-%02d.jpg");
    try {
      await runFfmpeg([
        "-y",
        "-i", input,
        "-vf", "select='gt(scene,0.25)',scale=1280:-1",
        "-frames:v", "4",
        "-q:v", "2",
        pattern,
      ]);
      const scenes = readdirSync(dir)
        .filter((name) => /^scene-\d+\.jpg$/.test(name))
        .sort()
        .slice(0, 4)
        .map((name) => join(dir, name));
      if (scenes.length) return scenes;
    } catch {
      // Fall back to the first frame below.
    }
    const first = join(dir, "frame.jpg");
    await runFfmpeg([
      "-y",
      "-i", input,
      "-frames:v", "1",
      "-vf", "scale=1280:-1",
      "-q:v", "2",
      first,
    ]);
    return [first];
  })();
}

export async function downloadVideoFrames(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<ImageContent[]> {
  const data = await downloadVideo(item, cdnBaseUrl, signal);
  const dir = mkdtempSync(join(tmpdir(), "pi-wechat-video-"));
  const input = join(dir, "input.mp4");
  try {
    writeFileSync(input, data, { mode: 0o600 });
    const frames = await extractFrames(input, dir);
    return frames.map((frame) => imageContentFromBytes(readFileSync(frame), "Video frame"));
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("ffmpeg is not available for video frame extraction");
    }
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function downloadVideoFrame(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<ImageContent> {
  const frames = await downloadVideoFrames(item, cdnBaseUrl, signal);
  if (!frames[0]) throw new Error("Video frame extraction returned no frames");
  return frames[0];
}
