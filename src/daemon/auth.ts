import type { WechatAccount, WechatConfig } from "../types.js";

export function isAuthorizedPeer(account: WechatAccount | undefined, config: WechatConfig, peerId: string): boolean {
  if (!account) return false;
  if (config.dmPolicy === "owner") return Boolean(account.userId) && peerId === account.userId;
  return config.allowedUsers.includes(peerId);
}
