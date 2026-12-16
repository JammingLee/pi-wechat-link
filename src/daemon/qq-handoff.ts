import { acquireSessionLease, isQqSessionPath, qqSessionPaths, releaseSessionLease, requestSessionHandoff } from "pi-bridge-core";

export async function handoffQqSession(sessionPath: string): Promise<void> {
  if (!isQqSessionPath(sessionPath)) return;
  const owner = `wechat:${process.pid}`;
  if (!acquireSessionLease(sessionPath, owner)) throw new Error(`Session is already leased by another bridge: ${sessionPath}`);
  try {
    await requestSessionHandoff(sessionPath);
  } catch (error) {
    releaseSessionLease(sessionPath, owner);
    throw error;
  }
}

export function releaseQqSession(sessionPath: string | undefined): void {
  if (!sessionPath || !isQqSessionPath(sessionPath)) return;
  releaseSessionLease(sessionPath, `wechat:${process.pid}`);
}

export function releaseAllQqSessions(): void {
  for (const sessionPath of qqSessionPaths()) releaseSessionLease(sessionPath, `wechat:${process.pid}`);
}
