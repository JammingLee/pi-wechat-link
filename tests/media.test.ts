import assert from "node:assert/strict";
import { createCipheriv } from "node:crypto";
import { describe, it } from "node:test";
import { downloadImage, downloadImages, downloadVideo, downloadVideoThumbnail, videoMetadata } from "../src/ilink/media.js";
import type { ILinkMessageItem } from "../src/types.js";

const cdnBaseUrl = "https://novac2c.cdn.weixin.qq.com/c2c";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNioAAAAASUVORK5CYII=", "base64");

describe("WeChat image media", () => {
  it("downloads, decrypts and passes a PNG as Pi image content", async () => {
    const key = Buffer.alloc(16, 7);
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const encrypted = Buffer.concat([cipher.update(png), cipher.final()]);
    const originalFetch = globalThis.fetch;
    let requested = "";
    globalThis.fetch = (async (input) => {
      requested = String(input);
      return new Response(encrypted, { status: 200 });
    }) as typeof fetch;
    try {
      const item: ILinkMessageItem = {
        type: 2,
        image_item: { aeskey: key.toString("hex"), media: { full_url: `${cdnBaseUrl}/download?fixture=1` } },
      };
      const result = await downloadImage(item, cdnBaseUrl);
      assert.equal(result.mimeType, "image/png");
      assert.deepEqual(Buffer.from(result.data, "base64"), png);
      assert.match(requested, /novac2c\.cdn\.weixin\.qq\.com/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  for (const encoding of ["raw-base64", "hex-base64", "plaintext"]) {
    it("supports protocol " + encoding + " and builds the encrypted CDN query", async () => {
      const key = Buffer.alloc(16, 7);
      const cipher = createCipheriv("aes-128-ecb", key, null);
      const encrypted = Buffer.concat([cipher.update(png), cipher.final()]);
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async (input) => {
        const url = new URL(String(input));
        assert.equal(url.pathname, "/c2c/download");
        assert.equal(url.searchParams.get("encrypted_query_param"), "a+b/c==");
        return new Response(encoding === "plaintext" ? png : encrypted);
      }) as typeof fetch;
      try {
        const result = await downloadImage({ type: 2, image_item: { media: {
          encrypt_query_param: "a+b/c==",
          aes_key: encoding === "plaintext" ? undefined : encoding === "raw-base64" ? key.toString("base64") : Buffer.from(key.toString("hex")).toString("base64"),
        } } }, cdnBaseUrl);
        assert.deepEqual(Buffer.from(result.data, "base64"), png);
      } finally { globalThis.fetch = originalFetch; }
    });
  }

  it("reports missing locations, malformed keys and download errors", async () => {
    await assert.rejects(downloadImage({ type: 2, image_item: {} }, cdnBaseUrl), /location is missing/);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(png)) as typeof fetch;
    try {
      await assert.rejects(downloadImage({ type: 2, image_item: { aeskey: "invalid-key", media: { full_url: cdnBaseUrl + "/download" } } }, cdnBaseUrl), /Invalid image decryption key/);
      globalThis.fetch = (async () => new Response(null, { status: 403 })) as typeof fetch;
      await assert.rejects(downloadImage({ type: 2, image_item: { media: { full_url: cdnBaseUrl + "/download" } } }, cdnBaseUrl), /HTTP 403/);
      globalThis.fetch = (async () => new Response(png, { headers: { "content-length": String(11 * 1024 * 1024) } })) as typeof fetch;
      await assert.rejects(downloadImage({ type: 2, image_item: { media: { full_url: cdnBaseUrl + "/download" } } }, cdnBaseUrl), /size limit/);
    } finally { globalThis.fetch = originalFetch; }
  });

  it("rejects image URLs outside the configured CDN before making a request", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error("should not fetch"); }) as typeof fetch;
    try {
      await assert.rejects(() => downloadImage({ type: 2, image_item: { media: { full_url: "https://example.com/image.png" } } }, cdnBaseUrl), /outside the configured WeChat CDN/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("downloads and decrypts a video thumbnail as Pi image content", async () => {
    const key = Buffer.alloc(16, 9);
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const encrypted = Buffer.concat([cipher.update(png), cipher.final()]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(encrypted, { status: 200 })) as typeof fetch;
    try {
      const item: ILinkMessageItem = {
        type: 5,
        video_item: {
          thumb_media: { full_url: `${cdnBaseUrl}/thumb`, aes_key: key.toString("hex") },
          video_size: 12 * 1024 * 1024,
          play_length: 15,
          thumb_width: 1080,
          thumb_height: 1920,
          video_md5: "fixture-md5",
        },
      };
      const result = await downloadVideoThumbnail(item, cdnBaseUrl);
      assert.equal(result.mimeType, "image/png");
      assert.deepEqual(Buffer.from(result.data, "base64"), png);
      assert.deepEqual(videoMetadata(item), { size: 12 * 1024 * 1024, duration: 15, width: 1080, height: 1920, md5: "fixture-md5" });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("falls back to the encrypted CDN query when a video thumbnail full URL returns 404", async () => {
    const key = Buffer.alloc(16, 11);
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const encrypted = Buffer.concat([cipher.update(png), cipher.final()]);
    const originalFetch = globalThis.fetch;
    const requested: string[] = [];
    globalThis.fetch = (async (input) => {
      const url = String(input);
      requested.push(url);
      if (requested.length === 1) return new Response(null, { status: 404 });
      const parsed = new URL(url);
      assert.equal(parsed.pathname, "/c2c/download");
      assert.equal(parsed.searchParams.get("encrypted_query_param"), "video-query");
      assert.equal(parsed.searchParams.get("taskid"), "video-task");
      return new Response(encrypted, { status: 200 });
    }) as typeof fetch;
    try {
      const result = await downloadVideoThumbnail({
        type: 5,
        video_item: { thumb_media: { full_url: `${cdnBaseUrl}/stale-thumb?encrypted_query_param=stale&taskid=video-task`, encrypt_query_param: "video-query", aes_key: key.toString("hex") } },
      }, cdnBaseUrl);
      assert.deepEqual(Buffer.from(result.data, "base64"), png);
      assert.equal(requested.length, 2);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("retries when video media is not ready yet", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      if (calls < 3) return new Response(null, { status: 404 });
      return new Response(png, { status: 200 });
    }) as typeof fetch;
    try {
      const result = await downloadVideoThumbnail({
        type: 5,
        video_item: { thumb_media: { full_url: `${cdnBaseUrl}/thumb` } },
      }, cdnBaseUrl);
      assert.deepEqual(Buffer.from(result.data, "base64"), png);
      assert.equal(calls, 3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("downloads and decrypts the main video media", async () => {
    const key = Buffer.alloc(16, 13);
    const cipher = createCipheriv("aes-128-ecb", key, null);
    const encrypted = Buffer.concat([cipher.update(png), cipher.final()]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(encrypted, { status: 200 })) as typeof fetch;
    try {
      const result = await downloadVideo({
        type: 5,
        video_item: { media: { full_url: `${cdnBaseUrl}/video`, aes_key: key.toString("hex") } },
      }, cdnBaseUrl);
      assert.deepEqual(result, png);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("limits each inbound message to four images", async () => {
    const items = Array.from({ length: 5 }, () => ({ type: 2, image_item: { media: { full_url: `${cdnBaseUrl}/image` } } }));
    await assert.rejects(() => downloadImages(items, cdnBaseUrl), /at most 4 images/);
  });
});
