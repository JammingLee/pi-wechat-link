import { chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { WechatAccount } from "../types.js";
import { readJson } from "../util.js";

export function loadAccount(path: string): WechatAccount | undefined {
  return readJson<WechatAccount>(path);
}

export function saveAccount(path: string, account: WechatAccount): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, `${JSON.stringify(account, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function deleteAccount(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Already absent.
  }
}
