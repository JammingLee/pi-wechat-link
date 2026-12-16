#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { getPaths, loadConfig, saveConfig } from "./config.js";
import { WechatDaemon } from "./daemon/daemon.js";
import { ipcRequest } from "./daemon/ipc.js";
import { loadAccount, saveAccount } from "./ilink/account.js";
import { loginWithQr } from "./ilink/qr.js";
import { installService, restartService, serviceStatus, startService, stopService, supervise, uninstallService } from "./service/index.js";

async function main(): Promise<void> {
  const [command = "help", ...args] = process.argv.slice(2);
  const paths = getPaths();

  switch (command) {
    case "run": {
      const daemon = new WechatDaemon();
      let stopping = false;
      const stop = async () => {
        if (stopping) return;
        stopping = true;
        await daemon.stop();
      };
      process.on("SIGINT", () => void stop());
      process.on("SIGTERM", () => void stop());
      await daemon.start();
      await new Promise<void>((resolve) => {
        process.once("SIGINT", resolve);
        process.once("SIGTERM", resolve);
      });
      await stop();
      break;
    }
    case "login": {
      const config = loadConfig(paths.configFile);
      const existing = loadAccount(paths.accountFile);
      const result = await loginWithQr({ existingToken: existing?.token, interactive: true });
      if (result.account) {
        saveAccount(paths.accountFile, result.account);
        config.accountId = result.account.accountId;
        config.baseUrl = result.account.baseUrl;
        saveConfig(paths.configFile, config);
        process.stdout.write(`微信连接成功，account_id=${result.account.accountId}\n`);
      }
      if (existsSync(paths.socketFile)) {
        await ipcRequest(paths.socketFile, { type: "shutdown" }).catch(() => undefined);
        process.stdout.write("已通知后台重新加载配置。\n");
      }
      break;
    }
    case "status": {
      const status = await ipcRequest(paths.socketFile, { type: "status" });
      process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
      break;
    }
    case "send": {
      const text = args.join(" ").trim();
      if (!text) throw new Error("Usage: wechatctl send <message>");
      const result = await ipcRequest(paths.socketFile, { type: "send", text });
      process.stdout.write(`${JSON.stringify(result)}\n`);
      break;
    }
    case "resume": {
      const result = await ipcRequest(paths.socketFile, { type: "resume", peerId: args[0], pid: process.pid });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      break;
    }
    case "detach": {
      const result = await ipcRequest(paths.socketFile, { type: "detach", peerId: args[0], pid: process.pid }, 60_000);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      break;
    }
    case "stop": {
      await ipcRequest(paths.socketFile, { type: "shutdown" });
      process.stdout.write("WeChat daemon stopping.\n");
      break;
    }
    case "doctor": {
      const pi = spawnSync("pi", ["--version"], { encoding: "utf8" });
      const account = loadAccount(paths.accountFile);
      let daemon = "stopped";
      try {
        await ipcRequest(paths.socketFile, { type: "status" }, 3_000);
        daemon = "running";
      } catch {
        // Expected when stopped.
      }
      process.stdout.write(`${JSON.stringify({
        node: process.version,
        pi: pi.status === 0 ? pi.stdout.trim() : "not found",
        home: paths.home,
        accountConfigured: Boolean(account),
        daemon,
        configExists: existsSync(paths.configFile),
        databaseExists: existsSync(paths.databaseFile),
      }, null, 2)}\n`);
      break;
    }
    case "logs": {
      if (!existsSync(paths.logFile)) throw new Error("No daemon log yet");
      process.stdout.write(readFileSync(paths.logFile, "utf8").split("\n").slice(-100).join("\n"));
      break;
    }
    case "supervise":
      await supervise();
      break;
    case "install-service":
      process.stdout.write(`${installService()}\n`);
      break;
    case "uninstall-service":
      process.stdout.write(`${uninstallService()}\n`);
      break;
    case "start-service":
      startService();
      process.stdout.write("Service started.\n");
      break;
    case "stop-service":
      stopService();
      process.stdout.write("Service stopped.\n");
      break;
    case "restart-service":
      restartService();
      process.stdout.write("Service restarted.\n");
      break;
    case "service-status":
      process.stdout.write(`${serviceStatus()}\n`);
      break;
    case "help":
    default:
      process.stdout.write(`pi-wechat-link\n\nUsage:\n  wechatctl run\n  wechatctl login\n  wechatctl status\n  wechatctl send <message>\n  wechatctl resume [peer-id]\n  wechatctl detach [peer-id]\n  wechatctl stop\n  wechatctl doctor\n  wechatctl logs\n  wechatctl supervise\n  wechatctl install-service\n  wechatctl uninstall-service\n  wechatctl start-service\n  wechatctl stop-service\n  wechatctl restart-service\n  wechatctl service-status\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
