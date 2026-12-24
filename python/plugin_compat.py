"""Compatibility routes and runtime fixes added by magpie-plugin-muse-proto.

The plugin adds the OpenAI-style video-content endpoints that Magpie and other
clients use after a video task reaches ``completed``, plus two chat fixes:

1. Chat requests only send the newest user message to Muse.  The bundled
   backend used to flatten the entire OpenAI message list into text containing
   ``assistant: ...`` labels.  Muse already keeps conversation state, so that
   transcript was both duplicated and polluted on every turn.
2. A Muse reply is not necessarily one streamed message.  When the assistant
   starts an image/video/background step it may finish the acknowledgement
   with ``delta.message_done`` and push the real result minutes later.  The
   original stream returned at that first acknowledgement.  This version keeps
   the stream alive for follow-up messages and generated media, and attaches
   the saved media URL to the reply.
"""

from __future__ import annotations

import asyncio
import json
import mimetypes
import os
import queue
import threading
import time
import uuid
from pathlib import Path
from typing import Any, AsyncIterator, Iterator


_ASYNC_HINTS = (
    "正在生成",
    "生成中",
    "正在制作",
    "制作中",
    "正在渲染",
    "渲染中",
    "正在处理",
    "处理中",
    "好了我发",
    "好了发给你",
    "完成后发",
    "马上给你",
    "稍等一下",
    "稍等",
    "请稍候",
    "等我",
    "我来生成",
    "帮你生成",
    "开始生成",
    "正在帮你",
    "正在为你",
    "generating",
    "creating",
    "rendering",
    "working on",
    "will send",
    "i'll send",
    "i’ll send",
    "i will send",
    "in progress",
    "give me a moment",
    "one moment",
    "hold on",
)

_ACTIVE_CODES = {"working", "responding", "thinking", "running", "generating", "busy"}
_IDLE_CODES = {"online", "idle", "ready", "done", "completed", "waiting"}


def looks_async(text: str) -> bool:
    low = (text or "").lower()
    return any(hint in low for hint in _ASYNC_HINTS)


def extract_message_text(value: Any) -> str:
    """Return text parts of an OpenAI message content field."""
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, list):
        parts: list[str] = []
        for item in value:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, dict):
                if item.get("type") in (None, "text", "input_text", "output_text"):
                    text = item.get("text")
                    if isinstance(text, str):
                        parts.append(text)
        return "\n".join(p for p in parts if p).strip()
    return ""


def latest_user_prompt(body: dict[str, Any]) -> str:
    """Send only system instructions + the newest user turn to stateful Muse.

    Previous assistant messages are deliberately not echoed back: Muse keeps
    the conversation, and echoing them caused the API to paste transcripts like
    ``assistant: ...`` into the visible Muse chat and into later answers.
    """
    explicit = body.get("prompt")
    if isinstance(explicit, str) and explicit.strip():
        return explicit.strip()

    messages = body.get("messages")
    if not isinstance(messages, list) or not messages:
        return "hi"

    system_parts: list[str] = []
    latest_user = ""
    for message in messages:
        if not isinstance(message, dict):
            continue
        role = str(message.get("role") or "user").strip().lower()
        text = extract_message_text(message.get("content"))
        if not text:
            continue
        if role == "system":
            system_parts.append(text)
        elif role in ("user", "human"):
            latest_user = text
        # assistant/tool history is omitted on purpose (Muse is stateful)

    if not latest_user:
        # Some non-standard clients only send an unlabeled message.
        latest_user = extract_message_text(messages[-1].get("content")) or "hi"
    if system_parts:
        return "\n\n".join(system_parts + [latest_user])
    return latest_user


def _transcript_text(payload: dict[str, Any]) -> str:
    transcript = payload.get("transcript") or {}
    messages = transcript.get("messages") if isinstance(transcript, dict) else None
    parts: list[str] = []
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        role = message.get("role") or message.get("sender") or message.get("author")
        if isinstance(role, str) and role.lower() not in ("assistant", "model", "muse"):
            continue
        content = message.get("content") or []
        if isinstance(content, str):
            parts.append(content)
        elif isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") in (None, "text"):
                    text = block.get("text")
                    if isinstance(text, str):
                        parts.append(text)
    return "".join(parts)


