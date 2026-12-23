import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { importCookies } from "../src/auth.mjs"

let checkResult = { ok: true, assigned: true, status: "assigned" }
let listItems = []
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === "/api/login" && req.method === "POST") {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json", "set-cookie": "muse_proxy_session=test-session; Path=/; HttpOnly" },
      })
    }
    if (url.pathname === "/api/accounts" && req.method === "GET") return Response.json({ ok: true, items: listItems })
    if (url.pathname === "/api/accounts/import" && req.method === "POST") {
      listItems = [{ id: "acc1", label: "test", enabled: true, ok: true, assigned: true, has_cookie: true }]
      return Response.json({ ok: true, added: 1 })
    }
    if (url.pathname === "/api/accounts/acc1/check" && req.method === "POST") return Response.json(checkResult)
    if (url.pathname === "/api/accounts/acc1/cookies" && req.method === "POST") return Response.json({ ok: true, id: "acc1" })
    return new Response("not found", { status: 404 })
  },
})

afterAll(() => server.stop(true))

const gateway = {
  paths: { dataDir: mkdtempSync(join(tmpdir(), "muse-proto-auth-")) },
  state: { adminUser: "admin", adminPassword: "pw" },
  ensure: async () => ({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "k" }),
}

describe("cookie import verification", () => {
  test("validates and leases the imported account", async () => {
    listItems = []
    checkResult = { ok: true, assigned: true, status: "assigned" }
    const result = await importCookies(gateway, { hatch_sess: "valid" }, "test account")
    expect(result.id).toBe("acc1")
    expect(result.check.assigned).toBe(true)
  })

  test("rejects a Cookie when its workspace is not assigned", async () => {
    listItems = [{ id: "acc1", label: "test", enabled: true, ok: true, assigned: false, has_cookie: true }]
    checkResult = { ok: true, assigned: false, message: "workspace pending" }
    await expect(importCookies(gateway, { hatch_sess: "valid" }, "test account")).rejects.toThrow("工作区未分配")
  })
})