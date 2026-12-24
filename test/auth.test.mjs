import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { buildAuthHook, ensureUsablePool, importCookies } from "../src/auth.mjs"

let checkResult = { ok: true, assigned: true, status: "assigned" }
let listItems = []
let checkDelay = 0
let checkCalls = 0
let activeChecks = 0
let maxActiveChecks = 0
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
      listItems = [{ id: "acc1", label: "test", enabled: true, ok: null, assigned: null, has_cookie: true }]
      return Response.json({ ok: true, added: 1 })
    }
    if (url.pathname === "/api/accounts/acc1/check" && req.method === "POST") {
      checkCalls += 1
      activeChecks += 1
      maxActiveChecks = Math.max(maxActiveChecks, activeChecks)
      try {
        if (checkDelay) await Bun.sleep(checkDelay)
        if (checkResult.ok === true && checkResult.assigned === true) {
          listItems = listItems.map((item) => ({ ...item, ok: true, assigned: true }))
        }
        return Response.json(checkResult)
      } finally {
        activeChecks -= 1
      }
    }
    if (url.pathname === "/api/accounts/acc1/cookies" && req.method === "POST") {
      if (!listItems.some((item) => item.id === "acc1")) return new Response("not found", { status: 404 })
      return Response.json({ ok: true, id: "acc1" })
    }
    return new Response("not found", { status: 404 })
  },
})

afterAll(() => server.stop(true))

const gateway = {
  paths: { dataDir: mkdtempSync(join(tmpdir(), "muse-proto-auth-")) },
  state: { adminUser: "admin", adminPassword: "pw", apiKey: "k" },
  baseUrl: () => `http://127.0.0.1:${server.port}`,
  ensure: async () => ({ baseUrl: `http://127.0.0.1:${server.port}`, apiKey: "k" }),
}

function resetServer() {
  listItems = []
  checkResult = { ok: true, assigned: true, status: "assigned" }
  checkDelay = 0
  checkCalls = 0
  activeChecks = 0
  maxActiveChecks = 0
}

describe("cookie import verification", () => {
  test("validates and leases the imported account", async () => {
    resetServer()
    const result = await importCookies(gateway, { hatch_sess: "valid" }, "test account")
    expect(result.id).toBe("acc1")
    expect(result.check.assigned).toBe(true)
  })

  test("rejects a Cookie when its workspace is not assigned", async () => {
    resetServer()
    listItems = [{ id: "acc1", label: "test", enabled: true, ok: true, assigned: false, has_cookie: true }]
    checkResult = { ok: true, assigned: false, message: "workspace pending" }
    await expect(importCookies(gateway, { hatch_sess: "valid" }, "test account")).rejects.toThrow("工作区未分配")
  })

  test("login saves immediately and pool checks are serialized", async () => {
    resetServer()
    checkDelay = 150
    const auth = buildAuthHook({ gateway, log: () => {}, verifyPool: true })
    const login = await auth.methods[0].authorize({ cookie: "hatch_sess=slow-cookie" })
    expect(login.type).toBe("success")
    expect(checkCalls).toBe(0)

    const [firstPool, secondPool] = await Promise.all([
      ensureUsablePool(gateway, { log: () => {} }),
      ensureUsablePool(gateway, { log: () => {} }),
    ])
    expect(firstPool).toHaveLength(1)
    expect(secondPool).toHaveLength(1)
    expect(checkCalls).toBe(1)
    expect(maxActiveChecks).toBe(1)
  })

  test("can restore from the encrypted credential token after the backend database is lost", async () => {
    resetServer()
    const auth = buildAuthHook({ gateway, log: () => {}, verifyPool: true })
    const login = await auth.methods[0].authorize({ cookie: "hatch_sess=inline-restore-cookie" })
    expect(login.type).toBe("success")
    expect(typeof login.metadata.cookieBackup).toBe("string")
    expect(login.metadata.cookieBackup.startsWith("mpb1.")).toBe(true)

    resetServer()
    rmSync(join(gateway.paths.dataDir, "cookie-backup.bin"), { force: true })
    checkDelay = 50
    const pool = await ensureUsablePool(gateway, {
      log: () => {},
      inlineBackup: login.metadata.cookieBackup,
      backupSecrets: [login.key],
    })
    expect(pool).toHaveLength(1)
    expect(pool[0].assigned).toBe(true)
    expect(checkCalls).toBe(1)
  })
  test("restores a legacy credential whose metadata still holds the paste input", async () => {
    resetServer()
    const pool = await ensureUsablePool(gateway, {
      log: () => {},
      legacyCookies: { hatch_sess: "legacy-cookie" },
    })
    expect(pool).toHaveLength(1)
    expect(pool[0].assigned).toBe(true)
    expect(checkCalls).toBe(1)
  })
})
