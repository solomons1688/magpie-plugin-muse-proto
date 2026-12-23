import { afterAll, describe, expect, test } from "bun:test"

import { buildTools } from "../src/tools.mjs"

let imagePolls = 0
let videoPolls = 0
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/v1/images/tasks" && req.method === "POST") {
      return Response.json({ id: "img_1", task_id: "img_1", status: "queued", progress: 0 }, { status: 202 })
    }
    if (url.pathname === "/v1/images/tasks/img_1") {
      imagePolls++
      if (imagePolls < 2) return Response.json({ id: "img_1", status: "processing", progress: 50 })
      return Response.json({
        id: "img_1",
        status: "completed",
        data: [{ url: `http://127.0.0.1:${server.port}/v1/media/img_1.png`, size: "1024x1024", kind: "image", bytes: 1234 }],
      })
    }
    if (url.pathname === "/v1/videos/generations" && req.method === "POST") {
      return Response.json({ id: "vid_1", task_id: "vid_1", status: "queued", progress: 0 })
    }
    if (url.pathname === "/v1/videos/vid_1") {
      videoPolls++
      if (videoPolls < 2) return Response.json({ id: "vid_1", status: "processing", progress: 40 })
      return Response.json({ id: "vid_1", status: "completed", url: `http://127.0.0.1:${server.port}/v1/media/vid_1.mp4` })
    }
    return new Response("not found", { status: 404 })
  },
})

afterAll(() => server.stop(true))

const gateway = {
  ensure: async () => ({ apiBaseUrl: `http://127.0.0.1:${server.port}/v1`, apiKey: "test-key" }),
}

describe("media tools", () => {
  test("image submit and poll returns a media URL", async () => {
    const tools = await buildTools({ gateway, sdk: null })
    expect(Object.keys(tools).sort()).toEqual(["generate_image", "generate_video", "image_status", "video_status"])
    const sub = JSON.parse(await tools.generate_image.execute({ prompt: "a blue cat", aspect_ratio: "1:1" }, {}))
    expect(sub.ok).toBe(true)
    expect(sub.task_id).toBe("img_1")
    const done = JSON.parse(await tools.image_status.execute({ task_id: "img_1", wait_seconds: 5 }, {}))
    expect(done.ok).toBe(true)
    expect(done.status).toBe("completed")
    expect(done.url).toContain("/v1/media/img_1.png")
  })

  test("video submit and single-query status", async () => {
    const tools = await buildTools({ gateway, sdk: null })
    const sub = JSON.parse(await tools.generate_video.execute({ prompt: "ocean waves", duration: 5 }, {}))
    expect(sub.ok).toBe(true)
    expect(sub.task_id).toBe("vid_1")
    const pending = JSON.parse(await tools.video_status.execute({ task_id: "vid_1" }, {}))
    expect(pending.ok).toBe(true)
    expect(pending.status).toBe("processing")
    const done = JSON.parse(await tools.video_status.execute({ task_id: "vid_1" }, {}))
    expect(done.status).toBe("completed")
    expect(done.url).toContain("/v1/media/vid_1.mp4")
  })

  test("missing prompt is a JSON error", async () => {
    const tools = await buildTools({ gateway, sdk: null })
    const bad = JSON.parse(await tools.generate_image.execute({}, {}))
    expect(bad.ok).toBe(false)
    expect(bad.field).toBe("prompt")
  })
})