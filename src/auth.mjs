import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { sleep } from "./config.mjs"
import { AUTH_ICON } from "./provider.mjs"
import {
  cleanupProfiles,
  findBrowser,
  freePort,
  killTree,
  launchBrowser,
  newProfileDir,
  removeProfile,
} from "./login/browser.mjs"
import { Cdp, readCookies, waitForCdp } from "./login/cdp.mjs"

export const ESSENTIAL_COOKIES = ["hatch_sess"]
export const LOGIN_URL = "https://muse.ai/"
export const LOGIN_LIMIT_MS = 15 * 60 * 1000
const POLL_MS = 1500
const MUSE_DOMAINS = ["muse.ai", "www.muse.ai"]
const poolQueues = new WeakMap()
let lastBackupError = ""

// The backend's account check endpoint performs synchronous network/provisioning
// work inside FastAPI's event loop. Never start two pool mutations at once from
// this plugin instance; login and request-time recovery must queue, not race.
function serialPool(gateway, task) {
  let queue = poolQueues.get(gateway)
  if (!queue) {
    queue = { tail: Promise.resolve() }
    poolQueues.set(gateway, queue)
  }
  const run = queue.tail.catch(() => {}).then(task)
  queue.tail = run.catch(() => {})
  return run
}

export function isMuseCookie(cookie) {
  const domain = String(cookie?.domain ?? "").replace(/^\./, "").toLowerCase()
  return MUSE_DOMAINS.some((d) => domain === d || domain.endsWith(`.${d}`))
}

export function pickMuseCookies(all) {
  return (Array.isArray(all) ? all : []).filter(
    (c) => isMuseCookie(c) && typeof c?.name === "string" && c.name && typeof c?.value === "string" && c.value,
  )
}

export function missingEssentials(cookies) {
  const names = new Set(Object.keys(cookies ?? {}))
  return ESSENTIAL_COOKIES.filter((name) => !names.has(name))
}

export function toCookieMap(cookies) {
  const map = {}
  if (Array.isArray(cookies)) {
    for (const c of cookies) if (c?.name && typeof c.value === "string") map[String(c.name).trim()] = String(c.value)
  } else {
    for (const [k, v] of Object.entries(cookies ?? {})) if (typeof v === "string") map[String(k).trim()] = v
  }
  return map
}

function unquote(value) {
  const s = String(value ?? "").trim()
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1)
  return s
}

/** Accept Cookie header, JSON object, or browser-extension JSON array. */
export function parseCookieInput(input) {
  const raw = String(input ?? "").trim().replace(/^cookie\s*:\s*/i, "")
  if (!raw) return {}
  if (raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const value = JSON.parse(raw)
      if (Array.isArray(value)) return toCookieMap(value)
      if (value && typeof value === "object") return toCookieMap(value)
    } catch {}
  }
  const out = {}
  for (const part of raw.replace(/\r/g, "").split(";")) {
    const line = part.trim()
    if (!line) continue
    let idx = line.indexOf("=")
    if (idx < 1 && line.includes("\t")) idx = line.indexOf("\t")
    if (idx < 1) continue
    const name = line.slice(0, idx).trim()
    const value = unquote(line.slice(idx + 1).trim())
    if (name) out[name] = value
  }
  return out
}

export function fingerprint(cookies) {
  const map = toCookieMap(cookies)
  const seed = [map.hatch_sess, map.hatch_vml].filter(Boolean).join("|")
  if (!seed) return ""
  return createHash("sha256").update(seed).digest("hex").slice(0, 32)
}

function backupKey(gateway) {
  return createHash("sha256").update(String(gateway.state.sessionSecret || "muse-proto")).digest()
}

function backupPath(dataDir) {
  return join(dataDir, "cookie-backup.bin")
}

function encryptBackupPayload(secret, cookies, label) {
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(String(secret || "muse-proto")).digest(), iv)
  const payload = Buffer.from(JSON.stringify({ cookies: toCookieMap(cookies), label: label || "" }), "utf8")
  const data = Buffer.concat([cipher.update(payload), cipher.final()])
  return {
    v: 1,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
  }
}

