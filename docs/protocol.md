# Protocol notes

## Baseline

`pi-wechat-link` targets the stable Tencent `openclaw-weixin` 2.4.10 wire behavior.

- API base: `https://ilinkai.weixin.qq.com`
- CDN base: `https://novac2c.cdn.weixin.qq.com/c2c`
- App id: `bot`
- `base_info.channel_version`: `2.4.10/pi-wechat-link-<version>`
- `base_info.bot_agent`: `PiWechatLink/<version>`

The official protocol document states that client types and behavior do not establish the complete server contract. The adapter is therefore isolated behind `src/ilink/client.ts` and covered by contract tests.

## Login

1. `POST /ilink/bot/get_bot_qrcode?bot_type=3`
2. Display `qrcode_img_content`
3. `GET /ilink/bot/get_qrcode_status?qrcode=...`
4. Handle `need_verifycode`, `expired`, `verify_code_blocked`, `scaned_but_redirect`, and `binded_redirect`
5. Persist `bot_token`, `ilink_bot_id`, `baseurl`, and `ilink_user_id`

Credentials are stored in `account.json` with mode `0600`.

## Inbound

- `POST /ilink/bot/getupdates`
- Request carries the previous `get_updates_buf`
- Server long-poll timeout is 35 seconds
- Cursor and original messages are committed in one SQLite transaction
- Duplicate message IDs are suppressed
- `processing` records become `interrupted` after a crash and are not replayed automatically

## Outbound

- `POST /ilink/bot/sendmessage`
- Reply carries the latest per-peer `context_token`
- Text is split into chunks of at most 1800 characters
- Outbox entries are persisted before sending
- `-14` pauses the account for one hour
- `-2` is retried with backoff; `unknown error` / `prepare failed` are treated as session-not-ready

## Typing

- `POST /ilink/bot/getconfig` obtains `typing_ticket`
- `POST /ilink/bot/sendtyping` with status `1` starts and `2` stops typing

## Deliberately deferred

- Image, voice, file, and video CDN encryption/decryption
- Quote cache and multi-image batching
- Group chat handling
- Proactive push guarantees
- Multi-account routing

## References

- https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/docs/protocol.md
- https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/api/api.ts
- https://github.com/Tencent/openclaw-weixin/blob/v2.4.10/src/auth/login-qr.ts
- https://github.com/Tencent/openclaw-weixin/blob/main/src/storage/inbound-journal.ts
- https://github.com/NousResearch/hermes-official-plugins/blob/main/weixin/adapter.py
