import { createDecipheriv } from "node:crypto";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ILinkMessage, ILinkMessageItem } from "../types.js";
import { sleep } from "../util.js";

const MAX_ENCRYPTED_BYTES = 10 * 1024 * 1024 + 16;
const MAX_VIDEO_ENCRYPTED_BYTES = 50 * 1024 * 1024 + 16;
const MAX_IMAGES_PER_MESSAGE = 4;
const REQUEST_TIMEOUT_MS = 20_000;

function isAllowedUrl(url: URL, cdnBaseUrl: string): boolean {
  const base = new URL(cdnBaseUrl);
  const localHttp = url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1");
  if (url.protocol !== "https:" && !localHttp) return false;
  return url.host === base.host || url.hostname.endsWith(".cdn.weixin.qq.com");
}

function mediaLocation(media: { full_url?: string; encrypt_query_param?: string } | undefined, cdnBaseUrl: string, label: string): URL {
  const fullUrl = media?.full_url;
  if (!fullUrl && !media?.encrypt_query_param) throw new Error(`${label} download location is missing`);
  const url = fullUrl ? new URL(fullUrl) : new URL(`${cdnBaseUrl.replace(/\/$/, "")}/download`);
  if (!fullUrl && media?.encrypt_query_param) {
    url.searchParams.set("encrypted_query_param", media.encrypt_query_param);
  }
  if (!isAllowedUrl(url, cdnBaseUrl)) throw new Error(`${label} URL is outside the configured WeChat CDN`);
  return url;
}

function queryMediaLocation(media: { encrypt_query_param?: string }, cdnBaseUrl: string, label: string, fullUrl?: string): URL {
  if (!media.encrypt_query_param) throw new Error(`${label} encrypted query parameter is missing`);
  const url = new URL(`${cdnBaseUrl.replace(/\/$/, "")}/download`);
  url.searchParams.set("encrypted_query_param", media.encrypt_query_param);
  if (fullUrl) {
    const source = new URL(fullUrl);
    for (const [key, value] of source.searchParams) {
      if (key !== "encrypted_query_param" && key !== "encrypt_query_param") url.searchParams.set(key, value);
    }
  }
  if (!isAllowedUrl(url, cdnBaseUrl)) throw new Error(`${label} URL is outside the configured WeChat CDN`);
  return url;
}

function parseMediaKey(candidates: Array<string | undefined>, label: string): Buffer | undefined {
  for (const value of candidates) {
    if (typeof value !== "string" || !value) continue;
    if (/^[0-9a-f]{32}$/i.test(value)) return Buffer.from(value, "hex");
    const decoded = Buffer.from(value, "base64");
    if (decoded.length === 16) return decoded;
    const asText = decoded.toString("utf8");
    if (/^[0-9a-f]{32}$/i.test(asText)) return Buffer.from(asText, "hex");
    throw new Error(`Invalid ${label.toLowerCase()} decryption key`);
  }
  return undefined;
}

async function readLimited(response: Response, maxBytes = MAX_ENCRYPTED_BYTES, label = "Image"): Promise<Buffer> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel();
    throw new Error(`${label} exceeds the download size limit`);
  }
  if (!response.body) {
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error(`${label} exceeds the download size limit`);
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
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`${label} exceeds the download size limit`);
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