def _save_resource(media_dir: str, resource: dict[str, Any], data: bytes, kind: str) -> tuple[str, str]:
    mime = str(resource.get("mime") or resource.get("mime_type") or "").lower()
    remote = str(resource.get("path") or resource.get("uri") or "")
    ext = Path(remote).suffix.lower() or mimetypes.guess_extension(mime) or (".mp4" if kind == "video" else ".png")
    if ext == ".jpeg":
        ext = ".jpg"
    os.makedirs(media_dir, exist_ok=True)
    filename = uuid.uuid4().hex + ext
    with open(os.path.join(media_dir, filename), "wb") as handle:
        handle.write(data)
    return filename, mime or mimetypes.guess_type(filename)[0] or "application/octet-stream"


async def _chat_event_stream(
    self,
    cookies: dict[str, str],
    prompt: str,
    *,
    timeout: int,
    account_id: str | None,
    proxy: dict | None,
    marker: str | None,
    timeline: list | None,
    use_pool: bool,
) -> AsyncIterator[dict[str, Any]]:
    """Chat stream that understands Muse multi-message / async media turns.

    Based on the bundled protocol engine's ``_stream`` but, for chat (not the
    explicit image/video endpoints), it keeps listening after
    ``delta.message_done``.  We only stop when the assistant is idle after a
    normal reply, or after follow-up media/text becomes quiet, or at timeout.
    """
    from app.muse_engine.engine import MuseGenerationError
    from app.muse_engine.protocol_client import HatchProtocolClient
    from app.muse_engine.protocol_engine import _media_candidates, _payload_device_id, _resource_kind
    from app.muse_engine.protocol_pool import get_worker
    from app.muse_engine.service import media_url

    deadline = time.monotonic() + max(10, int(timeout))
    wall0 = time.perf_counter()
    worker = None
    listener = None
    client = None
    pooled = bool(use_pool and account_id and use_pool)
    text_parts: list[str] = []
    candidates: list[dict[str, Any]] = []
    media_seen: set[str] = set()
    attachments = 0
    saw_done = False
    first_done_at: float | None = None
    last_event_at = time.monotonic()
    maybe_async = False
    saw_followup = False
    saw_online = False

    def note(name: str, **extra: Any) -> None:
        if timeline is not None:
            timeline.append({"t_ms": round((time.perf_counter() - wall0) * 1000, 1), "event": name, **extra})

    try:
        if pooled:
            worker = get_worker(str(account_id))
            client = await worker.acquire(cookies, proxy)
            node_id = client.new_task_node()
            listener = await worker.register_listener(node_id)
            local_sub_id = None
        else:
            client = HatchProtocolClient(cookies, proxy=proxy)
            client._mark("connect_start")
            await client.connect()
            local_sub_id, _subscription = await client.subscribe()
            node_id = client.node_id

        client._mark("stream_start")
        body = {"items": [{"type": "text", "text": prompt}], "node_id": node_id, "capabilities": {}}
        if marker:
            body["metadata"] = {"client_marker": marker}
        sent = await client.request("POST", "/chat/stream", body, 60)
        if sent.status != 200:
            raise MuseGenerationError(f"chat.stream HTTP {sent.status}")
        try:
            ack = sent.json()
        except Exception:
            ack = {}
        if not isinstance(ack, dict):
            ack = {}
        note("stream_ack", node_id=node_id, message_id=str(ack.get("message_id") or ""))
        scan_offset = 0

        while time.monotonic() < deadline:
            events: list[dict[str, Any]] = []
            if pooled:
                while True:
                    try:
                        events.append(listener.queue.get_nowait())
                    except asyncio.QueueEmpty:
                        break
                if not events:
                    try:
                        events.append(await asyncio.wait_for(listener.queue.get(), timeout=0.5))
                    except asyncio.TimeoutError:
                        events = []
            else:
                raw = bytes(client.responses[local_sub_id].body)
                complete = raw.rfind(b"\n", scan_offset)
                if complete >= scan_offset:
                    for line in raw[scan_offset : complete + 1].splitlines():
                        if not line.strip():
                            continue
                        try:
                            events.append(__import__("json").loads(line))
                        except (ValueError, UnicodeDecodeError):
                            continue
                    scan_offset = complete + 1
                else:
                    try:
                        await client.wait_update(local_sub_id, 0.5)
                    except asyncio.TimeoutError:
                        pass

            for event in events:
                if not isinstance(event, dict):
                    continue
                if event.get("type") == "pool_error":
                    raise MuseGenerationError("Noise 连接已断开，请重试")
                name = str(event.get("event") or event.get("type") or "")
                payload = event.get("payload")
                if name == "res" or not isinstance(payload, dict):
                    continue
                device_id = _payload_device_id(payload)
                ours = device_id == node_id

                if name == "agent.status" and (device_id is None or ours):
                    code = str(payload.get("activity_code") or payload.get("status") or "").lower()
                    if code in _ACTIVE_CODES:
                        last_event_at = time.monotonic()
                    elif code in _IDLE_CODES:
                        if saw_done and maybe_async:
                            saw_online = True
                        last_event_at = time.monotonic()
                    continue

                if not ours:
                    continue

                if name in ("delta.text_append", "delta.text_delta"):
                    delta = payload.get("text")
                    if not isinstance(delta, str):
                        delta = payload.get("delta")
                    delta = delta if isinstance(delta, str) else ""
                    if delta:
                        text_parts.append(delta)
                        if saw_done:
                            saw_followup = True
                            maybe_async = True
                        last_event_at = time.monotonic()
                        yield {"type": "text", "text": delta}
                elif name == "delta.message_start":
                    last_event_at = time.monotonic()
                    if saw_done:
                        saw_followup = True
                        maybe_async = True
                elif name in (
                    "delta.presentation",
                    "delta.message_done",
                    "delta.tool_done",
                    "delta.placeholder",
                    "delta.tool_start",
                    "delta.tool_update",
                    "task.status",
                ):
                    last_event_at = time.monotonic()
                    _media_candidates(payload, candidates)
                    if name == "delta.message_done":
                        status = payload.get("status")
                        if status not in (None, "completed"):
                            raise MuseGenerationError(f"Muse generation failed: {status}")
                        if not text_parts:
                            final_text = _transcript_text(payload)
                            if final_text:
                                text_parts.append(final_text)
                                yield {"type": "text", "text": final_text}
                        now = time.monotonic()
                        saw_done = True
                        first_done_at = first_done_at or now
                        if not maybe_async:
                            maybe_async = looks_async("".join(text_parts))
                        note("message_done", text_len=sum(len(x) for x in text_parts))
                elif name == "delta.message_removed":
                    raise MuseGenerationError("Muse removed the generation before completion")

            # Save any newly discovered generated media and expose a link to it.
            while candidates:
                entry = candidates.pop(0)
                resource = entry.get("resource") if isinstance(entry, dict) else None
                if not isinstance(resource, dict):
                    continue
                kind = _resource_kind(resource)
                if kind not in ("image", "video"):
                    continue
                path = str(resource.get("path") or resource.get("uri") or "")
                if not path or path in media_seen:
                    continue
                media_seen.add(path)
                try:
                    data = await client.download_bytes(resource)
                except Exception:
                    continue
                filename, mime = _save_resource(self.cfg.media_dir, resource, data, kind)
                url = media_url(filename)
                attachment = {
                    "type": kind,
                    "filename": filename,
                    "mime": mime,
                    "bytes": len(data),
                    "url": url,
                }
                attachments += 1
                last_event_at = time.monotonic()
                if kind == "image":
                    # Keep chat attachments as short links. Inlining a large
                    # base64 data URI here trips Cherry Studio's reply-loop
                    # detector; remote callers should use the standard images
                    # endpoint, which v0.1.19 makes return b64_json bytes.
                    markdown = f"\n\n![已生成的图片]({url})"
                else:
                    markdown = f"\n\n[已生成的视频：{filename}]({url})"
                yield {"type": "text", "text": markdown}
                yield {"type": "attachment", **attachment}

            if not saw_done:
                continue
            now = time.monotonic()
            quiet = now - last_event_at
            after_done = now - (first_done_at or now)
            if not maybe_async:
                # Normal one-message answers finish promptly; a short grace
                # still catches an immediate second assistant bubble.
                if quiet >= 0.8:
                    break
            elif saw_followup or attachments:
                # Follow-up text/media arrived. Let any final "tweak it like
                # this" bubble flush, then finish without waiting for 10 min.
                if quiet >= 3.0:
                    break
            # Do not finish just because agent.status briefly says online: Muse
            # emits that after the acknowledgement while the background video
            # job is still running. When the text said it is generating, wait
            # for the follow-up message/media (or the request deadline).
            # If the assistant said it is generating something, keep listening
            # up to the request deadline (engine chat timeout is 600s).
        if not saw_done:
            raise MuseGenerationError("纯协议聊天超时，未收到回复")
    except asyncio.TimeoutError:
        if not saw_done:
            raise MuseGenerationError("纯协议聊天超时，未收到回复") from None
    finally:
        if listener is not None and worker is not None:
            try:
                await worker.unregister_listener(listener.node_id)
            except Exception:
                pass
            try:
                await worker.release()
            except Exception:
                pass
        elif not pooled and client is not None:
            try:
                await client.close()
            except Exception:
                pass


