import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"

export const PROVIDER_ID = "muse-proto"
export const PROVIDER_NAME = "Muse Proto"
export const DEFAULT_BACKEND_REPO = "qianhu111/muse2api_bat"
// Pinned to the commit that fixes cross-request media, long video wait and HTTP quota.
export const DEFAULT_BACKEND_REF = "9c78cb98b83450258646e7f49bc9c8d721c0443f"
export const DEFAULT_PORT = 18610

export const MODEL_IDS = ["muse-spark", "muse-image", "muse-video", "gpt-4o-mini"]
export const IMAGE_MODEL = "muse-image"
export const VIDEO_MODEL = "muse-video"
export const MAX_REFERENCE_IMAGES = 8
export const MAX_REFERENCE_IMAGE_BYTES = 40 * 1024 * 1024
export const MAX_REFERENCE_TOTAL_BYTES = 100 * 1024 * 1024
export const MAX_REFERENCE_TOTAL_BYTES_MB = 100

export const sleep = (ms, signal) =>
  new Promise((resolvePromise, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"))
    const timer = setTimeout(resolvePromise, ms)
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer)
        reject(signal.reason ?? new Error("aborted"))
      },
      { once: true },
    )
  })

function optionValue(_input, options, key) {
  // Magpie passes the plugin's saved options as the second argument to the
  // plugin function. Its legacy input.magpie.option(provider, key) API is for
  // provider-level boolean options and is not the plugin options map.
  const candidates = [options?.[key], process.env[`MUSE_PROTO_${key.replace(/[A-Z]/g, (c) => `_${c}`).toUpperCase()}`]]
  return candidates.find((v) => v !== undefined && v !== null && String(v).trim() !== "")
}

export function boolOption(input, options, key, fallback) {
  const value = optionValue(input, options, key)
  if (value === undefined) return fallback
  if (typeof value === "boolean") return value
  const s = String(value).trim().toLowerCase()
  if (["1", "true", "yes", "on"].includes(s)) return true
  if (["0", "false", "no", "off"].includes(s)) return false
  return fallback
}

export function resolvePort(input, options) {
  const raw = optionValue(input, options, "port")
  const n = Number(raw ?? DEFAULT_PORT)
  if (Number.isInteger(n) && n >= 1024 && n <= 65535) return n
  return DEFAULT_PORT
}

export function resolveBackendRepo(input, options) {
  const raw = String(optionValue(input, options, "backendRepo") ?? DEFAULT_BACKEND_REPO).trim()
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) return raw
  return DEFAULT_BACKEND_REPO
}

export function resolveBackendRef(input, options) {
  const raw = String(optionValue(input, options, "backendRef") ?? DEFAULT_BACKEND_REF).trim()
  if (/^[A-Za-z0-9._/-]+$/.test(raw)) return raw
  return DEFAULT_BACKEND_REF
}

export function magpieConfigDir(input) {
  const explicit = process.env.MAGPIE_CONFIG_DIR || process.env.MAGPIE_HOME
  if (explicit) return resolve(explicit)
  if (typeof input?.directory === "string" && input.directory.trim()) return resolve(input.directory)
  if (process.env.XDG_CONFIG_HOME) return join(process.env.XDG_CONFIG_HOME, "magpie")
  return join(homedir(), ".config", "magpie")
}

export function resolveDataDir(input, options) {
  const explicit = optionValue(input, options, "dataDir") || process.env.MUSE_PROTO_DATA_DIR
  if (explicit) return resolve(String(explicit))
  return join(magpieConfigDir(input), "muse-proto")
}