function decryptBackupEnvelope(raw, secret) {
  try {
    if (!raw || raw.v !== 1) return null
    const decipher = createDecipheriv("aes-256-gcm", createHash("sha256").update(String(secret || "muse-proto")).digest(), Buffer.from(raw.iv, "base64"))
    decipher.setAuthTag(Buffer.from(raw.tag, "base64"))
    const plain = Buffer.concat([decipher.update(Buffer.from(raw.data, "base64")), decipher.final()])
    const parsed = JSON.parse(plain.toString("utf8"))
    const cookies = toCookieMap(parsed?.cookies)
    return missingEssentials(cookies).length ? null : { cookies, label: String(parsed?.label || "") }
  } catch {
    return null
  }
}

export function encodeCookieBackupToken(cookies, label, secret) {
  try {
    return `mpb1.${Buffer.from(JSON.stringify(encryptBackupPayload(secret, cookies, label)), "utf8").toString("base64url")}`
  } catch (e) {
    lastBackupError = `token: ${e?.stack || e}`
    return ""
  }
}

export function cookieBackupError() {
  return lastBackupError
}

export function decodeCookieBackupToken(token, secrets = []) {
  try {
    const value = String(token || "")
    if (!value.startsWith("mpb1.")) return null
    const raw = JSON.parse(Buffer.from(value.slice(5), "base64url").toString("utf8"))
    for (const secret of secrets) {
      if (!secret) continue
      const decoded = decryptBackupEnvelope(raw, secret)
      if (decoded) return decoded
    }
  } catch {}
  return null
}

export function saveCookieBackup(gateway, cookies, label) {
  try {
    lastBackupError = ""
    const envelope = encryptBackupPayload(gateway.state.sessionSecret || "muse-proto", cookies, label)
    mkdirSync(gateway.paths.dataDir, { recursive: true })
    writeFileSync(backupPath(gateway.paths.dataDir), JSON.stringify(envelope), { encoding: "utf8", mode: 0o600 })
    return true
  } catch (e) {
    lastBackupError = String(e?.stack || e)
    return false
  }
}

export function loadCookieBackup(gateway) {
  try {
    return decryptBackupEnvelope(JSON.parse(readFileSync(backupPath(gateway.paths.dataDir), "utf8")), gateway.state.sessionSecret || "muse-proto")
  } catch {
    return null
  }
}

function ledgerPath(dataDir) {
  return join(dataDir, "account-ledger.json")
}

export function readLedger(dataDir) {
  try {
    const parsed = JSON.parse(readFileSync(ledgerPath(dataDir), "utf8"))
    return parsed && typeof parsed === "object" ? parsed : {}
  } catch {
    return {}
  }
}

export function writeLedger(dataDir, ledger) {
  mkdirSync(dataDir, { recursive: true })
  const file = ledgerPath(dataDir)
  const tmp = `${file}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(ledger, null, 2)}\n`, "utf8")
  renameSync(tmp, file)
  return true
}

function cookiePairsFromResponse(res) {
  const headers = res.headers
  let values = []
  if (typeof headers.getSetCookie === "function") values = headers.getSetCookie()
  if (!values.length) {
    const one = headers.get("set-cookie")
    if (one) values = [one]
  }
  return values.map((v) => String(v).split(";")[0]).filter(Boolean).join("; ")
}

