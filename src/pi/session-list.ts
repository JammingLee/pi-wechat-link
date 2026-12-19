import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

export interface PiSessionInfo {
  path: string;
  id: string;
  name?: string;
  firstMessage: string;
  messageCount: number;
  modified: number;
}

function walk(directory: string): string[] {
  const output: string[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) output.push(...walk(path));
    else if (entry.isFile() && entry.name.endsWith(".jsonl")) output.push(path);
  }
  return output;
}

function cleanSummaryText(text: string): string {
  let value = text.trim();
  const open = value.indexOf("<user_message>");
  if (open >= 0) {
    value = value.slice(open + "<user_message>".length);
    const close = value.indexOf("</user_message>");
    if (close >= 0) value = value.slice(0, close);
  } else if (/untrusted remote user's message/i.test(value)) {
    return "";
  }
  return value
    .replace(/^\[(?:QQ|微信)[^\]]*\]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function messageText(content: unknown): string {
  if (typeof content === "string") return cleanSummaryText(content);
  if (!Array.isArray(content)) return "";
  const text = content
    .filter((item): item is { type?: string; text?: string } => Boolean(item) && typeof item === "object")
    .map((item) => item.text || "")
    .join(" ");
  const cleaned = cleanSummaryText(text);
  if (cleaned) return cleaned;
  return content.some((item) => Boolean(item) && typeof item === "object" && (item as { type?: string }).type === "image") ? "[图片]" : "";
}

export function listWorkspaceSessions(workspace: string, sessionDir: string, limit = 100): PiSessionInfo[] {
  const target = resolve(workspace);
  const sessions: PiSessionInfo[] = [];
  for (const path of walk(sessionDir)) {
    try {
      const modified = statSync(path).mtimeMs;
      const lines = readFileSync(path, "utf8").split("\n");
      const header = lines[0] ? JSON.parse(lines[0]) : undefined;
      if (header?.type !== "session" || resolve(String(header.cwd || "")) !== target) continue;
      let name: string | undefined;
      let firstMessage = "";
      let messageCount = 0;
      for (const line of lines) {
        if (!line.trim()) continue;
        let entry: any;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        if (entry.type === "session_info" && typeof entry.name === "string") {
          const cleaned = cleanSummaryText(entry.name);
          name = cleaned ? cleaned.slice(0, 160) : undefined;
        }
        if (entry.type === "message") {
          messageCount++;
          if (!firstMessage && entry.message?.role === "user") firstMessage = messageText(entry.message.content).slice(0, 160);
        }
      }
      sessions.push({ path, id: String(header.id || ""), name, firstMessage, messageCount, modified });
    } catch {
      // Ignore incomplete or unreadable session files.
    }
  }
  return sessions.sort((a, b) => b.modified - a.modified).slice(0, limit);
}

export function searchWorkspaceSessions(workspace: string, sessionDir: string, query: string, limit = 10): PiSessionInfo[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  return listWorkspaceSessions(workspace, sessionDir, 200).filter((session) => {
    if (`${session.name || ""}\n${session.firstMessage}`.toLowerCase().includes(needle)) return true;
    try {
      return readFileSync(session.path, "utf8").toLowerCase().includes(needle);
    } catch {
      return false;
    }
  }).slice(0, limit);
}

export function formatSessionTime(timestamp: number): string {
  return new Date(timestamp).toLocaleString("zh-CN", { hour12: false });
}

export function formatSessionList(sessions: PiSessionInfo[], page = 1, pageSize = 10): string {
  if (!sessions.length) return "当前工作区暂无历史会话。";
  const totalPages = Math.max(1, Math.ceil(sessions.length / pageSize));
  const currentPage = Math.min(totalPages, Math.max(1, page));
  const start = (currentPage - 1) * pageSize;
  const entries = sessions.slice(start, start + pageSize);
  const lines = [`最近会话（${currentPage}/${totalPages} 页）：`];
  for (const [index, session] of entries.entries()) {
    const name = session.name?.trim();
    const summary = session.firstMessage?.trim();
    const title = name && summary && name !== summary && !name.includes(summary) && !summary.includes(name)
      ? `${name}｜${summary}`
      : summary || name || "未命名会话";
    lines.push(`${start + index + 1}. ${formatSessionTime(session.modified)}｜${session.messageCount} 条消息｜${title}`);
  }
  lines.push(`发送 /resume 编号恢复会话${currentPage < totalPages ? `；/resume page ${currentPage + 1} 查看下一页` : ""}。`);
  return lines.join("\n");
}