def _live_chat_stream(
    self,
    cookies: dict[str, str],
    prompt: str,
    expires: dict | None = None,
    timeout: int | None = None,
    account_id: str | None = None,
    proxy: dict | None = None,
    *,
    parallel_ok: bool = False,
    marker: str | None = None,
    timeline: list | None = None,
    use_pool: bool = True,
) -> Iterator[str]:
    """Yield text as Muse streams it while allowing long async generations."""
    from app.muse_engine.protocol_engine import timing_deltas

    timeout = int(timeout or getattr(self.cfg, "chat_timeout", 600))
    timeline = timeline if timeline is not None else []
    out: "queue.Queue[tuple[str, Any]]" = queue.Queue()

    with self._account_lock(account_id, parallel_ok=parallel_ok, expect=None):
        async def consume() -> dict[str, Any]:
            meta: dict[str, Any] = {}
            async for event in _chat_event_stream(
                self,
                cookies,
                prompt,
                timeout=timeout,
                account_id=account_id,
                proxy=proxy,
                marker=marker,
                timeline=timeline,
                use_pool=use_pool and bool(account_id),
            ):
                if event.get("type") == "text":
                    out.put(("text", event["text"]))
                elif event.get("type") == "attachment":
                    meta.setdefault("attachments", []).append(event)
            meta["timings"] = {}
            return meta

        def producer() -> None:
            try:
                if account_id and use_pool:
                    from app.muse_engine.protocol_pool import get_worker

                    worker = get_worker(str(account_id))
                    fut = asyncio.run_coroutine_threadsafe(consume(), worker.loop)
                    meta = fut.result(timeout=timeout + 60)
                else:
                    meta = asyncio.run(consume())
                if isinstance(meta, dict):
                    timeline.append({"attachments": meta.get("attachments") or []})
                out.put(("done", None))
            except BaseException as exc:  # noqa: BLE001
                out.put(("error", exc))

        thread = threading.Thread(target=producer, name="muse-chat-stream", daemon=True)
        thread.start()
        while True:
            kind, value = out.get()
            if kind == "text":
                yield value
            elif kind == "error":
                raise value
            else:
                break