export async function adminSession(gateway) {
  const info = await gateway.ensure()
  let res
  try {
    res = await fetch(`${info.baseUrl}/api/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ user: gateway.state.adminUser, password: gateway.state.adminPassword }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (e) {
    throw new Error(`连不上本地 Muse 后端：${e?.message ?? e}`)
  }
  if (!res.ok) throw new Error(`本地 Muse 管理员登录失败（HTTP ${res.status}）`)
  const cookie = cookiePairsFromResponse(res)
  if (!cookie) throw new Error("本地 Muse 后端没有返回管理会话 Cookie")
  return cookie
}

async function adminFetch(gateway, sessionCookie, path, init = {}, timeoutMs = 30_000) {
  const info = await gateway.ensure()
  const headers = new Headers(init.headers || {})
  headers.set("cookie", sessionCookie)
  if (init.body && !headers.has("content-type")) headers.set("content-type", "application/json")
  const res = await fetch(`${info.baseUrl}${path}`, { ...init, headers, signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text().catch(() => "")
  let body = null
  try { body = text ? JSON.parse(text) : null } catch {}
  return { res, body, text }
}

async function listAccounts(gateway, sessionCookie) {
  const r = await adminFetch(gateway, sessionCookie, "/api/accounts?size=200")
  if (!r.res.ok) {
    throw new Error(`Muse 后端账号列表读取失败（HTTP ${r.res.status}）：${r.text.slice(0, 300)}`)
  }
  if (!Array.isArray(r.body?.items)) {
    throw new Error(`Muse 后端账号列表格式异常：${r.text.slice(0, 300)}`)
  }
  return r.body.items
}

async function checkAccount(gateway, sessionCookie, id) {
  const r = await adminFetch(
    gateway,
    sessionCookie,
    `/api/accounts/${encodeURIComponent(id)}/check`,
    { method: "POST" },
    180_000,
  )
  const body = r.body ?? {}
  if (!r.res.ok) {
    throw new Error(`Muse 账号校验失败（HTTP ${r.res.status}）：${r.text.slice(0, 300)}`)
  }
  if (body.ok === false) {
    throw new Error(`Muse 账号校验失败：${body.error || body.message || "Cookie 无效或当前网络被 Muse 拒绝"}`)
  }
  if (body.assigned === false) {
    throw new Error(`Muse Cookie 有效，但工作区未分配：${body.message || body.note || "账号可能尚未完成激活或 VM 供货失败"}`)
  }
  return body
}

/** Check/lease any existing checked-out or unverified pool accounts at startup. */
export async function ensurePoolReady(gateway, { log } = {}) {
  const session = await adminSession(gateway)
  const items = await listAccounts(gateway, session)
  const results = []
  for (const item of items) {
    if (item?.enabled === false || !item?.has_cookie) continue
    if (item?.ok === true && item?.assigned === true) continue
    const id = String(item?.id || "")
    if (!id) continue
    try {
      const result = await checkAccount(gateway, session, id)
      log?.("info", `Muse account ${id} verified, assigned=${result.assigned}`)
      results.push({ id, ok: true, assigned: result.assigned })
    } catch (e) {
      log?.("warn", `Muse account ${id} check failed: ${e?.message ?? e}`)
      results.push({ id, ok: false, error: e?.message ?? String(e) })
    }
  }
  return results
}

async function assertPoolAccountVisible(gateway, session, id) {
  const items = await listAccounts(gateway, session)
  const item = items.find((x) => String(x?.id) === String(id))
  if (!item) throw new Error("Muse Cookie 已校验，但后端账号列表里找不到刚导入的账号")
  if (item.enabled === false || !item.has_cookie) {
    throw new Error("Muse 账号未被后端标记为已启用或 Cookie 不可读取")
  }
  if (item.assigned !== true) {
    throw new Error("Muse 账号工作区仍未分配，暂时无法用于生成")
  }
  return item
}

async function ensureUsablePoolUnlocked(gateway, { log, ensureInfo, inlineBackup, backupSecrets = [], legacyCookies = null, diag = {} } = {}) {
  let session = await adminSession(gateway)
  let items = await listAccounts(gateway, session)
  const usable = (list) => list.filter((x) => x?.enabled !== false && x?.ok !== false && x?.has_cookie && x?.assigned === true)
  if (usable(items).length) return usable(items)

  const backupExists = existsSync(backupPath(gateway.paths.dataDir))
  const backup = loadCookieBackup(gateway)
  const backups = []
  const sourceStatus = [`file=${!backupExists ? "missing" : backup ? "loaded" : "unreadable"}`]
  if (backup) backups.push({ ...backup, source: "file" })
  if (inlineBackup) {
    const decoded = decodeCookieBackupToken(inlineBackup, backupSecrets)
    sourceStatus.push(`inline=${decoded ? "loaded" : "unreadable"}`)
    if (decoded) backups.push({ ...decoded, source: "inline" })
  } else {
    sourceStatus.push("inline=none")
  }
  if (legacyCookies && !missingEssentials(legacyCookies).length) {
    sourceStatus.push("legacy=loaded")
    backups.push({ cookies: legacyCookies, label: "Muse 旧版登录 Cookie", source: "legacy" })
  }

  const seenFingerprints = new Set()
  const restoreErrors = []
  for (const candidate of backups) {
    const fp = fingerprint(candidate.cookies)
    if (fp && seenFingerprints.has(fp)) continue
    if (fp) seenFingerprints.add(fp)
    try {
      log?.("info", `Muse pool has no usable account; restoring ${candidate.source} Cookie backup`)
      await importCookiesUnlocked(gateway, candidate.cookies, candidate.label || "Muse Cookie backup", { verify: true })
      session = await adminSession(gateway)
      items = await listAccounts(gateway, session)
      if (usable(items).length) return usable(items)
    } catch (e) {
      const message = e?.message ?? String(e)
      restoreErrors.push(`${candidate.source}: ${message}`)
      log?.("warn", `Muse Cookie ${candidate.source} backup restore failed: ${message}`)
    }
  }

  await ensurePoolReady(gateway, { log })
  session = await adminSession(gateway)
  items = await listAccounts(gateway, session)
  if (usable(items).length) return usable(items)
  const withCookie = items.filter((x) => x?.enabled !== false && x?.has_cookie)
  if (!withCookie.length) {
    const state = `port=${gateway.state?.port ?? "?"} accounts=${items.length} pid=${gateway.state?.pid ?? "?"} reused=${ensureInfo?.reused ?? "?"} backup=${sourceStatus.join(",")} dataDir=${gateway.paths?.dataDir ?? "?"}`
    const extra = `host=${diag.hostPid ?? "?"} meta=${diag.metaKeys || "none"} key=${diag.storedTail || "?"}/${diag.stateTail || "?"} files=${diag.files || "?"} last=${diag.lastLogin || "none"}`
    const restore = restoreErrors.length ? `；恢复失败=${restoreErrors.join(" | ")}` : ""
    throw new Error(`Muse 账号池中没有任何可读取的 hatch_sess Cookie（${state}；${extra}${restore}）。请重新粘贴一次最新 Cookie。`)
  }
  const detail = withCookie.map((x) => `${x.id}: status=${x.status} assigned=${x.assigned} ok=${x.ok}`).join("; ")
  throw new Error(`Muse 账号池没有可用账号（${detail}）。请重新粘贴 Cookie 或检查工作区分配。`)
}

export function ensureUsablePool(gateway, options = {}) {
  return serialPool(gateway, () => ensureUsablePoolUnlocked(gateway, options))
}

async function importCookiesUnlocked(gateway, cookies, label, { verify = true } = {}) {
  const map = toCookieMap(cookies)
  const missing = missingEssentials(map)
  if (missing.length) throw new Error(`Muse Cookie 缺少 ${missing.join("、")}`)
  const info = await gateway.ensure()
  const session = await adminSession(gateway)
  const dataDir = gateway.paths.dataDir
  const ledger = readLedger(dataDir)
  const fp = fingerprint(map)
  const known = fp ? ledger[fp] : null

  if (known?.id) {
    const updated = await adminFetch(gateway, session, `/api/accounts/${encodeURIComponent(known.id)}/cookies`, {
      method: "POST",
      body: JSON.stringify({ cookies: map }),
    })
    if (updated.res.ok) {
      ledger[fp] = { ...known, label: label || known.label, at: Date.now() }
      writeLedger(dataDir, ledger)
      if (!saveCookieBackup(gateway, map, label || known.label)) {
        throw new Error(`Muse Cookie 已导入，但备份文件写入失败（${dataDir}）：${lastBackupError || "unknown"}`)
      }
      const check = verify ? await checkAccount(gateway, session, known.id) : null
      if (verify) await assertPoolAccountVisible(gateway, session, known.id)
      return { id: known.id, updated: true, label: label || known.label, check }
    }
    if (updated.res.status !== 404) {
      throw new Error(`刷新账号 Cookie 失败（HTTP ${updated.res.status}）：${updated.text.slice(0, 300)}`)
    }
  }

  const before = await listAccounts(gateway, session)
  const ids = new Set(before.map((x) => String(x.id)))
  const imported = await adminFetch(gateway, session, "/api/accounts/import", {
    method: "POST",
    body: JSON.stringify({ cookies: map, label: label || `Muse 登录 ${new Date().toLocaleString("zh-CN")}` }),
  })
  if (!imported.res.ok) {
    throw new Error(`导入账号失败（HTTP ${imported.res.status}）：${imported.text.slice(0, 300)}`)
  }
  if (Number(imported.body?.added ?? 0) < 1) {
    throw new Error("后端没有导入任何 Muse 账号")
  }
  let after = await listAccounts(gateway, session)
  let created = after.find((x) => !ids.has(String(x.id)))
  if (!created) {
    for (let attempt = 0; attempt < 5 && !created; attempt++) {
      await sleep(200)
      after = await listAccounts(gateway, session)
      created = after.find((x) => !ids.has(String(x.id)))
    }
  }
  const id = created?.id ? String(created.id) : ""
  if (!id) {
    throw new Error(`Cookie 已导入，但 Muse 后端账号列表里找不到新账号（导入返回 added=${imported.body?.added ?? "?"}，当前列表 ${after.length} 个）`)
  }
  if (id && fp) {
    ledger[fp] = { id, label: created?.label || label || "", at: Date.now() }
    writeLedger(dataDir, ledger)
  }
  if (!saveCookieBackup(gateway, map, label || created?.label || "")) {
    throw new Error(`Muse Cookie 已导入，但备份文件写入失败（${dataDir}）：${lastBackupError || "unknown"}`)
  }
  let check = null
  if (verify) {
    if (!id) throw new Error("Cookie 已导入，但后端没有返回新账号 ID，无法完成账号校验")
    check = await checkAccount(gateway, session, id)
    await assertPoolAccountVisible(gateway, session, id)
  }
  return { id, updated: false, label: created?.label || label || "", check }
}

export function importCookies(gateway, cookies, label, options = {}) {
  return serialPool(gateway, () => importCookiesUnlocked(gateway, cookies, label, options))
}

function successCredential(gateway, accountId, cookieBackup = "") {
  return {
    type: "success",
    access: gateway.state.apiKey,
    refresh: gateway.state.apiKey,
    expires: Date.now() + 365 * 86_400_000,
    // The backend itself pools all Muse accounts, so Magpie needs one provider credential only.
    accountId: "Muse Proto",
    uid: "muse-proto",
    metadata: { baseUrl: gateway.baseUrl(), backendAccountId: accountId || "", ...(cookieBackup ? { cookieBackup } : {}) },
  }
}

export function startProgressPage() {
  let state = { title: "正在准备 Muse", detail: "请稍候，插件正在启动本地纯协议后端。" }
  const server = Bun.serve({
    port: 0,
    fetch() {
      const body = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta http-equiv="refresh" content="2"><title>Muse Proto 登录</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1220;color:#e6edf7;font:16px/1.7 system-ui,sans-serif}.card{max-width:620px;padding:32px 36px;border:1px solid #22304d;border-radius:16px;background:#111a2e}h1{font-size:22px;margin:0 0 12px}p{margin:8px 0;color:#aebbd0}code{color:#93c5fd}</style></head><body><div class="card"><h1>${escapeHtml(state.title)}</h1><p>${escapeHtml(state.detail)}</p></div></body></html>`
      return new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}/`,
    set(next) { state = { ...state, ...next } },
    stop() { try { server.stop(true) } catch {} },
  }
}

function escapeHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
}

export function buildBrowserLogin({ gateway, log }) {
  return async function authorize() {
    const browser = findBrowser()
    if (!browser) {
      throw new Error("当前 Magpie 所在机器没有 Chrome/Edge/Chromium/Brave，或你正在远程访问 Magpie。请改用第一项“粘贴 Muse Cookie（远程 Magpie 推荐）”。")
    }
    cleanupProfiles(gateway.paths.dataDir)
    const progress = startProgressPage()
    return {
      url: progress.url,
      instructions: "插件会在 Magpie 所在机器打开独立的 Muse 登录窗口；如该机器没有桌面浏览器，请取消后改用“粘贴 Muse Cookie”登录。",
      method: "auto",
      async callback() {
        let cdp = null
        let pid = 0
        let profile = ""
        try {
          progress.set({ title: "正在准备本地后端", detail: "首次启动会下载运行环境，可能需要几分钟，请保持页面打开。" })
          await gateway.ensure()
          profile = newProfileDir(gateway.paths.dataDir)
          const cdpPort = freePort()
          pid = launchBrowser({ browser, cdpPort, url: LOGIN_URL, profile })
          const wsUrl = await waitForCdp(cdpPort)
          cdp = await Cdp.connect(wsUrl)
          progress.set({ title: "请在弹出的窗口里登录 Muse", detail: "登录成功后窗口会自动关闭，Cookie 会自动写入本地账号池。" })

          const deadline = Date.now() + LOGIN_LIMIT_MS
          let cookies = []
          while (Date.now() < deadline) {
            cookies = pickMuseCookies(await readCookies(cdp))
            const map = toCookieMap(cookies)
            if (!missingEssentials(map).length) break
            progress.set({
              title: "等待登录完成",
              detail: `已抓到 ${cookies.length} 个 muse.ai Cookie，还需要 hatch_sess。请在浏览器窗口中完成邮箱验证。`,
            })
            await sleep(POLL_MS)
          }
          const map = toCookieMap(cookies)
          const missing = missingEssentials(map)
          if (missing.length) {
            return { type: "failed", error: `Muse 登录在 ${Math.round(LOGIN_LIMIT_MS / 60000)} 分钟内没有完成（缺少 ${missing.join("、")}）` }
          }
          progress.set({ title: "正在写入账号池", detail: "已拿到 Muse 登录状态，正在导入本地纯协议后端。" })
          const label = `Muse 网页登录 ${new Date().toLocaleString("zh-CN")}`
          const imported = await importCookies(gateway, map, label, { verify: verifyCookies })
          const cookieBackup = encodeCookieBackupToken(map, label, gateway.state.apiKey)
          progress.set({ title: "登录成功", detail: "Muse 已接入，可以关闭这个页面。" })
          log?.("info", `muse account imported id=${imported.id || "new"} updated=${imported.updated}`)
          return successCredential(gateway, imported.id, cookieBackup)
        } catch (e) {
          progress.set({ title: "登录失败", detail: e?.message ?? String(e) })
          return { type: "failed", error: `Muse 登录失败：${e?.message ?? e}` }
        } finally {
          try { cdp?.close() } catch {}
          killTree(pid)
          if (profile) removeProfile(profile)
          progress.stop()
        }
      },
    }
  }
}

function writeLoginSnapshot(gateway, extra = {}) {
  try {
    const dataDir = gateway.paths?.dataDir || ""
    let files = ""
    try {
      files = readdirSync(dataDir).slice(0, 12).join("|")
    } catch {}
    const snap = {
      at: Date.now(),
      hostPid: process.pid,
      dataDir,
      port: gateway.state?.port ?? null,
      statePid: gateway.state?.pid ?? null,
      keyTail: String(gateway.state?.apiKey || "").slice(-4),
      ...extra,
    }
    writeFileSync(join(dataDir, "last-login.json"), JSON.stringify(snap), { encoding: "utf8", mode: 0o600 })
    return snap
  } catch {
    return null
  }
}

export function buildAuthHook({ gateway, log, verifyCookies = true, verifyPool = true } = {}) {
  return {
    provider: "muse-proto",
    maxConcurrency: 1,
    icon: AUTH_ICON,
    // Every credential points at the same local gateway key and shared account pool.
    // Tell Magpie that repeated Muse account sign-ins belong to this single provider.
    same(a, b) {
      const ka = String(a?.key ?? a?.access ?? "").trim()
      const kb = String(b?.key ?? b?.access ?? "").trim()
      if (!ka || !kb) return undefined
      // Every Muse Proto credential points at the same pooled backend. This
      // also replaces legacy credentials that stored the pasted Cookie as key.
      return true
    },
    methods: [
      {
        type: "api",
        label: "粘贴 Muse Cookie（远程 Magpie 推荐）",
        placeholder: "hatch_sess=...; hatch_vml=...",
        prompts: [
          {
            type: "password",
            key: "cookie",
            message: "Muse Cookie（至少含 hatch_sess；首次对话时自动校验）",
            placeholder: "hatch_sess=...; hatch_vml=...",
          },
        ],
      authorize: async (inputs) => {
      try {
          const map = parseCookieInput(inputs?.cookie ?? inputs?.cookies ?? "")
          const missing = missingEssentials(map)
          if (missing.length) return { type: "failed", error: `提供的 Cookie 缺少 ${missing.join("、")}` }
          // Do not hold the login button open while the backend synchronously
          // verifies/leases the workspace. Save immediately; the request loader
          // performs the verified pool check before the first model request.
          const label = `Muse Cookie 登录 ${new Date().toLocaleString("zh-CN")}`
          const imported = await importCookies(gateway, map, label, { verify: false })
          let backupFileBytes = 0
          try {
            backupFileBytes = statSync(join(gateway.paths.dataDir, "cookie-backup.bin")).size
          } catch {}
          const cookieBackup = encodeCookieBackupToken(map, label, gateway.state.apiKey)
          if (!cookieBackup) {
            return { type: "failed", error: `Cookie 备份令牌生成失败：${lastBackupError || "empty"}` }
          }
          const snap = writeLoginSnapshot(gateway, { backupFileBytes, tokenBytes: Buffer.byteLength(cookieBackup), accountId: imported.id || "" })
          log?.("info", `muse login backup fileBytes=${backupFileBytes} tokenBytes=${Buffer.byteLength(cookieBackup)} snap=${JSON.stringify(snap)}`)
          return {
            type: "success",
            key: gateway.state.apiKey,
            accountId: "Muse Proto",
            uid: "muse-proto",
            metadata: { baseUrl: gateway.baseUrl(), backendAccountId: imported.id || "", ...(cookieBackup ? { cookieBackup } : {}) },
          }
        } catch (e) {
          return { type: "failed", error: e?.message ?? String(e) }
        }
        },
      },
      {
        type: "oauth",
        label: "仅本机桌面：打开本机登录窗口（远程 Magpie 不可用）",
        authorize: buildBrowserLogin({ gateway, log }),
      },
    ],
    async loader(getAuth) {
      const auth = await getAuth()
      const storedKey = String(auth?.key ?? auth?.access ?? "").trim()
      if (!storedKey) return {}
      // The first request after a Magpie/plugin restart must wait for the bundled
      // backend to finish bootstrapping instead of failing with ECONNREFUSED.
      // Use the backend's current key, not a stale key Magpie may have kept from
      // an earlier plugin installation or a reset data directory.
      const info = await gateway.ensure()
      if (verifyPool) {
        const metadata = auth?.metadata && typeof auth.metadata === "object" ? auth.metadata : {}
        const inlineBackup = metadata.cookieBackup || ""
        let legacyCookies = null
        if (!inlineBackup && typeof metadata.cookie === "string" && metadata.cookie.trim()) {
          const parsed = parseCookieInput(metadata.cookie)
          if (!missingEssentials(parsed).length) legacyCookies = parsed
        }
        const backupSecrets = [storedKey, info.apiKey, gateway.state?.apiKey].map((x) => String(x || "").trim()).filter(Boolean)
        let files = ""
        try {
          files = (await import("node:fs")).readdirSync(gateway.paths.dataDir).slice(0, 12).join("|")
        } catch {}
        let lastLogin = "none"
        try {
          const sj = JSON.parse((await import("node:fs")).readFileSync(join(gateway.paths.dataDir, "last-login.json"), "utf8"))
          lastLogin = `${sj.hostPid}:${sj.backupFileBytes ?? "?"}:${sj.tokenBytes ?? "?"}`
        } catch {}
        const diag = {
          hostPid: process.pid,
          metaKeys: Object.keys(metadata).join("|") || "none",
          storedTail: storedKey.slice(-4),
          stateTail: String(gateway.state?.apiKey || "").slice(-4),
          files,
          lastLogin,
        }
        await ensureUsablePool(gateway, { log, ensureInfo: info, inlineBackup, backupSecrets, legacyCookies, diag })
      }
      return { baseURL: info.apiBaseUrl, apiKey: info.apiKey }
    },
  }
}