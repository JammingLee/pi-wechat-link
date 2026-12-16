import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import qrcode from "qrcode-terminal";
import type { QrStatusResponse, WechatAccount } from "../types.js";
import { newId } from "../util.js";
import { ILINK_BASE_URL, ILinkError, requestJson } from "./client.js";

const QR_TIMEOUT_MS = 35_000;
const LOGIN_TIMEOUT_MS = 8 * 60_000;
const MAX_QR_REFRESH = 3;

interface QrCodeResponse {
  qrcode: string;
  qrcode_img_content: string;
}

async function fetchQrCode(localToken?: string): Promise<QrCodeResponse> {
  const response = await requestJson<QrCodeResponse>({
    baseUrl: ILINK_BASE_URL,
    endpoint: "ilink/bot/get_bot_qrcode?bot_type=3",
    body: { local_token_list: localToken ? [localToken] : [] },
    includeBaseInfo: false,
    auth: "bot",
    timeoutMs: QR_TIMEOUT_MS,
  });
  if (!response.qrcode || !response.qrcode_img_content) throw new Error("iLink QR response is incomplete");
  return response;
}

async function pollQrStatus(baseUrl: string, qrcodeValue: string, verifyCode?: string): Promise<QrStatusResponse> {
  const query = new URLSearchParams({ qrcode: qrcodeValue });
  if (verifyCode) query.set("verify_code", verifyCode);
  return requestJson<QrStatusResponse>({
    baseUrl,
    endpoint: `ilink/bot/get_qrcode_status?${query.toString()}`,
    method: "GET",
    auth: "none",
    timeoutMs: QR_TIMEOUT_MS,
  });
}

function printQr(url: string): void {
  stdout.write(`\n请使用微信扫描以下二维码：\n${url}\n\n`);
  qrcode.generate(url, { small: true });
}

async function readVerifyCode(): Promise<string> {
  const rl = createInterface({ input: stdin, output: stdout });
  try {
    return (await rl.question("请输入手机微信显示的数字验证码：")).trim();
  } finally {
    rl.close();
  }
}

export interface LoginResult {
  account?: WechatAccount;
  alreadyConnected: boolean;
}

export async function loginWithQr(options: { existingToken?: string; interactive?: boolean } = {}): Promise<LoginResult> {
  let qr = await fetchQrCode(options.existingToken);
  printQr(qr.qrcode_img_content);
  const deadline = Date.now() + LOGIN_TIMEOUT_MS;
  let baseUrl = ILINK_BASE_URL;
  let refreshCount = 1;
  let pendingVerifyCode: string | undefined;

  while (Date.now() < deadline) {
    let status: QrStatusResponse;
    try {
      status = await pollQrStatus(baseUrl, qr.qrcode, pendingVerifyCode);
    } catch (error) {
      if (error instanceof ILinkError && (error.kind === "timeout" || error.kind === "network")) {
        continue;
      }
      throw error;
    }

    switch (status.status) {
      case "wait":
        break;
      case "scaned":
        pendingVerifyCode = undefined;
        stdout.write("已扫码，请在微信中确认。\n");
        break;
      case "scaned_but_redirect":
        if (status.redirect_host) baseUrl = `https://${status.redirect_host}`;
        break;
      case "expired":
      case "verify_code_blocked": {
        refreshCount++;
        if (refreshCount > MAX_QR_REFRESH) throw new Error("二维码多次过期或验证码错误次数过多，请重新执行登录");
        qr = await fetchQrCode(options.existingToken);
        pendingVerifyCode = undefined;
        printQr(qr.qrcode_img_content);
        break;
      }
      case "binded_redirect":
        stdout.write("该机器人已连接，无需重复登录。\n");
        return { alreadyConnected: true };
      case "confirmed": {
        if (!status.ilink_bot_id || !status.bot_token) throw new Error("登录确认响应缺少 bot_token 或 ilink_bot_id");
        return {
          alreadyConnected: false,
          account: {
            accountId: status.ilink_bot_id,
            token: status.bot_token,
            baseUrl: status.baseurl || baseUrl,
            userId: status.ilink_user_id || "",
            savedAt: new Date().toISOString(),
          },
        };
      }
      default:
        if (status.status?.includes("need_verifycode")) {
          if (!options.interactive) throw new Error("需要手机验证码，请在交互式终端执行 wechatctl login");
          pendingVerifyCode = await readVerifyCode();
        }
        break;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("微信登录超时，请重新执行 wechatctl login");
}

export function loginSessionId(): string {
  return newId("login");
}
