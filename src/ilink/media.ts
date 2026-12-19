import { createDecipheriv } from "node:crypto";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ILinkMessage, ILinkMessageItem } from "../types.js";

const MAX_ENCRYPTED_BYTES = 10 * 1024 * 1024 + 16;
const MAX_IMAGES_PER_MESSAGE = 4;
const REQUEST_TIMEOUT_MS = 20_000;

function isAllowedUrl(url: URL, cdnBaseUrl: string): boolean {
  const base = new URL(cdnBaseUrl);
  const localHttp = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1");
  if (url.protocol !== "https:" && !localHttp) return false;
  return url.host === base.host || url.hostname.endsWith(".cdn.weixin.qq.com");
}

function imageUrl(item: ILinkMessageItem, cdnBaseUrl: string): URL {
  const media = item.image_item?.media;
  const fullUrl = media?.full_url;
  if (!fullUrl && !media?.encrypt_query_param) throw new Error("Image download location is missing");
  const url = fullUrl ? new URL(fullUrl) : new URL(`${cdnBaseUrl.replace(/\/$/, "")}/download`);
  if (!fullUrl && media?.encrypt_query_param) {
    url.searchParams.set("encrypted_query_param", media.encrypt_query_param);
  }
  if (!isAllowedUrl(url, cdnBaseUrl)) throw new Error("Image URL is outside the configured WeChat CDN");
  return url;
}

function imageKey(item: ILinkMessageItem): Buffer | undefined {
  const candidates = [item.image_item?.aeskey, item.image_item?.media?.aes_key, item.image_item?.media?.aeskey];
  for (const value of candidates) {
    if (typeof value !== "string" || !value) continue;
    if (/^[0-9a-f]{32}$/i.test(value)) return Buffer.from(value, "hex");
    const decoded = Buffer.from(value, "base64");
    if (decoded.length === 16) return decoded;
    const asText = decoded.toString("utf8");
    if (/^[0-9a-f]{32}$/i.test(asText)) return Buffer.from(asText, "hex");
    throw new Error("Invalid image decryption key");
  }
  return undefined;
}

async function readLimited(response: Response): Promise<Buffer> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_ENCRYPTED_BYTES) {
    await response.body?.cancel();
    throw new Error("Image exceeds the download size limit");
  }
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_ENCRYPTED_BYTES) throw new Error("Image exceeds the download size limit");
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ENCRYPTED_BYTES) {
        await reader.cancel();
        throw new Error("Image exceeds the download size limit");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), size);
}

function detectMimeType(bytes: Buffer): string | undefined {
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && (bytes.toString("ascii", 0, 6) === "GIF87a" || bytes.toString("ascii", 0, 6) === "GIF89a")) return "image/gif";
  if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes.length >= 4 && ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0) || (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a))) return "image/tiff";
  if (bytes.length >= 12 && bytes.toString("ascii", 4, 8) === "ftyp" && /^(avif|avis)$/.test(bytes.toString("ascii", 8, 12))) return "image/avif";
  return undefined;
}