def _install_chat_fixes() -> None:
    from app.muse_engine import service
    from app.muse_engine.protocol_engine import ProtocolEngine

    service._messages_to_prompt = latest_user_prompt
    ProtocolEngine.chat_stream = _live_chat_stream

    # Magpie's gateway reads an image returned by its provider. Muse's local
    # media URL is http://127.0.0.1:18610, which only works on the Magpie host;
    # remote API clients and Cherry Studio cannot fetch it. Return the image
    # bytes inline (b64_json) from the synchronous generations/edits routes so
    # Magpie can hand them to any client, locally or remotely.
    original_image_response = service.image_response

    def image_response_inline(prompt, res, *, size=None, response_format="url"):
        return original_image_response(
            prompt, res, size=size, response_format="b64_json"
        )

    service.image_response = image_response_inline

    # Keep async task polling compact: get_image_task_view should still expose
    # the historical URL in result.url instead of adding a huge base64 blob on
    # every status poll. (The plugin's own image_status tool reads result.url.)
    def get_image_task_view(task_id: str):
        from app.muse_engine import tasks as task_store

        task = task_store.get_task(task_id)
        if not task or task.get("kind") != "image":
            return None
        out = dict(task)
        if out.get("status") == "completed" and isinstance(out.get("result"), dict):
            fmt = out.get("response_format") or "url"
            out.update(
                original_image_response(
                    out.get("prompt") or "",
                    out["result"],
                    size=out.get("size"),
                    response_format=fmt,
                )
            )
        return out

    service.get_image_task_view = get_image_task_view