function token(prefix, bytes = 24) {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`
}

export function stateFile(dataDir) {
  return join(dataDir, "state.json")
}

export function loadState(dataDir) {
  try {
    const raw = JSON.parse(readFileSync(stateFile(dataDir), "utf8"))
    if (raw && typeof raw === "object") return raw
  } catch {}
  return null
}

export function saveState(dataDir, state) {
  mkdirSync(dataDir, { recursive: true })
  const file = stateFile(dataDir)
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 })
  try {
    chmodSync(tmp, 0o600)
  } catch {}
  renameSync(tmp, file)
  try {
    chmodSync(file, 0o600)
  } catch {}
}

export function ensureState({ input, options, dataDir }) {
  mkdirSync(dataDir, { recursive: true })
  const old = loadState(dataDir) || {}
  const next = {
    version: 1,
    apiKey: typeof old.apiKey === "string" && old.apiKey ? old.apiKey : token("mprox_"),
    adminUser: "admin",
    adminPassword: typeof old.adminPassword === "string" && old.adminPassword ? old.adminPassword : token("", 24),
    sessionSecret: typeof old.sessionSecret === "string" && old.sessionSecret ? old.sessionSecret : token("", 32),
    port: resolvePort(input, options),
    backendRepo: resolveBackendRepo(input, options),
    backendRef: resolveBackendRef(input, options),
    // Keep the spawned backend identity across plugin reloads so an upgraded
    // runtime can safely retire a stale uvicorn process.
    pid: Number.isInteger(old.pid) ? old.pid : null,
    runtimeTag: typeof old.runtimeTag === "string" ? old.runtimeTag : "",
    createdAt: old.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  saveState(dataDir, next)
  return next
}

export function resolveRuntime(input, options) {
  const dataDir = resolveDataDir(input, options)
  const state = ensureState({ input, options, dataDir })
  const baseUrl = `http://127.0.0.1:${state.port}`
  return {
    dataDir,
    state,
    baseUrl,
    apiBaseUrl: `${baseUrl}/v1`,
    autoStart: boolOption(input, options, "autoStart", true),
    keepAlive: boolOption(input, options, "keepAlive", true),
  }
}

export function trimBase(url) {
  return String(url ?? "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "")
}

export function normalizeKey(value) {
  return String(value ?? "")
    .trim()
    .replace(/^Bearer\s+/i, "")
}

export function authHeaders(apiKey) {
  return { authorization: `Bearer ${normalizeKey(apiKey)}`, "content-type": "application/json" }
}

export async function requestJson(url, init, ctx, timeoutMs = 50_000) {
  const timeout = AbortSignal.timeout(Math.max(1_000, Number(timeoutMs) || 50_000))
  const signal = ctx?.abort ? AbortSignal.any([ctx.abort, timeout]) : timeout
  let res
  try {
    res = await fetch(url, { ...init, signal })
  } catch (e) {
    const name = e?.name
    const msg =
      name === "TimeoutError"
        ? `请求超时（${Math.round((Number(timeoutMs) || 50_000) / 1000)}s）`
        : name === "AbortError"
          ? "请求被取消"
          : (e?.message ?? String(e))
    return { ok: false, status: 0, body: null, text: "", error: msg }
  }
  const text = await res.text().catch(() => "")
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { ok: res.ok, status: res.status, body, text }
}

export function pickError(r) {
  if (typeof r?.error === "string" && r.error) return r.error
  const bodyError = r?.body?.error
  const fromBody = typeof bodyError === "string" ? bodyError : (bodyError?.message ?? bodyError?.code)
  if (typeof fromBody === "string" && fromBody) return fromBody
  if (typeof r?.body?.detail === "string") return r.body.detail
  if (typeof r?.body?.detail?.message === "string") return r.body.detail.message
  if (typeof r?.body?.message === "string") return r.body.message
  if (typeof r?.text === "string" && r.text.trim()) return r.text.trim().slice(0, 500)
  return `HTTP ${r?.status ?? 0}`
}

export function formatBytes(n) {
  const MIB = 1024 * 1024
  if (n >= MIB) return `${(n / MIB).toFixed(1)} MiB`
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KiB`
  return `${n} B`
}