# Changelog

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