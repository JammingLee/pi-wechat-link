import type { ILinkMessageItem, RefMessage } from "../types.js";

export function refMessageKey(ref: RefMessage): string | undefined {
  const raw = ref.message_id ?? ref.msg_id ?? ref.message_item?.msg_id;
  if (raw == null || String(raw).trim() === "") return undefined;
  return String(raw).trim();
}

export function renderRefMessage(ref: RefMessage): string {
  const item = ref.message_item;
  if (!item) return ref.title?.trim() || "";
  if (item.type === 1) return item.text_item?.text?.trim() || ref.title?.trim() || "[引用消息]";
  if (item.type === 2 && item.image_item) return "[引用图片]";
  if (item.type === 3 && item.voice_item) return item.voice_item.text?.trim() || "[引用语音]";
  if (item.type === 4 && item.file_item) return `[引用文件: ${item.file_item.file_name || "未命名文件"}]`;
  if (item.type === 5 && item.video_item) return "[引用视频]";
  return ref.title?.trim() || "[引用消息]";
}

export function quotedText(item: ILinkMessageItem): string {
  return item.ref_msg ? renderRefMessage(item.ref_msg) : "";
}
