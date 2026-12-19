import { existsSync } from "node:fs";

function firstExisting(candidates: string[]): string | undefined {
  return candidates.find((candidate) => existsSync(candidate));
}

export function ffmpegPath(): string {
  return process.env.PI_WECHAT_FFMPEG
    || firstExisting(["/workspace/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"])
    || "ffmpeg";
}

export function whisperPath(): string {
  return process.env.PI_WECHAT_WHISPER
    || firstExisting(["/root/.pi/agent/qq/venv/bin/whisper", "/opt/pi-skills-venv/bin/whisper"])
    || "whisper";
}

export function markitdownPath(): string {
  return process.env.PI_WECHAT_MARKITDOWN
    || firstExisting(["/opt/pi-skills-venv/bin/markitdown", "/root/.pi/agent/qq/venv/bin/markitdown"])
    || "markitdown";
}

export function pythonPath(): string {
  return process.env.PI_WECHAT_PYTHON
    || firstExisting(["/root/.pi/agent/qq/venv/bin/python", "/opt/pi-skills-venv/bin/python"])
    || "python3";
}
