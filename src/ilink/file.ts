import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { markitdownPath } from "./tools.js";

const TEXT_EXT = new Set([".txt", ".md", ".markdown", ".csv", ".tsv", ".json", ".jsonl", ".xml", ".yaml", ".yml", ".log", ".ini", ".py", ".js", ".ts", ".html", ".htm"]);
const MAX_TEXT_CHARS = 50_000;

function cleanText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\ufeff]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .trim()
    .slice(0, MAX_TEXT_CHARS);
}

export async function extractFileContent(name: string, data: Buffer): Promise<string> {
  const ext = extname(name).toLowerCase();
  if (TEXT_EXT.has(ext)) return cleanText(data.toString("utf8"));

  const dir = mkdtempSync(join(tmpdir(), "pi-wechat-file-"));
  const input = join(dir, `input${ext || ".bin"}`);
  try {
    writeFileSync(input, data, { mode: 0o600 });
    const output = await new Promise<string>((resolve, reject) => {
      execFile(markitdownPath(), [input], { timeout: 120_000, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (error, stdout) => {
        if (error) reject(error);
        else resolve(stdout);
      });
    });
    return cleanText(output);
  } catch {
    return "";
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
