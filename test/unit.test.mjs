import { describe, expect, test } from "bun:test"
import { join, resolve } from "node:path"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"

import {
  buildAuthHook,
  fingerprint,
  missingEssentials,
  parseCookieInput,
  pickMuseCookies,
  toCookieMap,
} from "../src/auth.mjs"
import { baseModels, buildConfigHook, buildProviderHook } from "../src/provider.mjs"
import { resolveRuntime } from "../src/config.mjs"
import { MuseProtoPlugin } from "../index.mjs"

describe("cookie parsing", () => {
  test("parses a Cookie header", () => {
    const map = parseCookieInput("Cookie: hatch_sess=abc==; hatch_vml=xyz; theme=dark")
    expect(map.hatch_sess).toBe("abc==")
    expect(map.hatch_vml).toBe("xyz")
    expect(map.theme).toBe("dark")
  })

  test("parses browser-extension JSON arrays", () => {
    const map = parseCookieInput(JSON.stringify([
      { name: "hatch_sess", value: "s1" },
      { name: "hatch_vml", value: "v1" },
      { name: "ignored", value: 123 },
    ]))
    expect(map).toEqual({ hatch_sess: "s1", hatch_vml: "v1" })
  })

  test("filters CDP cookies to muse.ai domains", () => {
    const picked = pickMuseCookies([
      { domain: ".muse.ai", name: "hatch_sess", value: "s1" },
      { domain: ".example.com", name: "hatch_sess", value: "bad" },
      { domain: "muse.ai", name: "", value: "bad" },
    ])
    expect(picked.map((x) => x.name)).toEqual(["hatch_sess"])
  })

  test("detects missing essential cookie and fingerprints stably", () => {
    expect(missingEssentials({})).toEqual(["hatch_sess"])
    const map = toCookieMap({ hatch_sess: "s1", hatch_vml: "v1" })
    expect(fingerprint(map)).toBe(fingerprint(map))
    expect(fingerprint(map)).not.toBe(fingerprint({ hatch_sess: "s2", hatch_vml: "v1" }))
  })
})

describe("provider metadata", () => {
  test("declares chat, image and video models", () => {
    const models = baseModels()
    expect(models["muse-spark"].modalities.output).toEqual(["text"])
    expect(models["muse-image"].modalities.output).toEqual(["image"])
    expect(models["muse-video"].modalities.output).toEqual(["video"])
  })

  test("config hook writes provider and gateway base URL", async () => {
    const fakeGateway = { apiBaseUrl: () => "http://127.0.0.1:18610/v1" }
    const cfg = { provider: {} }
    await buildConfigHook(fakeGateway)(cfg)
    expect(cfg.provider["muse-proto"].api).toBe("http://127.0.0.1:18610/v1")
    expect(Object.keys(cfg.provider["muse-proto"].models)).toEqual(["muse-spark", "muse-image", "muse-video"])
  })

  test("provider.models returns fallback when gateway is down", async () => {
    const fakeGateway = {
      state: { apiKey: "test" },
      ensure: async () => { throw new Error("offline") },
    }
    const hook = buildProviderHook(fakeGateway)
    const models = await hook.models({ models: baseModels() }, { auth: { access: "test" } })
    expect(models["muse-image"].modalities.output).toEqual(["image"])
  })
})

describe("runtime paths", () => {
  test("uses input.directory as the Magpie config root", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-proto-config-"))
    const rt = resolveRuntime({ directory: root }, { port: 18765, backendRepo: "qianhu111/muse2api_bat", backendRef: "abc123" })
    expect(rt.dataDir).toBe(join(resolve(root), "muse-proto"))
    expect(rt.state.port).toBe(18765)
    expect(rt.baseUrl).toBe("http://127.0.0.1:18765")
  })
})

describe("plugin entry", () => {
  test("returns config, auth, provider and four tools without blocking on startup", async () => {
    const root = mkdtempSync(join(tmpdir(), "muse-proto-plugin-"))
    const hooks = await MuseProtoPlugin(
      { directory: root, client: { app: { log: () => {} } }, magpie: { option: () => undefined } },
      { dataDir: join(root, "muse-proto"), port: 18771, autoStart: false, keepAlive: false },
    )
    expect(typeof hooks.config).toBe("function")
    expect(hooks.auth.provider).toBe("muse-proto")
    expect(hooks.auth.methods.map((x) => x.type)).toEqual(["api", "oauth"])
    expect(typeof hooks.auth.methods[0].authorize).toBe("function")
    expect(hooks.auth.authorize).toBeUndefined()
    expect(hooks.auth.same({ key: "k" }, { access: "k" })).toBe(true)
    expect(hooks.auth.same({ key: "hatch_sess=legacy" }, { key: "mprox_live" })).toBe(true)
    expect(typeof hooks.auth.loader).toBe("function")
    expect(hooks.auth.same({ key: "k1" }, { key: "k2" })).toBe(true)
    expect(hooks.provider.id).toBe("muse-proto")
    expect(Object.keys(hooks.tool).sort()).toEqual(["generate_image", "generate_video", "image_status", "video_status"])
  })
})

describe("request loader", () => {
  test("waits for the bundled backend before serving the first chat request", async () => {
    let ensured = 0
    const gateway = {
      state: { apiKey: "backend-key" },
      ensure: async () => { ensured += 1; return { baseUrl: "http://127.0.0.1:18610", apiBaseUrl: "http://127.0.0.1:18610/v1", apiKey: "backend-key" } },
      apiBaseUrl: () => "http://127.0.0.1:18610/v1",
    }
    const auth = buildAuthHook({ gateway, log: () => {}, verifyPool: false })
    const loaded = await auth.loader(async () => ({ key: "stale-old-key" }))
    expect(ensured).toBe(1)
    expect(loaded).toEqual({ baseURL: "http://127.0.0.1:18610/v1", apiKey: "backend-key" })
  })
})


describe("default plugin options", () => {
  test("missing saved options fall back to auto-start and pinned backend", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-proto-defaults-"))
    const rt = resolveRuntime({ directory: root }, undefined)
    expect(rt.autoStart).toBe(true)
    expect(rt.state.port).toBe(18610)
    expect(rt.state.backendRepo).toBe("qianhu111/muse2api_bat")
    expect(rt.state.backendRef).toBe("9c78cb98b83450258646e7f49bc9c8d721c0443f")
  })
})