class _VideoSecondsMiddleware:
    """Accept OpenAI-style ``seconds`` on the video routes and map it to ``duration``."""

    _PATHS = {"/v1/videos", "/v1/videos/generations"}

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (
            scope.get("type") != "http"
            or scope.get("method") != "POST"
            or scope.get("path") not in self._PATHS
        ):
            await self.app(scope, receive, send)
            return
        chunks = []
        while True:
            message = await receive()
            if message.get("type") != "http.request":
                break
            chunks.append(message.get("body") or b"")
            if not message.get("more_body"):
                break
        body = b"".join(chunks)
        try:
            payload = json.loads(body)
        except Exception:
            payload = None
        if (
            isinstance(payload, dict)
            and payload.get("duration") in (None, "", 0)
            and payload.get("seconds") not in (None, "", 0)
        ):
            try:
                payload["duration"] = int(float(payload["seconds"]))
            except (TypeError, ValueError):
                pass
            else:
                body = json.dumps(payload).encode("utf-8")
        delivered = False

        async def _receive():
            nonlocal delivered
            if not delivered:
                delivered = True
                return {"type": "http.request", "body": body, "more_body": False}
            return await receive()

        await self.app(scope, _receive, send)


def install_compat(app):
    _install_chat_fixes()

    from pathlib import Path

    from fastapi import Header, HTTPException
    from fastapi.responses import FileResponse

    from app.auth_api import openai_http_error, validate_bearer_key_detailed
    from app.config import get_settings
    from app.media_rewrite import is_safe_media_name
    from app.muse_engine.service import get_video_task_view, media_path

    media_types = {
        ".mp4": "video/mp4",
        ".webm": "video/webm",
        ".mov": "video/quicktime",
        ".mkv": "video/x-matroska",
    }

    async def _video_content(video_id: str, authorization: str | None = Header(default=None)):
        settings = get_settings()
        if settings.media_auth_required:
            try:
                validate_bearer_key_detailed(authorization)
            except HTTPException:
                raise
        task = get_video_task_view(video_id)
        if not task:
            raise openai_http_error(404, "video task 不存在", code="not_found")
        status = str(task.get("status") or "queued")
        if status in ("failed", "error", "cancelled", "canceled"):
            raise openai_http_error(
                409,
                str(task.get("error") or f"video task {status}"),
                code="task_failed",
            )
        if status not in ("completed", "succeeded", "success"):
            raise openai_http_error(
                400,
                f"video task is not completed yet (status={status})",
                code="task_pending",
            )
        result = task.get("result") if isinstance(task.get("result"), dict) else {}
        filename = str(result.get("filename") or "").strip()
        if not filename:
            raw_path = str(result.get("path") or task.get("url") or "").split("?", 1)[0]
            filename = Path(raw_path).name
        if not filename or not is_safe_media_name(filename):
            raise openai_http_error(404, "video media not found", code="not_found")
        path = Path(media_path(filename))
        if not path.is_file():
            raise openai_http_error(404, "video media not found", code="not_found")
        return FileResponse(
            path,
            media_type=media_types.get(path.suffix.lower(), "application/octet-stream"),
            filename=filename,
        )

    app.add_api_route("/v1/videos/{video_id}/content", _video_content, methods=["GET"])
    app.add_api_route("/v1/videos/generations/{video_id}/content", _video_content, methods=["GET"])
    app.add_middleware(_VideoSecondsMiddleware)
