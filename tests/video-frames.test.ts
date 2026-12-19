import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { downloadVideoFrames } from "../src/ilink/video.js";

const cdnBaseUrl = "https://novac2c.cdn.weixin.qq.com/c2c";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jNioAAAAASUVORK5CYII=", "base64");

describe("WeChat video keyframes", () => {
  it("returns up to four scene frames", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-video-test-"));
    const ffmpeg = join(dir, "ffmpeg");
    const fixture = join(dir, "fixture.png");
    writeFileSync(fixture, png);
    writeFileSync(ffmpeg, "#!/bin/sh\nlast=\"\"\nfor arg in \"$@\"; do last=\"$arg\"; done\ncase \"$last\" in\n  *%02d*)\n    out1=$(printf '%s' \"$last\" | sed 's/%02d/01/')\n    out2=$(printf '%s' \"$last\" | sed 's/%02d/02/')\n    cp \"$PI_WECHAT_TEST_PNG\" \"$out1\"\n    cp \"$PI_WECHAT_TEST_PNG\" \"$out2\"\n    ;;\n  *) cp \"$PI_WECHAT_TEST_PNG\" \"$last\" ;;\nesac\n");
    chmodSync(ffmpeg, 0o755);
    const oldFfmpeg = process.env.PI_WECHAT_FFMPEG;
    const oldFixture = process.env.PI_WECHAT_TEST_PNG;
    const originalFetch = globalThis.fetch;
    process.env.PI_WECHAT_FFMPEG = ffmpeg;
    process.env.PI_WECHAT_TEST_PNG = fixture;
    globalThis.fetch = (async () => new Response(Buffer.from("fixture-video"), { status: 200 })) as typeof fetch;
    try {
      const frames = await downloadVideoFrames({
        type: 5,
        video_item: { media: { full_url: `${cdnBaseUrl}/video` } },
      }, cdnBaseUrl);
      assert.equal(frames.length, 2);
      assert.ok(frames.every((frame) => frame.mimeType === "image/png"));
    } finally {
      globalThis.fetch = originalFetch;
      if (oldFfmpeg === undefined) delete process.env.PI_WECHAT_FFMPEG;
      else process.env.PI_WECHAT_FFMPEG = oldFfmpeg;
      if (oldFixture === undefined) delete process.env.PI_WECHAT_TEST_PNG;
      else process.env.PI_WECHAT_TEST_PNG = oldFixture;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
