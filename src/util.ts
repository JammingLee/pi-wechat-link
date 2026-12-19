import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function nowMs(): number {
  return Date.now();
}

export function newId(prefix: string): string {
  return `${prefix}-${randomUUID()}`;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolvePromise();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
  chmodSync(path, 0o600);
}

export function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function appendLog(path: string, level: string, message: string, fields?: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    if (existsSync(path) && statSync(path).size > 5 * 1024 * 1024) {
      const rotated = `${path}.1`;
      try { unlinkSync(rotated); } catch {}
      renameSync(path, rotated);
    }
  } catch {
    // Ignore log rotation errors.
  }
  const safeFields = (fields ? redact(fields) : {}) as Record<string, unknown>;
  appendFileSync(path, `${JSON.stringify({ time: new Date().toISOString(), level, message, ...safeFields })}\n`, { mode: 0o600 });
}

export function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (/token|authorization|secret|password|credential/i.test(key)) output[key] = "***";
      else output[key] = redact(item);
    }
    return output;
  }
  return value;
}

export function extractText(items: Array<{ type: number; text_item?: { text?: string }; voice_item?: { text?: string } }> | undefined): string {
  if (!items) return "";
  for (const item of items) {
    if (item.type === 1 && item.text_item?.text != null) return String(item.text_item.text);
  }
  for (const item of items) {
    if (item.type === 3 && item.voice_item?.text) return String(item.voice_item.text);
  }
  return "";
}

export function chunkText(text: string, maxLength = 1800): string[] {
  if (text.length <= maxLength) return [text];
  const chunks: string[] = [];
  let rest = text;
  while (rest.length > maxLength) {
    let cut = rest.lastIndexOf("\n", maxLength);
    if (cut < maxLength * 0.5) cut = rest.lastIndexOf(" ", maxLength);
    if (cut < maxLength * 0.5) cut = maxLength;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
