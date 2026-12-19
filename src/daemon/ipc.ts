import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import type { IpcCommand, IpcResponse } from "../types.js";

export type IpcHandler = (command: IpcCommand) => Promise<unknown> | unknown;

export class IpcServer {
  private readonly server = createServer((socket) => this.onConnection(socket));
  private readonly sockets = new Set<Socket>();

  constructor(
    private readonly socketPath: string,
    private readonly handler: IpcHandler,
  ) {}

  async start(): Promise<void> {
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.socketPath, resolve);
    });
    chmodSync(this.socketPath, 0o600);
  }

  private onConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      while (true) {
        const index = buffer.indexOf("\n");
        if (index < 0) return;
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        void this.handleLine(socket, line);
      }
    });
    socket.on("close", () => this.sockets.delete(socket));
    socket.on("error", () => this.sockets.delete(socket));
  }

  private async handleLine(socket: Socket, line: string): Promise<void> {
    let response: IpcResponse;
    try {
      const command = JSON.parse(line) as IpcCommand;
      const data = await this.handler(command);
      response = { ok: true, data };
    } catch (error) {
      response = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!socket.destroyed) {
      try {
        socket.write(`${JSON.stringify(response)}\n`);
      } catch {
        // Client already gone.
      }
    }
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    if (existsSync(this.socketPath)) unlinkSync(this.socketPath);
  }
}

export function ipcRequest(socketPath: string, command: IpcCommand, timeoutMs = 40_000, retries = 2): Promise<unknown> {
  const attempt = async (attemptLeft: number): Promise<unknown> => {
    try {
      return await requestWithTimeout(socketPath, command, timeoutMs);
    } catch (error) {
      if (attemptLeft > 0 && /timed out|ECONNREFUSED|ENOENT|socket already closed|daemon request failed/i.test(error instanceof Error ? error.message : String(error))) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return attempt(attemptLeft - 1);
      }
      throw error;
    }
  };
  return attempt(retries);
}

function requestWithTimeout(socketPath: string, command: IpcCommand, timeoutMs: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection(socketPath);
    let buffer = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("WeChat daemon IPC timed out"));
    }, timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify(command)}\n`));
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const index = buffer.indexOf("\n");
      if (index < 0) return;
      const line = buffer.slice(0, index).trim();
      const response = JSON.parse(line) as IpcResponse;
      clearTimeout(timer);
      socket.end();
      if (response.ok) resolve(response.data);
      else reject(new Error(response.error || "WeChat daemon request failed"));
    });
    socket.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}
