# Changelog

## 0.1.20 - 2026-12-24

- Revert inline `data:image/...;base64,...` embedding in chat replies: Cherry Studio's reply-loop detector treats the long base64 token as a loop and stops the reply. Remote image generation should use `POST /v1/images/generations` (which now returns inline `b64_json` through Magpie) rather than asking `muse-spark` to draw inline.
- Keep the v0.1.19 remote image API fix for `/v1/images/generations` and `/v1/images/edits` (inline `b64_json` with MIME type).

## 0.1.19 - 2026-12-24

- Remote-friendly images: synchronous `/v1/images/generations` and `/v1/images/edits` now return inline `b64_json` bytes even when the caller asks for `url` / omits `response_format`. This prevents Magpie from handing remote clients an unreachable `http://127.0.0.1:18610/v1/media/...` link.
- Images generated during a `muse-spark` chat turn are embedded as `data:image/...;base64,...` Markdown so remote Cherry Studio and other Markdown renderers can display them without access to the Magpie host loopback.
- Keep the plugin's own async `image_status` task view compact by leaving `result.url` in place while sync Magpie drawing receives inline bytes.

## 0.1.18 - 2026-12-24

- Tie the backend runtime tag to the plugin package version. v0.1.17 kept the old runtime tag by mistake, so Magpie reused the already-running v0.1.16 Python backend and never loaded the v0.1.17 wait fix. Every future plugin version bump now restarts the backend and re-applies the compatibility layer automatically.

## 0.1.17 - 2026-12-24

- Do not stop an async generation turn on a transient `agent.status` online/idle event after the acknowledgement. Muse sends that while its background video job is still running; wait until the follow-up text/media arrives or the request timeout expires.

## 0.1.16 - 2026-12-24

- Stop echoing Cherry/OpenAI `messages` history into Muse as a synthetic transcript. Only system instructions plus the latest user message are sent; this removes duplicated `assistant: ...` blocks from both replies and Muse's visible history.
- Keep chat streams listening after the first `delta.message_done`. Muse may acknowledge a generation and push the real follow-up messages and media minutes later; the old stream returned at the acknowledgement and dropped the rest.
- Stream chat text live instead of buffering the whole reply, and attach generated image/video files as Markdown links when Muse pushes them during a chat turn.
- Refresh the compatibility layer in an existing backend directory on every plugin upgrade, and restart the backend via a new runtime tag so the fixes take effect even when the pinned backend commit is unchanged.

## 0.1.15 - 2026-12-24

- Fix the root cause of failed Cookie logins: Magpie reads `authorize` from `auth.methods[].authorize`, not from the top-level auth hook. Move the Cookie handler onto the `api` method so Magpie actually validates/imports the Cookie instead of saving the pasted Cookie as an API key.
- Treat all Muse Proto credentials as one pooled account so a correct login replaces legacy credentials whose stored key was mistakenly the pasted Cookie.
- Self-heal existing broken credentials whose metadata still contains the original pasted Cookie.

## 0.1.14 - 2026-12-24

- Verify the encrypted Cookie backup file is actually written during login; fail login with the underlying error instead of silently reporting success.
- Verify the inline backup token is generated before reporting login success.
- Record a non-secret login snapshot and report host PID, credential metadata keys, key tails, dataDir files, and last-login snapshot in empty-pool errors.

## 0.1.13 - 2026-12-24

- Store an encrypted Cookie backup token in the Magpie credential metadata as well as on disk.
- Before a model request, if the backend account pool is empty, decrypt and re-import that credential token automatically. This restores the account even when the plugin host kills the backend and the backend SQLite database is lost between logins and requests.

## 0.1.12 - 2026-12-24

- Include backend PID, ensure reuse state, encrypted Cookie backup status, and plugin data directory in empty-pool diagnostics to identify runtime/data-directory mismatches.

## 0.1.11 - 2026-12-24

- Never report Cookie login success unless the newly imported account is actually visible in the backend account list.
- Surface backend account-list HTTP/format errors and include port/account-count/restore diagnostics in pool failures instead of silently treating a failed list request as an empty pool.

## 0.1.10 - 2026-12-24

- Save a pasted Muse Cookie immediately instead of holding the login button open during the backend's slow, synchronous account check and workspace lease.
- Serialize login/import and request-time pool recovery so they cannot run two blocking `/check` operations at once.
- Remove the automatic startup pool check that could race with a manual login and make the first click look unresponsive.
- Treat only `ok=true` and `assigned=true` accounts as usable; workspace verification is deferred to the request loader before the first model call.

## 0.1.9 - 2026-12-24

- When upgrading from an older plugin that did not persist a backend PID, find the existing `uvicorn app.main:app` listener by its port, verify its command line, and retire it before spawning the upgraded backend.
- Covers Linux `/proc`, Windows `netstat`, and macOS `lsof` so the first upgrade to the tagged runtime is reliable.

## 0.1.8 - 2026-12-24

- Stamp the spawned backend with a runtime tag and retire the previous verified `uvicorn app.main:app` process on plugin upgrades.
- Ensures the no-proxy environment and compatibility patches are applied immediately after upgrading instead of reusing a stale backend process.

## 0.1.7 - 2026-12-24

- Encrypt and keep a Cookie backup in plugin data; automatically restore and re-check it if the backend account pool loses its usable account.
- Verify after login that the new account is actually visible/enabled/assigned in the backend account list, not merely that the check endpoint returned 200.
- Before every chat request confirm the pool has a usable account; self-heal from backup or re-check pending accounts instead of returning a bare backend 502.
- Prevent the Muse backend from inheriting Magpie's global proxy environment; Muse traffic now follows the backend/account proxy settings.

## 0.1.6 - 2026-12-24

- Verify and lease the Muse workspace immediately after Cookie import/update instead of reporting success with an unusable `assigned=false` pool account.
- On plugin startup, automatically re-check existing unverified or pending-workspace accounts in the local backend.

## 0.1.5 - 2026-12-24

- Always use the bundled backend's current canonical API key in the auth loader and model refresh, instead of a stale key Magpie may retain after reinstall/reload.
- Recover automatically from `401 invalid_api_key` without asking the user to paste the Muse Cookie again.

## 0.1.4 - 2026-12-24

- Fix plugin option resolution for the current Magpie host: read only the saved `options` object instead of the legacy `input.magpie.option()` provider-option API.
- Restore the intended default `autoStart: true` and pinned backend ref when no options were saved in Magpie.

## 0.1.3 - 2026-12-24

- Wait for the bundled local backend to finish bootstrapping before a chat request, avoiding `ECONNREFUSED` immediately after a plugin update or Magpie restart.

## 0.1.2 - 2026-12-24

- Treat repeated Muse logins as one Magpie provider credential; all Muse accounts remain pooled in the local backend.
- Add `auth.same` so old and new credentials pointing at the same backend key are merged by Magpie.

## 0.1.1 - 2026-12-24

- Put remote-friendly Cookie login first in the sign-in picker.
- Clearly label automatic browser login as local-desktop only.
- Fail before opening a loopback progress page when the Magpie host has no browser.

## 0.1.0 - 2026-12-24

- Initial self-managed Muse pure-protocol Magpie plugin.
- Auto-download and launch the pinned `qianhu111/muse2api_bat` backend.
- Bootstrap Python with system Python or portable `uv`.
- Add Cookie/browser login, chat/image/video model declarations, four media tools,
  local OpenAI-compatible API, and the missing video content download endpoints.