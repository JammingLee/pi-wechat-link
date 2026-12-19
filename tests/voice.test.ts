import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { transcribeVoice } from "../src/ilink/voice.js";

const cdnBaseUrl = "https://novac2c.cdn.weixin.qq.com/c2c";

describe("WeChat voice transcription", () => {
  it("uses provided voice text without downloading media", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error("should not fetch"); }) as typeof fetch;
    try {
      const text = await transcribeVoice({ item_list: [{ type: 3, voice_item: { text: "已有转写" } }] }, cdnBaseUrl);
      assert.equal(text, "已有转写");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("converts audio and invokes whisper when text is absent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-wechat-voice-test-"));
    const ffmpeg = join(dir, "ffmpeg");
    const whisper = join(dir, "whisper");
    writeFileSync(ffmpeg, "#!/bin/sh\nfor last do :; done\ncp \"$3\" \"$last\"\n");
    writeFileSync(whisper, "#!/bin/sh\nout=\"\"\nprev=\"\"\nfor arg in \"$@\"; do\n  if [ \"$prev\" = \"--output_dir\" ]; then out=\"$arg\"; fi\n  prev=\"$arg\"\ndone\nprintf '转写成功\\n' > \"$out/audio.txt\"\n");
    chmodSync(ffmpeg, 0o755);
    chmodSync(whisper, 0o755);
    const oldFfmpeg = process.env.PI_WECHAT_FFMPEG;
    const oldWhisper = process.env.PI_WECHAT_WHISPER;
    const originalFetch = globalThis.fetch;
    process.env.PI_WECHAT_FFMPEG = ffmpeg;
    process.env.PI_WECHAT_WHISPER = whisper;
    globalThis.fetch = (async () => new Response(Buffer.from("fixture-audio"), { status: 200 })) as typeof fetch;
    try {
      const text = await transcribeVoice({
        item_list: [{ type: 3, voice_item: { media: { full_url: `${cdnBaseUrl}/voice` } } }],
      }, cdnBaseUrl);
      assert.equal(text, "转写成功");
    } finally {
      globalThis.fetch = originalFetch;
      if (oldFfmpeg === undefined) delete process.env.PI_WECHAT_FFMPEG;
      else process.env.PI_WECHAT_FFMPEG = oldFfmpeg;
      if (oldWhisper === undefined) delete process.env.PI_WECHAT_WHISPER;
      else process.env.PI_WECHAT_WHISPER = oldWhisper;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
