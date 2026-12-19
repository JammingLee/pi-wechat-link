export type DeliveryMode = "owner" | "allowlist";

export interface WechatConfig {
  accountId: string;
  baseUrl: string;
  cdnBaseUrl: string;
  dmPolicy: DeliveryMode;
  allowedUsers: string[];
  sessionTitlePrefix: string;
  workerIdleMs: number;
  requestTimeoutMs: number;
  longPollTimeoutMs: number;
  maxSendRetries: number;
  notifyOnStart: boolean;
  mergeImageWaitMs: number;
  mergeTextWaitMs: number;
  mergeMaxBatchMs: number;
  promptTimeoutMs: number;
  promptProgressAfterMs: number;
  promptTimeoutWarningMs: number;
}

export interface WechatAccount {
  accountId: string;
  token: string;
  baseUrl: string;
  userId: string;
  savedAt: string;
}

export interface WechatMedia {
  aes_key?: string;
  aeskey?: string;
  encrypt_query_param?: string;
  encrypt_type?: number;
  full_url?: string;
  url?: string;
  cdn_url?: string;
  media_url?: string;
}

export interface RefMessage {
  title?: string;
  message_id?: string | number;
  msg_id?: string | number;
  message_item?: ILinkMessageItem;
  [key: string]: unknown;
}

export interface ILinkMessageItem {
  type: number;
  create_time_ms?: number;
  update_time_ms?: number;
  is_completed?: boolean;
  text_item?: { text?: string };
  image_item?: {
    aeskey?: string;
    media?: WechatMedia;
    [key: string]: unknown;
  };
  voice_item?: { text?: string; media?: WechatMedia };
  file_item?: { file_name?: string; media?: WechatMedia };
  video_item?: {
    media?: WechatMedia;
    thumb_media?: WechatMedia;
    video_size?: number | string;
    play_length?: number | string;
    video_md5?: string;
    thumb_size?: number | string;
    thumb_height?: number | string;
    thumb_width?: number | string;
    [key: string]: unknown;
  };
  ref_msg?: RefMessage;
  msg_id?: string | number;
}

export interface ILinkMessage {
  seq?: number;
  message_id?: string | number;
  from_user_id?: string;
  to_user_id?: string;
  client_id?: string;
  create_time_ms?: number;
  update_time_ms?: number;
  session_id?: string;
  group_id?: string;
  message_type?: number;
  message_state?: number;
  item_list?: ILinkMessageItem[];
  context_token?: string;
  run_id?: string;
}

export interface GetUpdatesResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  msgs?: ILinkMessage[];
  get_updates_buf?: string;
  longpolling_timeout_ms?: number;
}

export interface SendMessageResponse {
  ret?: number;
  errcode?: number;
  errmsg?: string;
  message_id?: string | number;
}

export interface QrStatusResponse {
  status?: string;
  bot_token?: string;
  ilink_bot_id?: string;
  baseurl?: string;
  ilink_user_id?: string;
  redirect_host?: string;
}

export interface InboundRecord {
  id: number;
  accountId: string;
  peerId: string;
  messageId: string;
  payload: string;
  state: "pending" | "processing" | "interrupted" | "done";
  createdAt: number;
  updatedAt: number;
}

export interface SessionMapping {
  accountId: string;
  peerId: string;
  sessionPath: string;
  title: string;
  updatedAt: number;
}

export type IpcCommand =
  | { type: "status" }
  | { type: "send"; text: string; peerId?: string }
  | { type: "resume"; peerId?: string; pid?: number }
  | { type: "detach"; peerId?: string; sessionPath?: string; pid?: number }
  | { type: "lookup"; sessionPath: string }
  | { type: "reload" }
  | { type: "shutdown" };

export interface IpcResponse {
  ok: boolean;
  error?: string;
  data?: unknown;
}
