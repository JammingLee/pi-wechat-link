#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = dirname(dirname(fileURLToPath(import.meta.url)));
const REPORT_DIR = process.env.PI_WECHAT_SOAK_REPORT_DIR || join(PROJECT, "soak-reports");
const STATE_FILE = join(REPORT_DIR, "state.json");
const PID_FILE = join(REPORT_DIR, "monitor.pid");
const INTERVAL_MS = Number(process.env.PI_WECHAT_SOAK_INTERVAL_MS || 60_000);
const DURATION_MS = 7 * 24 * 60 * 60 * 1000;
const NAS_HOME = "/volume3/docker/pi-agent/config";

mkdirSync(REPORT_DIR, { recursive: true, mode: 0o700 });
writeFileSync(PID_FILE, `${process.pid}\n`, { mode: 0o600 });

function unc(args) {
  return execFileSync("unc", args, { encoding: "utf8", timeout: 30_000, maxBuffer: 16 * 1024 * 1024 });
}

function json(args) {
  return JSON.parse(unc(args));
}

function mb(bytes) {
  return Number((Number(bytes || 0) / 1024 / 1024).toFixed(2));
}

function remoteStat(path) {
  try {
    const result = json(["file", "stat", path]);
    return Number(result?.items?.[0]?.data?.stat?.size || 0);
  } catch {
    return null;
  }
}

function remotePid() {
  try {
    const result = json(["file", "cat", `${NAS_HOME}/wechat/daemon.pid`]);
    const encoded = result?.items?.[0]?.data?.data;
    return encoded ? Number(Buffer.from(encoded, "base64").toString("utf8").trim()) : null;
  } catch {
    return null;
  }
}

function snapshot() {
  const row = { ts: new Date().toISOString() };
  try {
    const result = json(["docker", "ps"]);
    const container = result?.data?.result?.find((item) => item.name === "pi-agent");
    row.containerRunning = container?.status === "CONTAINER_DETAIL_STATUS_RUNNING";
    row.memoryMb = mb(container?.mem_used);
    row.cpuPercent = container?.cpu_used_percent ?? null;
  } catch (error) {
    row.containerRunning = false;
    row.error = error instanceof Error ? error.message : String(error);
  }
  row.daemonPid = remotePid();
  row.dbMb = mb(remoteStat(`${NAS_HOME}/wechat/state.sqlite`));
  row.walMb = mb(remoteStat(`${NAS_HOME}/wechat/state.sqlite-wal`));
  row.logMb = mb(remoteStat(`${NAS_HOME}/wechat/logs/daemon.log`));
  return row;
}

function report(row) {
  const file = join(REPORT_DIR, `${row.ts.slice(0, 10)}.jsonl`);
  appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  process.stdout.write(`${JSON.stringify(row)}\n`);
}

let endAt = Date.now() + DURATION_MS;
if (existsSync(STATE_FILE)) {
  try {
    const state = JSON.parse(readFileSync(STATE_FILE, "utf8"));
    if (Number.isFinite(state.endAt)) endAt = state.endAt;
  } catch {}
}
if (!existsSync(STATE_FILE) || Date.now() >= endAt) {
  endAt = Date.now() + DURATION_MS;
  writeFileSync(STATE_FILE, `${JSON.stringify({ startedAt: new Date().toISOString(), endAt: new Date(endAt).toISOString(), intervalMs: INTERVAL_MS }, null, 2)}\n`, { mode: 0o600 });
}

let stopped = false;
let timer;
const stop = () => {
  if (stopped) return;
  stopped = true;
  if (timer) clearTimeout(timer);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

async function loop() {
  report(snapshot());
  if (process.env.PI_WECHAT_SOAK_ONCE === "1" || Date.now() >= endAt || stopped) return;
  timer = setTimeout(loop, INTERVAL_MS);
}

await loop();
