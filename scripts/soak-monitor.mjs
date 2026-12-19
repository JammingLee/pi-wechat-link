#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const HOME = resolve(process.env.PI_WECHAT_HOME || join(homedir(), ".pi", "agent", "wechat"));
const DB = join(HOME, "state.sqlite");
const LOG = join(HOME, "logs", "daemon.log");
const PID_FILE = join(HOME, "daemon.pid");
const REPORT = join(HOME, "logs", "soak-report.jsonl");

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function mb(bytes) {
  return Number((bytes / 1024 / 1024).toFixed(2));
}

function psRssMb(pid) {
  try {
    if (process.platform === "linux" && existsSync(`/proc/${pid}/status`)) {
      const data = readFileSync(`/proc/${pid}/status`, "utf8");
      const match = data.match(/^VmRSS:\s+(\d+)\s+kB$/m);
      if (match) return mb(Number(match[1]) * 1024);
    }
    const result = spawnSync("ps", ["-p", String(pid), "-o", "rss="], { encoding: "utf8" });
    if (result.status === 0 && result.stdout.trim()) return mb(Number(result.stdout.trim()) * 1024);
  } catch {}
  return null;
}

function snapshot() {
  let pid = null;
  let rss = null;
  try {
    if (existsSync(PID_FILE)) pid = Number(readFileSync(PID_FILE, "utf8").trim());
    if (Number.isInteger(pid) && pid > 0) rss = psRssMb(pid);
  } catch {}

  let dbSize = null;
  let walSize = null;
  try {
    if (existsSync(DB)) dbSize = mb(statSync(DB).size);
    if (existsSync(`${DB}-wal`)) walSize = mb(statSync(`${DB}-wal`).size);
  } catch {}

  let logSize = null;
  try {
    if (existsSync(LOG)) logSize = mb(statSync(LOG).size);
  } catch {}

  return {
    ts: new Date().toISOString(),
    pid,
    alive: isAlive(pid),
    rssMb: rss,
    dbMb: dbSize,
    walMb: walSize,
    logMb: logSize,
  };
}

function writeReport(row) {
  try {
    mkdirSync(join(HOME, "logs"), { recursive: true, mode: 0o700 });
    appendFileSync(REPORT, JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch {}
}

const intervalMs = Number(process.env.SOAK_INTERVAL_MS || 60_000);
const maxRuns = Number(process.env.SOAK_MAX_RUNS || 0);

let runs = 0;
const timer = setInterval(() => {
  const row = snapshot();
  writeReport(row);
  process.stdout.write(JSON.stringify(row) + "\n");
  runs++;
  if (maxRuns > 0 && runs >= maxRuns) clearInterval(timer);
}, intervalMs);

process.on("SIGINT", () => clearInterval(timer));
process.on("SIGTERM", () => clearInterval(timer));

writeReport({ ...snapshot(), note: "soak monitor started" });
