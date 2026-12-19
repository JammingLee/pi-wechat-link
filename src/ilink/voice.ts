import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadVoice } from "./media.js";
import { ffmpegPath, pythonPath, whisperPath } from "./tools.js";
import type { ILinkMessage } from "../types.js";

function run(command: string, args: string[], timeoutMs = 150_000): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function isSilk(data: Buffer): boolean {
  return data.subarray(0, 9).toString("ascii") === "#!SILK_V3"
    || (data[0] === 0x02 && data.subarray(1, 10).toString("ascii") === "#!SILK_V3");
}

export async function transcribeVoice(message: ILinkMessage, cdnBaseUrl: string, signal?: AbortSignal): Promise<string> {
  const item = message.item_list?.find((entry) => entry.type === 3 && entry.voice_item);
  const provided = item?.voice_item?.text?.trim();
  if (provided) return provided;
  if (!item) throw new Error("Inbound message does not contain a voice item");

  const data = await downloadVoice(message, cdnBaseUrl, signal);
  const dir = mkdtempSync(join(tmpdir(), "pi-wechat-voice-"));
  const input = join(dir, isSilk(data) ? "input.silk" : "input.bin");
  const wav = join(dir, "audio.wav");
  try {
    writeFileSync(input, isSilk(data) && data[0] === 0x02 ? data.subarray(1) : data, { mode: 0o600 });
    if (isSilk(data)) {
      try {
        await run(pythonPath(), ["-c", "import pilk,sys; pilk.silk_to_wav(sys.argv[1],sys.argv[2],24000)", input, wav], 60_000);
      } catch {
        await run(ffmpegPath(), ["-y", "-i", input, "-ac", "1", "-ar", "16000", wav], 60_000);
      }
    } else {
      await run(ffmpegPath(), ["-y", "-i", input, "-ac", "1", "-ar", "16000", wav], 60_000);
    }
    await run(whisperPath(), [
      "--model", "small",
      "--language", "zh",
      "--task", "transcribe",
      "--output_format", "txt",
      "--output_dir", dir,
      "--verbose", "False",
      wav,
    ]);
    const text = readFileSync(join(dir, "audio.txt"), "utf8").trim();
    if (!text) throw new Error("Voice transcription returned no text");
    return text;
  } catch (error) {
    if (error instanceof Error && "code" in error && (error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("whisper or ffmpeg is not available for voice transcription");
    }
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
