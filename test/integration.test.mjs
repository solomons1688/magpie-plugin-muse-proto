import { afterAll, describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { createGateway } from "../src/gateway.mjs"
import { saveState } from "../src/config.mjs"
import { buildAuthHook, importCookies } from "../src/auth.mjs"
import { baseModels, buildProviderHook } from "../src/provider.mjs"

const enabled = process.env.MUSE_PROTO_RUN_INTEGRATION === "1"
const maybe = enabled ? test : test.skip

let gateway
let gateway2

afterAll(() => {
  try { gateway2?.shutdownOwned() } catch {}
  try { gateway?.shutdownOwned() } catch {}
})

describe("real backend integration", () => {
  maybe("downloads, patches, starts and imports cookies", async () => {
    const root = mkdtempSync(join(tmpdir(), "muse-proto-integration-"))
    gateway = createGateway({
      input: { directory: root },
      options: {
        dataDir: join(root, "muse-proto"),
        port: 18769,
        backendRepo: "qianhu111/muse2api_bat",
        backendRef: "9c78cb98b83450258646e7f49bc9c8d721c0443f",
        autoStart: true,
        keepAlive: false,
      },
    })
    const info = await gateway.ensure()
    expect(info.apiBaseUrl).toBe("http://127.0.0.1:18769/v1")
    const health = await (await fetch("http://127.0.0.1:18769/healthz")).json()
    expect(health.service).toBe("muse-proxy")
    const models = await (await fetch(`${info.apiBaseUrl}/models`, { headers: { authorization: `Bearer ${info.apiKey}` } })).json()
    const ids = models.data.map((x) => x.id)
    expect(ids).toContain("muse-spark")
    expect(ids).toContain("muse-image")
    expect(ids).toContain("muse-video")

    const imported = await importCookies(gateway, { hatch_sess: "dummy-session-for-test" }, "integration test", { verify: false })
    expect(imported.id).toBeTruthy()
    const again = await importCookies(gateway, { hatch_sess: "dummy-session-for-test" }, "integration test 2", { verify: false })
    expect(again.updated).toBe(true)
    expect(again.id).toBe(imported.id)

    const content = await fetch(`${info.apiBaseUrl}/videos/not-a-task/content`, {
      headers: { authorization: `Bearer ${info.apiKey}` },
    })
    expect(content.status).toBe(404)
    const body = await content.json()
    expect(body.error?.code ?? body.detail?.error?.code).toBe("not_found")

    const authHook = buildAuthHook({ gateway, log: () => {}, verifyCookies: false, verifyPool: false })
    const loginResult = await authHook.methods[0].authorize({ cookie: "hatch_sess=second-test-cookie; hatch_vml=abc" })
    expect(loginResult.type).toBe("success")
    expect(loginResult.key).toBe(info.apiKey)
    const loaded = await authHook.loader(async () => ({ key: loginResult.key, type: "api" }))
    expect(loaded).toEqual({ baseURL: info.apiBaseUrl, apiKey: info.apiKey })
    const providerHook = buildProviderHook(gateway)
    const listed = await providerHook.models({ models: baseModels() }, { auth: { key: loginResult.key } })
    expect(Object.keys(listed).sort()).toEqual(["muse-image", "muse-spark", "muse-video"])

    const loginPage = await fetch("http://127.0.0.1:18769/login.html")
    expect(loginPage.status).toBe(200)

    // Simulate an upgraded plugin meeting an old, already-running backend.
    // It must safely retire the old uvicorn process and spawn a new tagged one.
    const oldPid = gateway.state.pid
    // Simulate state written by an older plugin that did not persist pid/runtimeTag.
    delete gateway.state.pid
    gateway.state.runtimeTag = "old"
    saveState(gateway.paths.dataDir, gateway.state)
    gateway2 = createGateway({
      input: { directory: root },
      options: {
        dataDir: join(root, "muse-proto"),
        port: 18769,
        backendRepo: "qianhu111/muse2api_bat",
        backendRef: "9c78cb98b83450258646e7f49bc9c8d721c0443f",
        autoStart: true,
        keepAlive: false,
      },
      log: () => {},
    })
    const upgraded = await gateway2.ensure()
    expect(upgraded.reused).toBe(false)
    expect(gateway2.state.runtimeTag).toBe("0.1.16-chat-followup")
    expect(gateway2.state.pid).not.toBe(oldPid)
    expect(gateway2.state.runtimeTag).toBe("0.1.16-chat-followup")
    expect(await gateway2.isHealthy()).toBe(true)

    try { rmSync(root, { recursive: true, force: true }) } catch {}
  }, 15 * 60 * 1000)
})
