import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getPaths } from "../config.js";

const MAC_LABEL = "com.pi.wechat-link";
const LINUX_UNIT = "pi-wechat-link.service";

function projectRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

function cliPath(): string {
  return join(projectRoot(), "dist", "src", "cli.js");
}

function workspace(): string {
  return resolve(process.env.PI_WECHAT_WORKSPACE || homedir());
}

function resolvePiCli(): string {
  if (process.env.PI_CLI_PATH && existsSync(process.env.PI_CLI_PATH)) return process.env.PI_CLI_PATH;
  const result = spawnSync("sh", ["-c", "command -v pi"], { encoding: "utf8" });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : "pi";
}

function serviceEnvironment(): Record<string, string> {
  const paths = getPaths();
  return {
    PI_WECHAT_HOME: paths.home,
    PI_WECHAT_WORKSPACE: workspace(),
    PI_CLI_PATH: resolvePiCli(),
    PATH: [dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin", process.env.PATH || ""].filter(Boolean).join(":"),
  };
}

function plistEnvironmentXml(environment: Record<string, string>): string {
  return Object.entries(environment).map(([key, value]) => `    <key>${xmlEscape(key)}</key><string>${xmlEscape(value)}</string>`).join("\n");
}

function isLinux(): boolean {
  return process.platform === "linux";
}

function isDocker(): boolean {
  return existsSync("/.dockerenv") || process.env.PI_WECHAT_DOCKER === "1";
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function installService(): string {
  const paths = getPaths();
  mkdirSync(join(paths.home, "logs"), { recursive: true, mode: 0o700 });
  if (process.platform === "darwin") {
    const plistPath = join(homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
    mkdirSync(dirname(plistPath), { recursive: true });
    const environment = serviceEnvironment();
    const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${MAC_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(process.execPath)}</string>
    <string>${xmlEscape(cliPath())}</string>
    <string>run</string>
  </array>
  <key>WorkingDirectory</key><string>${xmlEscape(workspace())}</string>
  <key>EnvironmentVariables</key>
  <dict>
${plistEnvironmentXml(environment)}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>${xmlEscape(join(paths.home, "logs", "launchd.out.log"))}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(join(paths.home, "logs", "launchd.err.log"))}</string>
</dict>
</plist>
`;
    writeFileSync(plistPath, plist);
    chmodSync(plistPath, 0o644);
    spawnSync("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/${MAC_LABEL}`], { stdio: "ignore" });
    const result = spawnSync("launchctl", ["bootstrap", `gui/${process.getuid?.() ?? 0}`, plistPath], { encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr || "launchctl bootstrap failed");
    return plistPath;
  }

  if (isDocker()) {
    const scriptPath = join(projectRoot(), "scripts", "nas-supervisor.sh");
    return `Docker detected. Run:\n  ${process.execPath} ${cliPath()} supervise\nor set the container command to:\n  ${process.execPath} ${cliPath()} supervise\nSupervisor helper: ${scriptPath}`;
  }

  if (!isLinux()) throw new Error(`Service installation is not supported on ${process.platform}`);
  const unitPath = join(homedir(), ".config", "systemd", "user", LINUX_UNIT);
  mkdirSync(dirname(unitPath), { recursive: true });
  const environment = serviceEnvironment();
  const environmentLines = Object.entries(environment).map(([key, value]) => `Environment=${key}=${value}`).join("\n");
  const unit = `[Unit]
Description=Pi WeChat Link
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${workspace()}
ExecStart=${process.execPath} ${cliPath()} run
${environmentLines}
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
`;
  writeFileSync(unitPath, unit);
  spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
  const enable = spawnSync("systemctl", ["--user", "enable", "--now", LINUX_UNIT], { encoding: "utf8" });
  if (enable.status !== 0) throw new Error(enable.stderr || "systemctl --user enable --now failed");
  return unitPath;
}

export function uninstallService(): string {
  if (process.platform === "darwin") {
    const plistPath = join(homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
    spawnSync("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/${MAC_LABEL}`], { stdio: "ignore" });
    if (existsSync(plistPath)) unlinkSync(plistPath);
    return plistPath;
  }
  if (isDocker()) return "Docker mode has no host service to uninstall; stop the container or remove the supervise command.";
  if (!isLinux()) throw new Error(`Service uninstallation is not supported on ${process.platform}`);
  const unitPath = join(homedir(), ".config", "systemd", "user", LINUX_UNIT);
  spawnSync("systemctl", ["--user", "disable", "--now", LINUX_UNIT], { stdio: "ignore" });
  if (existsSync(unitPath)) unlinkSync(unitPath);
  spawnSync("systemctl", ["--user", "daemon-reload"], { stdio: "ignore" });
  return unitPath;
}

export function startService(): void {
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    const loaded = spawnSync("launchctl", ["print", `${domain}/${MAC_LABEL}`], { stdio: "ignore" });
    if (loaded.status === 0) {
      const result = spawnSync("launchctl", ["kickstart", `${domain}/${MAC_LABEL}`], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr || "launchctl kickstart failed");
    } else {
      const plistPath = join(homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`);
      const result = spawnSync("launchctl", ["bootstrap", domain, plistPath], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr || "launchctl bootstrap failed");
    }
    return;
  }
  if (isDocker()) throw new Error("Docker mode is supervised by the container; use `docker restart` or the Compose project.");
  const result = spawnSync("systemctl", ["--user", "start", LINUX_UNIT], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr || "systemctl --user start failed");
}

export function stopService(): void {
  if (process.platform === "darwin") {
    spawnSync("launchctl", ["bootout", `gui/${process.getuid?.() ?? 0}/${MAC_LABEL}`], { stdio: "ignore" });
    return;
  }
  if (isDocker()) throw new Error("Docker mode is supervised by the container; stop the container instead.");
  spawnSync("systemctl", ["--user", "stop", LINUX_UNIT], { stdio: "ignore" });
}

export function restartService(): void {
  if (process.platform === "darwin") {
    const domain = `gui/${process.getuid?.() ?? 0}`;
    const loaded = spawnSync("launchctl", ["print", `${domain}/${MAC_LABEL}`], { stdio: "ignore" });
    if (loaded.status === 0) {
      const result = spawnSync("launchctl", ["kickstart", "-k", `${domain}/${MAC_LABEL}`], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(result.stderr || "launchctl kickstart failed");
    } else {
      startService();
    }
    return;
  }
  stopService();
  startService();
}

export function serviceStatus(): string {
  if (process.platform === "darwin") {
    const result = spawnSync("launchctl", ["print", `gui/${process.getuid?.() ?? 0}/${MAC_LABEL}`], { encoding: "utf8" });
    return result.stdout || result.stderr || "not loaded";
  }
  if (isDocker()) return "Docker mode: inspect the container process and `wechatctl status`.";
  const result = spawnSync("systemctl", ["--user", "--no-pager", "--full", "status", LINUX_UNIT], { encoding: "utf8" });
  return result.stdout || result.stderr || "not loaded";
}

function removeStalePid(): void {
  try {
    const paths = getPaths();
    const pidFile = paths.pidFile;
    if (!existsSync(pidFile)) return;
    const raw = Number(readFileSync(pidFile, "utf8").trim());
    if (!Number.isInteger(raw) || raw <= 0) return;
    try {
      process.kill(raw, 0);
    } catch {
      unlinkSync(pidFile);
      process.stderr.write(`[pi-wechat-link] removed stale pid file ${pidFile} (pid ${raw})\n`);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

export async function supervise(): Promise<void> {
  let stopping = false;
  let child: ReturnType<typeof spawn> | undefined;
  const stop = () => {
    stopping = true;
    child?.kill("SIGTERM");
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  while (!stopping) {
    removeStalePid();
    child = spawn(process.execPath, [cliPath(), "run"], { stdio: "inherit", env: process.env });
    const code = await new Promise<number | null>((resolve) => child?.once("exit", resolve));
    if (stopping) break;
    process.stderr.write(`[pi-wechat-link] daemon exited code=${code ?? "?"}; restarting in 5s\n`);
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

export function readServiceFile(): string | undefined {
  const path = process.platform === "darwin"
    ? join(homedir(), "Library", "LaunchAgents", `${MAC_LABEL}.plist`)
    : join(homedir(), ".config", "systemd", "user", LINUX_UNIT);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}
