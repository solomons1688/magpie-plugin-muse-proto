"""Compatibility routes added by magpie-plugin-muse-proto.

The plugin adds the OpenAI-style video-content endpoints that Magpie and other
clients use after a video task reaches ``completed``.
"""

from __future__ import annotations

from pathlib import Path

from fastapi import Header, HTTPException
from fastapi.responses import FileResponse


def install_compat(app):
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