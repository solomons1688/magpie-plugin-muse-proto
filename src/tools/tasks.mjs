import { authHeaders, pickError, requestJson, sleep } from "../config.mjs"
import { failJson, okJson } from "./result.mjs"

const DONE = ["completed", "succeeded", "success"]
const BAD = ["failed", "error", "cancelled", "canceled"]
const PENDING_HINT = "任务仍在生成，稍后再调用（传同一个 task_id）"

function mapImageCompleted(taskId, body) {
  const data = Array.isArray(body.data) ? body.data[0] : undefined
  return {
    task_id: taskId,
    url: data?.url ?? body.url ?? body.result?.url,
    size: data?.size ?? body.size,
    kind: data?.kind ?? body.kind,
    bytes: data?.bytes ?? body.bytes,
    revised_prompt: data?.revised_prompt,
  }
}

function mapVideoCompleted(taskId, body) {
  const out = { task_id: taskId, url: body.url ?? body.video?.url ?? body.result?.url }
  if (body.size) out.size = body.size
  if (body.duration) out.duration = body.duration
  if (body.video?.url && body.url && body.video.url !== body.url) out.url = body.url
  return out
}

export function taskView(body, taskId, mapCompleted) {
  const status = body?.status ?? "queued"
  if (DONE.includes(status)) {
    const done = mapCompleted(taskId, body)
    if (!done.url) {
      return failJson({
        status,
        task_id: taskId,
        error: "任务已完成但没有返回 URL（检查后端 PUBLIC_BASE 和媒体路由）",
      })
    }
    return okJson({ status: "completed", ...done })
  }
  if (BAD.includes(status)) {
    return failJson({
      status,
      task_id: taskId,
      error: body?.error ?? body?.message ?? "生成失败",
    })
  }
  return okJson({ status, progress: body?.progress, task_id: taskId, hint: PENDING_HINT })
}

function imageTaskUrl(apiBaseUrl, taskId) {
  return `${apiBaseUrl}/images/tasks/${encodeURIComponent(taskId)}`
}

function videoTaskUrl(apiBaseUrl, taskId) {
  return `${apiBaseUrl}/videos/${encodeURIComponent(taskId)}`
}

function failure(result, taskId, what) {
  if (result.status === 0) return failJson({ task_id: taskId, error: `${what}失败：${result.error}` })
  return failJson({
    task_id: taskId,
    http_status: result.status,
    error: `${what}失败（HTTP ${result.status}）：${pickError(result)}`,
  })
}

export async function pollTask({ url, apiKey, taskId, budgetMs, ctx, mapCompleted }) {
  const deadline = Date.now() + budgetMs
  let last = {}
  for (;;) {
    const left = deadline - Date.now()
    if (left <= 0) {
      return okJson({ status: last?.status ?? "queued", progress: last?.progress, task_id: taskId, hint: PENDING_HINT })
    }
    const r = await requestJson(url, { headers: authHeaders(apiKey) }, ctx, Math.min(left, 10_000))
    if (r.status === 0 || !r.ok) return failure(r, taskId, "查询")
    const body = r.body ?? {}
    last = body
    if (DONE.includes(body.status) || BAD.includes(body.status)) return taskView(body, taskId, mapCompleted)
    if (deadline - Date.now() <= 1500) {
      return okJson({ status: body.status ?? "queued", progress: body.progress, task_id: taskId, hint: PENDING_HINT })
    }
    try {
      await sleep(1500, ctx?.abort)
    } catch (e) {
      return failJson({ task_id: taskId, error: `已取消：${e?.message ?? e}` })
    }
  }
}

export async function waitImageTask(apiBaseUrl, apiKey, taskId, budgetMs, ctx) {
  return pollTask({
    url: imageTaskUrl(apiBaseUrl, taskId),
    apiKey,
    taskId,
    budgetMs,
    ctx,
    mapCompleted: mapImageCompleted,
  })
}

export async function queryVideoTask(apiBaseUrl, apiKey, taskId, ctx) {
  const r = await requestJson(videoTaskUrl(apiBaseUrl, taskId), { headers: authHeaders(apiKey) }, ctx, 20_000)
  if (r.status === 0 || !r.ok) return failure(r, taskId, "查询")
  return taskView(r.body ?? {}, taskId, mapVideoCompleted)
}