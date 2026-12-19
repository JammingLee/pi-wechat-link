import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { downloadVideo, imageContentFromBytes } from "./media.js";
import type { ILinkMessageItem } from "../types.js";

function ffmpegPath(): string {
  return process.env.PI_WECHAT_FFMPEG || (existsSync("/workspace/bin/ffmpeg") ? "/workspace/bin/ffmpeg" : "ffmpeg");
}

function extractFrame(input: string, output: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(ffmpegPath(), [
      "-y",
      "-i", input,
      "-frames:v", "1",
      "-vf", "scale=1280:-1",
      "-q:v", "2",
      output,
    ], { timeout: 30_000, maxBuffer: 1024 * 1024 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

export async function downloadVideoFrame(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<ImageContent> {
  const data = await downloadVideo(item, cdnBaseUrl, signal);
  const dir = mkdtempSync(join(tmpdir(), "pi-wechat-video-"));
  const input = join(dir, "input.mp4");
  const output = join(dir, "frame.jpg");
  try {
    writeFileSync(input, data, { mode: 0o600 });
    await extractFrame(input, output);
    return imageContentFromBytes(readFileSync(output), "Video frame");
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("ffmpeg is not available for video frame extraction");
    }
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
