import { IMAGE_MODEL, VIDEO_MODEL, pickError, requestJson, authHeaders } from "../config.mjs"
import { checkRefs, normalizeRefs } from "./refs.mjs"
import { failJson, okJson } from "./result.mjs"
import { IMAGE_GEN_ARGS, IMAGE_STATUS_ARGS, VIDEO_GEN_ARGS, VIDEO_STATUS_ARGS } from "./schema.mjs"
import { queryVideoTask, waitImageTask } from "./tasks.mjs"

const KINDS = {
  image: {
    path: "/images/tasks",
    argsSpec: IMAGE_GEN_ARGS,
    promptHint: "请描述你想生成的画面",
    statusHint: "调用 image_status 取结果",
    description: "提交一次 Muse 图片生成（文生图/图生图），立即返回 task_id；随后用 image_status 取结果。",
    body(args, prompt) {
      const body = { prompt, model: args?.model || IMAGE_MODEL, async: true }
      if (args?.size) body.size = String(args.size)
      if (args?.aspect_ratio) body.aspect_ratio = String(args.aspect_ratio)
      if (args?.extra) body.extra = String(args.extra)
      return body
    },
  },
  video: {
    path: "/videos/generations",
    argsSpec: VIDEO_GEN_ARGS,
    promptHint: "请描述视频的画面、镜头与动作",
    statusHint: "调用 video_status 取结果（视频通常需要几十秒到几分钟）",
    description: "提交一次 Muse 视频生成（文生视频/图生视频），立即返回 task_id；随后用 video_status 查询。",
    body(args, prompt) {
      const body = { prompt, model: args?.model || VIDEO_MODEL }
      if (args?.duration) body.duration = Number(args.duration)
      if (args?.aspect_ratio) body.aspect_ratio = String(args.aspect_ratio)
      if (args?.size) body.size = String(args.size)
      return body
    },
  },
}

async function credential(gateway) {
  const info = await gateway.ensure()
  return { apiBaseUrl: info.apiBaseUrl, apiKey: info.apiKey }
}

async function submit(kind, args, ctx, gateway) {
  const prompt = String(args?.prompt ?? "").trim()
  if (!prompt) return failJson({ error: `prompt 不能为空：${kind.promptHint}`, field: "prompt" })
  const refErr = checkRefs(args?.reference_images)
  if (refErr) return failJson({ error: refErr, field: "reference_images" })

  let c
  try {
    c = await credential(gateway)
  } catch (e) {
    return failJson({ error: `Muse 本地后端不可用：${e?.message ?? e}` })
  }

  const body = kind.body(args, prompt)
  const norm = await normalizeRefs(args?.reference_images)
  if (norm.error) return failJson({ error: norm.error, field: "reference_images" })
  if (norm.failed.length) {
    const detail = norm.failed.map((f) => `${f.value}（${f.error}）`).join("；")
    return failJson({ error: `参考图读取失败：${detail}`, field: "reference_images" })
  }
  if (norm.refs.length) body.images = norm.refs

  const r = await requestJson(
    `${c.apiBaseUrl}${kind.path}`,
    { method: "POST", headers: authHeaders(c.apiKey), body: JSON.stringify(body) },
    ctx,
  )
  if (r.status === 0) return failJson({ error: `连接本地 Muse 后端失败：${r.error}` })
  if (!r.ok) return failJson({ http_status: r.status, error: `提交失败（HTTP ${r.status}）：${pickError(r)}` })
  const taskId = r.body?.task_id ?? r.body?.id
  if (!taskId) return failJson({ error: `提交失败：后端没有返回 task_id：${r.text.slice(0, 300)}` })
  return okJson({
    task_id: taskId,
    status: r.body?.status ?? "queued",
    progress: r.body?.progress ?? 0,
    hint: kind.statusHint,
  })
}

export function makeToolDefinitions({ gateway } = {}) {
  const secondsOf = (v) => Math.min(Math.max(Number(v ?? 40) || 40, 1), 40)
  return {
    generate_image: {
      description: KINDS.image.description,
      argsSpec: KINDS.image.argsSpec,
      async execute(args, ctx) {
        return submit(KINDS.image, args, ctx, gateway)
      },
    },
    image_status: {
      description: "查询 Muse 图片任务（最多等待 wait_seconds 秒轮询）；完成时返回图片 URL。",
      argsSpec: IMAGE_STATUS_ARGS,
      async execute(args, ctx) {
        const taskId = String(args?.task_id ?? "").trim()
        if (!taskId) return failJson({ error: "缺少 task_id", field: "task_id" })
        let c
        try { c = await credential(gateway) } catch (e) { return failJson({ error: `Muse 本地后端不可用：${e?.message ?? e}` }) }
        return waitImageTask(c.apiBaseUrl, c.apiKey, taskId, secondsOf(args?.wait_seconds) * 1000, ctx)
      },
    },
    generate_video: {
      description: KINDS.video.description,
      argsSpec: KINDS.video.argsSpec,
      async execute(args, ctx) {
        return submit(KINDS.video, args, ctx, gateway)
      },
    },
    video_status: {
      description: "查询 Muse 视频任务（单次查询）；完成时返回视频 URL，未完成时稍后用同一 task_id 再查。",
      argsSpec: VIDEO_STATUS_ARGS,
      async execute(args, ctx) {
        const taskId = String(args?.task_id ?? "").trim()
        if (!taskId) return failJson({ error: "缺少 task_id", field: "task_id" })
        let c
        try { c = await credential(gateway) } catch (e) { return failJson({ error: `Muse 本地后端不可用：${e?.message ?? e}` }) }
        return queryVideoTask(c.apiBaseUrl, c.apiKey, taskId, ctx)
      },
    },
  }
}