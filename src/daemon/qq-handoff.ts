import { acquireSessionLease, isQqSessionPath, qqSessionPaths, releaseSessionLease, requestSessionHandoff } from "pi-bridge-core";

export async function handoffQqSession(sessionPath: string, owner = `wechat:${process.pid}`, pid = process.pid): Promise<void> {
  if (!isQqSessionPath(sessionPath)) return;
  const result = await requestSessionHandoff(sessionPath, 35_000, { owner, pid });
  if (!result.requested && !acquireSessionLease(sessionPath, owner, pid)) throw new Error(`Session is already leased by another bridge: ${sessionPath}`);
}

export function releaseQqSession(sessionPath: string | undefined): void {
  if (!sessionPath || !isQqSessionPath(sessionPath)) return;
  releaseSessionLease(sessionPath, `wechat:${process.pid}`);
}

export function releaseAllQqSessions(): void {
  for (const sessionPath of qqSessionPaths()) releaseSessionLease(sessionPath, `wechat:${process.pid}`);
}