export async function downloadImage(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<ImageContent> {
  if (item.type !== 2 || !item.image_item) throw new Error("Inbound item is not an image");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    const response = await fetch(imageUrl(item, cdnBaseUrl), { signal: controller.signal, redirect: "error" });
    if (!response.ok) throw new Error(`Image download failed (HTTP ${response.status})`);
    let bytes = await readLimited(response);
    const key = imageKey(item);
    if (key) {
      try {
        const decipher = createDecipheriv("aes-128-ecb", key, null);
        bytes = Buffer.concat([decipher.update(bytes), decipher.final()]);
      } catch {
        throw new Error("Image decryption failed");
      }
    }
    if (bytes.length > MAX_ENCRYPTED_BYTES) throw new Error("Image exceeds the download size limit");
    const mimeType = detectMimeType(bytes);
    if (!mimeType) throw new Error("Downloaded content is not a supported raster image");
    return { type: "image", data: bytes.toString("base64"), mimeType };
  } catch (error) {
    if (controller.signal.aborted) throw new Error(signal?.aborted ? "Image download was cancelled" : "Image download timed out");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

function mediaUrl(media: Record<string, unknown> | undefined, cdnBaseUrl: string): URL {
  const fullUrl = media?.full_url;
  if (!fullUrl && !media?.encrypt_query_param) throw new Error("Media download location is missing");
  const url = fullUrl ? new URL(fullUrl as string) : new URL(`${cdnBaseUrl.replace(/\/$/, "")}/download`);
  if (!fullUrl && media?.encrypt_query_param) {
    url.searchParams.set("encrypted_query_param", media?.encrypt_query_param as string);
  }
  if (!isAllowedUrl(url, cdnBaseUrl)) throw new Error("Media URL is outside the configured WeChat CDN");
  return url;
}

function mediaKey(item: ILinkMessageItem): Buffer | undefined {
  const candidates = [
    item.image_item?.aeskey,
    item.image_item?.media?.aes_key,
    item.image_item?.media?.aeskey,
    item.voice_item?.media?.aes_key,
    item.voice_item?.media?.aeskey,
    item.file_item?.media?.aes_key,
    item.file_item?.media?.aeskey,
  ];
  for (const value of candidates) {
    if (typeof value !== "string" || !value) continue;
    if (/^[0-9a-f]{32}$/i.test(value)) return Buffer.from(value, "hex");
    const decoded = Buffer.from(value, "base64");
    if (decoded.length === 16) return decoded;
    const asText = decoded.toString("utf8");
    if (/^[0-9a-f]{32}$/i.test(asText)) return Buffer.from(asText, "hex");
    throw new Error("Invalid media decryption key");
  }
  return undefined;
}

async function downloadMedia(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<Buffer> {
  const media = item.voice_item?.media || item.file_item?.media || item.image_item?.media;
  if (!media) throw new Error("Media is missing");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    const response = await fetch(mediaUrl(media, cdnBaseUrl), { signal: controller.signal, redirect: "error" });
    if (!response.ok) throw new Error(`Media download failed (HTTP ${response.status})`);
    let bytes = await readLimited(response);
    const key = mediaKey(item);
    if (key) {
      try {
        const decipher = createDecipheriv("aes-128-ecb", key, null);
        bytes = Buffer.concat([decipher.update(bytes), decipher.final()]);
      } catch {
        throw new Error("Media decryption failed");
      }
    }
    return bytes;
  } catch (error) {
    if (controller.signal.aborted) throw new Error(signal?.aborted ? "Media download was cancelled" : "Media download timed out");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export async function downloadVoice(message: ILinkMessage, cdnBaseUrl: string, signal?: AbortSignal): Promise<Buffer> {
  const item = message.item_list?.find((entry) => entry.type === 3 && entry.voice_item);
  if (!item) throw new Error("Inbound message does not contain a voice item");
  return downloadMedia(item, cdnBaseUrl, signal);
}

export async function downloadFile(message: ILinkMessage, cdnBaseUrl: string, signal?: AbortSignal): Promise<{ name: string; data: Buffer }> {
  const item = message.item_list?.find((entry) => (entry.type === 4 || entry.type === 5) && entry.file_item);
  if (!item) throw new Error("Inbound message does not contain a file item");
  const data = await downloadMedia(item, cdnBaseUrl, signal);
  const name = typeof item.file_item?.file_name === "string" && item.file_item.file_name.trim()
    ? item.file_item.file_name.trim()
    : `file-${Date.now()}`;
  return { name, data };
}

export async function downloadImages(items: ILinkMessageItem[] | undefined, cdnBaseUrl: string, signal?: AbortSignal): Promise<ImageContent[]> {
  const imageItems = (items || []).filter((item) => item.type === 2 && item.image_item);
  if (imageItems.length > MAX_IMAGES_PER_MESSAGE) throw new Error(`Messages can contain at most ${MAX_IMAGES_PER_MESSAGE} images`);
  return Promise.all(imageItems.map((item) => downloadImage(item, cdnBaseUrl, signal)));
}