async function fetchDecryptedMedia(
  media: { full_url?: string; encrypt_query_param?: string; aes_key?: string; aeskey?: string } | undefined,
  extraKeys: Array<string | undefined>,
  label: string,
  cdnBaseUrl: string,
  signal?: AbortSignal,
  maxBytes = MAX_ENCRYPTED_BYTES,
): Promise<Buffer> {
  if (!media) throw new Error(`${label} download location is missing`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    const firstUrl = mediaLocation(media, cdnBaseUrl, label);
    const urls = [firstUrl];
    if (media.full_url && media.encrypt_query_param) urls.push(queryMediaLocation(media, cdnBaseUrl, label, media.full_url));
    let requestUrl = firstUrl;
    let response: Response | undefined;
    const attempts: Array<{ url: string; status: number; queryKeys: string[]; encoded: boolean }> = [];
    for (let attempt = 0; attempt < 3; attempt++) {
      requestUrl = urls[Math.min(attempt, urls.length - 1)] ?? firstUrl;
      response = await fetch(requestUrl, { signal: controller.signal, redirect: "error" });
      if (response.ok) break;
      const status = response.status;
      attempts.push({
        url: `${requestUrl.origin}${requestUrl.pathname}`,
        status,
        queryKeys: [...requestUrl.searchParams.keys()],
        encoded: /%[0-9a-f]{2}/i.test(requestUrl.search),
      });
      await response.body?.cancel();
      if (status === 404 && attempt < 2) {
        await sleep(500 * 2 ** attempt, signal);
        continue;
      }
      throw new Error(`${label} download failed (HTTP ${status}; attempts=${JSON.stringify(attempts)})`);
    }
    if (!response?.ok) throw new Error(`${label} download failed`);
    let bytes = await readLimited(response, maxBytes, label);
    const key = parseMediaKey([...extraKeys, media.aes_key, media.aeskey], label);
    if (key) {
      try {
        const decipher = createDecipheriv("aes-128-ecb", key, null);
        bytes = Buffer.concat([decipher.update(bytes), decipher.final()]);
      } catch {
        throw new Error(`${label} decryption failed`);
      }
    }
    if (bytes.length > maxBytes) throw new Error(`${label} exceeds the download size limit`);
    return bytes;
  } catch (error) {
    if (controller.signal.aborted) throw new Error(signal?.aborted ? `${label} download was cancelled` : `${label} download timed out`);
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

export function imageContentFromBytes(bytes: Buffer, label: string): ImageContent {
  const mimeType = detectMimeType(bytes);
  if (!mimeType) throw new Error(`Downloaded content is not a supported raster image`);
  return { type: "image", data: bytes.toString("base64"), mimeType };
}

export async function downloadImage(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<ImageContent> {
  if (item.type !== 2 || !item.image_item) throw new Error("Inbound item is not an image");
  const bytes = await fetchDecryptedMedia(item.image_item.media, [item.image_item.aeskey], "Image", cdnBaseUrl, signal);
  return imageContentFromBytes(bytes, "Image");
}

export async function downloadVideoThumbnail(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<ImageContent> {
  if (item.type !== 5 || !item.video_item?.thumb_media) throw new Error("Inbound item is not a video with a thumbnail");
  const bytes = await fetchDecryptedMedia(item.video_item.thumb_media, [], "Video thumbnail", cdnBaseUrl, signal);
  return imageContentFromBytes(bytes, "Video thumbnail");
}

export async function downloadVideo(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<Buffer> {
  if (item.type !== 5 || !item.video_item?.media) throw new Error("Inbound item is not a video");
  return fetchDecryptedMedia(item.video_item.media, [], "Video", cdnBaseUrl, signal, MAX_VIDEO_ENCRYPTED_BYTES);
}

export function videoMetadata(item: ILinkMessageItem): { size?: number; duration?: number; width?: number; height?: number; md5?: string } | undefined {
  if (item.type !== 5 || !item.video_item) return undefined;
  const number = (value: number | string | undefined): number | undefined => {
    if (value == null || value === "") return undefined;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  };
  return {
    size: number(item.video_item.video_size),
    duration: number(item.video_item.play_length),
    width: number(item.video_item.thumb_width),
    height: number(item.video_item.thumb_height),
    md5: item.video_item.video_md5,
  };
}

async function downloadMedia(item: ILinkMessageItem, cdnBaseUrl: string, signal?: AbortSignal): Promise<Buffer> {
  const media = item.voice_item?.media || item.file_item?.media || item.image_item?.media;
  if (!media) throw new Error("Media is missing");
  return fetchDecryptedMedia(media, [item.image_item?.aeskey], "Media", cdnBaseUrl, signal);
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
