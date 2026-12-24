import { spawn, spawnSync } from "node:child_process"
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createConnection } from "node:net"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  authHeaders,
  resolveRuntime,
  saveState,
  sleep,
} from "./config.mjs"

const UV_VERSION = "0.14.0"
const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_VERSION = JSON.parse(readFileSync(resolve(HERE, "..", "package.json"), "utf8")).version
// Tie the backend runtime to the plugin package version so every plugin
// upgrade restarts the Python process and applies the latest compatibility
// layer, even when the pinned backend commit did not change.
const BACKEND_RUNTIME_TAG = `plugin-${PLUGIN_VERSION}`
const COMPAT_SOURCE = resolve(HERE, "..", "python", "plugin_compat.py")

class GatewayError extends Error {
  constructor(message) {
    super(message)
    this.name = "GatewayError"
  }
}

function tail(text, max = 6000) {
  const s = String(text || "")
  return s.length <= max ? s : s.slice(-max)
}

function runCommand(cmd, args, { cwd, env, timeoutMs = 600_000, logFile } = {}) {
  return new Promise((resolveRun) => {
    let child
    try {
      child = spawn(cmd, args, {
        cwd,
        env: env || process.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      })
    } catch (e) {
      resolveRun({ code: 127, output: e?.message ?? String(e) })
      return
    }
    let output = ""
    let settled = false
    const append = (chunk) => {
      const s = chunk.toString()
      output += s
      if (output.length > 80_000) output = output.slice(-80_000)
      if (logFile) {
        try { appendFileSync(logFile, s) } catch {}
      }
    }
    child.stdout?.on("data", append)
    child.stderr?.on("data", append)
    let timer
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        try { child.kill("SIGKILL") } catch {}
        append(`\n[timeout after ${Math.round(timeoutMs / 1000)}s]\n`)
      }, timeoutMs)
      timer.unref?.()
    }
    const finish = (code, error) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error) append(`\n${error?.message ?? error}\n`)
      resolveRun({ code: typeof code === "number" ? code : 1, output })
    }
    child.on("error", (e) => finish(1, e))
    child.on("close", (code) => finish(code))
  })
}

function fileExists(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function findFile(root, names) {
  if (!existsSync(root)) return null
  const wanted = new Set(names.map((n) => n.toLowerCase()))
  const queue = [root]
  while (queue.length) {
    const dir = queue.shift()
    let entries = []
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const p = join(dir, entry.name)
      if (entry.isDirectory()) queue.push(p)
      else if (wanted.has(entry.name.toLowerCase())) return p
    }
  }
  return null
}

function uvAssetName() {
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64"
  if (process.platform === "win32") return `uv-${arch}-pc-windows-msvc.zip`
  if (process.platform === "darwin") return `uv-${arch}-apple-darwin.tar.gz`
  const musl = existsSync("/etc/alpine-release")
  return `uv-${arch}-unknown-linux-${musl ? "musl" : "gnu"}.tar.gz`
}

function parsePythonVersion(text) {
  const m = String(text || "").match(/Python\s+(\d+)\.(\d+)/i)
  if (!m) return null
  return { major: Number(m[1]), minor: Number(m[2]) }
}

function processCommandLine(pid) {
  if (!pid) return ""
  try {
    if (process.platform === "linux") return readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ")
    if (process.platform === "darwin") {
      return spawnSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 5000 }).stdout || ""
    }
    if (process.platform === "win32") {
      const r = spawnSync(
        "powershell.exe",
        ["-NoProfile", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").CommandLine`],
        { encoding: "utf8", timeout: 8000, windowsHide: true },
      )
      return r.stdout || ""
    }
  } catch {}
  return ""
}

function findListeningPid(port) {
  try {
    if (process.platform === "linux") {
      const want = Number(port).toString(16).toUpperCase().padStart(4, "0")
      const inodes = new Set()
      for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
        try {
          const lines = readFileSync(file, "utf8").split("\n").slice(1)
          for (const line of lines) {
            const cols = line.trim().split(/\s+/)
            if (cols.length < 10 || cols[3] !== "0A") continue
            const localPort = String(cols[1] || "").split(":").pop().toUpperCase()
            if (localPort === want && cols[9] && cols[9] !== "0") inodes.add(cols[9])
          }
        } catch {}
      }
      if (inodes.size) {
        for (const name of readdirSync("/proc")) {
          if (!/^\d+$/.test(name)) continue
          try {
            for (const fd of readdirSync(`/proc/${name}/fd`)) {
              let target = ""
              try { target = readlinkSync(`/proc/${name}/fd/${fd}`) } catch { continue }
              const m = target.match(/^socket:\[(\d+)\]$/)
              if (m && inodes.has(m[1])) return Number(name)
            }
          } catch {}
        }
      }
      return null
    }
    if (process.platform === "win32") {
      const r = spawnSync("netstat", ["-ano"], { encoding: "utf8", timeout: 8000, windowsHide: true })
      const re = new RegExp(`^\\s*TCP\\s+\\S+:${Number(port)}\\s+\\S+\\s+LISTENING\\s+(\\d+)\\s*$`, "mi")
      const m = String(r.stdout || "").match(re)
      return m ? Number(m[1]) : null
    }
    const r = spawnSync("lsof", ["-nP", `-iTCP:${Number(port)}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8", timeout: 5000 })
    const first = String(r.stdout || "").split(/\s+/).find((x) => /^\d+$/.test(x))
    return first ? Number(first) : null
  } catch {
    return null
  }
}

function looksLikeBackendProcess(pid) {
  const cmd = processCommandLine(pid).toLowerCase()
  return cmd.includes("uvicorn") && (cmd.includes("app.main:app") || cmd.includes("app:app"))
}

export function createGateway({ input, options, log = () => {} } = {}) {
  const runtime = resolveRuntime(input, options)
  const { dataDir } = runtime
  let state = runtime.state
  const backendDir = join(dataDir, "backend")
  const venvDir = join(dataDir, "venv")
  const cacheDir = join(dataDir, "cache")
  const logsDir = join(dataDir, "logs")
  const toolsDir = join(dataDir, "tools")
  const logFile = join(logsDir, "gateway.log")
  const bootstrapLog = join(logsDir, "bootstrap.log")
  let pending = null
  let timer = null
  let started = false
  let ownedPid = null
  let lastError = ""

  mkdirSync(logsDir, { recursive: true })

  function info(level, message) {
    const line = `${new Date().toISOString()} [${level}] ${message}`
    try { appendFileSync(logFile, `${line}\n`) } catch {}
    try {
      log(level, message)
    } catch {}
  }

  function baseUrl() {
    return `http://127.0.0.1:${state.port}`
  }

  function apiBaseUrl() {
    return `${baseUrl()}/v1`
  }

  function venvPython() {
    return process.platform === "win32"
      ? join(venvDir, "Scripts", "python.exe")
      : join(venvDir, "bin", "python")
  }

  async function downloadFile(url, dest) {
    info("info", `download ${url}`)
    const res = await fetch(url, {
      headers: { "user-agent": "magpie-plugin-muse-proto/0.1.0" },
      signal: AbortSignal.timeout(180_000),
    })
    if (!res.ok) throw new GatewayError(`下载失败 HTTP ${res.status}: ${url}`)
    const bytes = Buffer.from(await res.arrayBuffer())
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, bytes)
    return bytes.length
  }

  async function extractArchive(archive, dest, sourceFormat) {
    mkdirSync(dest, { recursive: true })
    const args = sourceFormat === "zip"
      ? ["-xf", archive, "-C", dest]
      : ["-xzf", archive, "-C", dest]
    const r = await runCommand("tar", args, { timeoutMs: 120_000, logFile: bootstrapLog })
    if (r.code !== 0) {
      throw new GatewayError(`解压失败（缺少 tar 或包损坏）：${tail(r.output, 1000)}`)
    }
  }

  function patchBackend(staging) {
    const compatDest = join(staging, "app", "plugin_compat.py")
    if (!fileExists(COMPAT_SOURCE)) throw new GatewayError(`插件兼容层文件不存在：${COMPAT_SOURCE}`)
    copyFileSync(COMPAT_SOURCE, compatDest)

    const mainPath = join(staging, "app", "main.py")
    if (!fileExists(mainPath)) throw new GatewayError("后端缺少 app/main.py")
    let source = readFileSync(mainPath, "utf8")
    if (!source.includes("muse_proto_install_compat")) {
      const mount = 'app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=False), name="static")'
      const at = source.lastIndexOf(mount)
      if (at < 0) throw new GatewayError("后端 app/main.py 结构与预期不符，无法安装视频下载兼容层")
      const snippet = [
        "# magpie-plugin-muse-proto compatibility: add standard video content routes before static mount",
        "try:",
        "    from app.plugin_compat import install_compat as _muse_proto_install_compat",
        "    _muse_proto_install_compat(app)",
        "except Exception as _muse_proto_compat_error:",
        "    print(f'[muse-proto] compat install failed: {_muse_proto_compat_error}', flush=True)",
        "",
        "",
      ].join("\n")
      source = source.slice(0, at) + snippet + source.slice(at)
      writeFileSync(mainPath, source, "utf8")
    }
  }

  async function installBackend() {
    const markerFile = join(backendDir, ".muse-proto-source.json")
    if (fileExists(join(backendDir, "app", "main.py")) && fileExists(markerFile)) {
      try {
        const marker = JSON.parse(readFileSync(markerFile, "utf8"))
        if (marker.repo === state.backendRepo && marker.ref === state.backendRef) {
          // Upgrades reuse the already extracted backend sources, but the
          // compatibility layer belongs to the plugin and must be refreshed
          // on every plugin upgrade before the backend restarts.
          patchBackend(backendDir)
          return
        }
      } catch {}
    }

    const archiveExt = state.backendRepo.endsWith(".zip") ? "zip" : "tar.gz"
    const archive = join(cacheDir, `backend-${state.backendRef.replace(/[^A-Za-z0-9._-]/g, "_")}.${archiveExt}`)
    if (!fileExists(archive)) {
      const url = `https://codeload.github.com/${state.backendRepo}/tar.gz/${encodeURIComponent(state.backendRef)}`
      await downloadFile(url, archive)
    }

    const staging = join(dataDir, `.backend-staging-${process.pid}-${Date.now()}`)
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
    await extractArchive(archive, staging, "tar.gz")
    // codeload tarballs contain one top-level directory; --strip-components is not used above.
    let sourceRoot = staging
    const top = readdirSync(staging, { withFileTypes: true }).filter((x) => x.isDirectory())
    if (!existsSync(join(staging, "app", "main.py")) && top.length === 1) sourceRoot = join(staging, top[0].name)
    if (!existsSync(join(sourceRoot, "app", "main.py"))) {
      throw new GatewayError("下载的后端源码里没有 app/main.py")
    }
    patchBackend(sourceRoot)

    // Keep the existing database and generated media when upgrading backend code.
    const oldData = join(backendDir, "data")
    if (existsSync(oldData)) {
      const targetData = join(sourceRoot, "data")
      if (!existsSync(targetData)) cpSync(oldData, targetData, { recursive: true })
    }
    const oldDir = `${backendDir}.old-${process.pid}-${Date.now()}`
    if (existsSync(backendDir)) renameSync(backendDir, oldDir)
    try {
      renameSync(sourceRoot, backendDir)
    } catch (e) {
      if (existsSync(oldDir) && !existsSync(backendDir)) renameSync(oldDir, backendDir)
      throw e
    }
    try { rmSync(staging, { recursive: true, force: true }) } catch {}
    try { rmSync(oldDir, { recursive: true, force: true }) } catch {}
    writeFileSync(markerFile, `${JSON.stringify({ repo: state.backendRepo, ref: state.backendRef, installedAt: new Date().toISOString() }, null, 2)}\n`, "utf8")
    info("info", `backend installed: ${state.backendRepo}@${state.backendRef}`)
  }

  function findSystemPython() {
    if (["1", "true", "yes"].includes(String(process.env.MUSE_PROTO_FORCE_UV || "").toLowerCase())) return null
    const explicit = options?.pythonPath || process.env.MUSE_PROTO_PYTHON_PATH || process.env.MUSE_PROTO_PYTHON
    const candidates = []
    if (explicit) candidates.push({ cmd: String(explicit), prefix: [] })
    if (process.platform === "win32") {
      candidates.push({ cmd: "py", prefix: ["-3"] }, { cmd: "python", prefix: [] }, { cmd: "python3", prefix: [] })
    } else {
      candidates.push({ cmd: "python3", prefix: [] }, { cmd: "python", prefix: [] })
    }
    for (const cand of candidates) {
      const r = spawnSync(cand.cmd, [...cand.prefix, "--version"], { encoding: "utf8", timeout: 5000, windowsHide: true })
      if (r.status !== 0 && !r.stdout && !r.stderr) continue
      const v = parsePythonVersion(`${r.stdout || ""}\n${r.stderr || ""}`)
      if (v && (v.major > 3 || (v.major === 3 && v.minor >= 10))) return cand
    }
    return null
  }

  function importCheck(py) {
    const code = "import fastapi, uvicorn, httpx, requests, websockets, google.protobuf, nacl, curl_cffi, PIL, multipart, dotenv, pydantic_settings, itsdangerous, cryptography, socksio, websocket, tzdata"
    const r = spawnSync(py, ["-c", code], { encoding: "utf8", timeout: 30_000, windowsHide: true })
    return r.status === 0
  }

  async function ensureUv() {
    const asset = uvAssetName()
    const toolDir = join(toolsDir, `uv-${UV_VERSION}`)
    const existing = findFile(toolDir, ["uv", "uv.exe"])
    if (existing) {
      try { chmodSync(existing, 0o755) } catch {}
      return existing
    }
    if (existsSync(toolDir)) rmSync(toolDir, { recursive: true, force: true })
    const archive = join(cacheDir, asset)
    if (!fileExists(archive)) {
      await downloadFile(`https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/${asset}`, archive)
    }
    await extractArchive(archive, toolDir, asset.endsWith(".zip") ? "zip" : "tar.gz")
    const found = findFile(toolDir, ["uv", "uv.exe"])
    if (!found) throw new GatewayError(`uv 已下载但找不到可执行文件：${toolDir}`)
    try { chmodSync(found, 0o755) } catch {}
    return found
  }

  async function pipInstall(py, reqFile) {
    const r = await runCommand(py, ["-m", "pip", "install", "--disable-pip-version-check", "-r", reqFile], {
      timeoutMs: 1_200_000,
      logFile: bootstrapLog,
    })
    return r
  }

  async function ensurePythonEnv() {
    const py = venvPython()
    const reqFile = join(backendDir, "requirements.txt")
    if (fileExists(py) && importCheck(py)) return py

    info("info", "preparing Python environment")
    const system = findSystemPython()
    if (system) {
      if (!fileExists(py)) {
        const mk = await runCommand(system.cmd, [...system.prefix, "-m", "venv", venvDir], {
          timeoutMs: 180_000,
          logFile: bootstrapLog,
        })
        if (mk.code !== 0) info("warn", `python -m venv failed: ${tail(mk.output, 800)}`)
      }
      if (fileExists(py) && !importCheck(py)) {
        const pip = await pipInstall(py, reqFile)
        if (pip.code !== 0) info("warn", `pip install failed: ${tail(pip.output, 1200)}`)
      }
      if (fileExists(py) && importCheck(py)) return py
    } else {
      info("warn", "no Python >=3.10 found, downloading portable uv")
    }

    const uv = await ensureUv()
    try { rmSync(venvDir, { recursive: true, force: true }) } catch {}
    let r = await runCommand(uv, ["venv", "--clear", "--python", "3.11", venvDir], {
      timeoutMs: 300_000,
      logFile: bootstrapLog,
    })
    if (r.code !== 0) {
      await runCommand(uv, ["python", "install", "3.11"], { timeoutMs: 600_000, logFile: bootstrapLog })
      r = await runCommand(uv, ["venv", "--clear", "--python", "3.11", venvDir], { timeoutMs: 300_000, logFile: bootstrapLog })
    }
    if (r.code !== 0) {
      r = await runCommand(uv, ["venv", "--clear", venvDir], { timeoutMs: 300_000, logFile: bootstrapLog })
    }
    if (r.code !== 0 || !fileExists(py)) {
      throw new GatewayError(`无法创建 Python 环境：${tail(r.output, 1600)}`)
    }
    const uvPip = await runCommand(uv, ["pip", "install", "--python", py, "-r", reqFile], {
      timeoutMs: 1_200_000,
      logFile: bootstrapLog,
    })
    if (uvPip.code !== 0 || !importCheck(py)) {
      throw new GatewayError(`安装后端依赖失败：${tail(uvPip.output, 1600)}`)
    }
    return py
  }

  function isPortOpen(port) {
    return new Promise((resolveOpen) => {
      const sock = createConnection({ host: "127.0.0.1", port })
      let done = false
      const finish = (v) => {
        if (done) return
        done = true
        try { sock.destroy() } catch {}
        resolveOpen(v)
      }
      sock.setTimeout(800)
      sock.once("connect", () => finish(true))
      sock.once("timeout", () => finish(false))
      sock.once("error", () => finish(false))
    })
  }

  async function isHealthy() {
    try {
      const h = await fetch(`${baseUrl()}/healthz`, { signal: AbortSignal.timeout(1500) })
      if (!h.ok) return false
      const body = await h.json().catch(() => null)
      if (!body || body.service !== "muse-proxy") return false
      const m = await fetch(`${apiBaseUrl()}/models`, {
        headers: authHeaders(state.apiKey),
        signal: AbortSignal.timeout(2000),
      })
      return m.ok
    } catch {
      return false
    }
  }

  async function retireStaleBackend() {
    let pid = Number(state.pid || 0)
    if (!pid || !looksLikeBackendProcess(pid)) pid = Number(findListeningPid(state.port) || 0)
    if (!pid || !looksLikeBackendProcess(pid)) {
      info("warn", `old backend process pid=${pid || "none"} could not be verified; keeping it`)
      return false
    }
    info("info", `retiring old backend pid=${pid} runtime=${state.runtimeTag || "unversioned"}`)
    try {
      if (process.platform === "win32") {
        spawnSync("taskkill", ["/pid", String(pid), "/t", "/f"], { windowsHide: true, timeout: 10000 })
      } else {
        try { process.kill(-pid, "SIGTERM") } catch { process.kill(pid, "SIGTERM") }
      }
    } catch {}
    let end = Date.now() + 8000
    while (Date.now() < end) {
      if (!(await isPortOpen(state.port))) return true
      await sleep(300)
    }
    try { process.kill(pid, "SIGKILL") } catch {}
    end = Date.now() + 5000
    while (Date.now() < end) {
      if (!(await isPortOpen(state.port))) return true
      await sleep(300)
    }
    return false
  }

  function spawnBackend(py) {
    const env = {
      ...process.env,
      // The Magpie plugin host injects its global proxy into child processes.
      // Muse's session/workspace checks must follow the backend's own proxy
      // settings, not silently inherit Magpie's proxy for another vendor.
      NO_PROXY: "*",
      no_proxy: "*",
      ENGINE_BACKEND: "protocol",
      HOST: "127.0.0.1",
      PORT: String(state.port),
      PUBLIC_BASE: baseUrl(),
      DATABASE_URL: "sqlite:///./data/muse-proxy.db",
      ADMIN_USER: state.adminUser,
      ADMIN_PASSWORD: state.adminPassword,
      SESSION_SECRET: state.sessionSecret,
      MUSE_PROXY_KEY: state.apiKey,
      PROXY_API_KEYS: "",
      MEDIA_AUTH_REQUIRED: "false",
      REWRITE_MEDIA_URLS: "true",
      CONSOLE_GENERATE_ENABLED: "true",
      GENERATE_PLAYGROUND: "1",
      CHECKOUT_ENABLED: "false",
      SIGNUP_DAILY_ENABLED: "false",
      PYTHONUNBUFFERED: "1",
      TZ: process.env.TZ || "Asia/Shanghai",
    }
    const fd = openSync(logFile, "a")
    const child = spawn(py, ["-m", "uvicorn", "app.main:app", "--host", "127.0.0.1", "--port", String(state.port)], {
      cwd: backendDir,
      env,
      detached: true,
      stdio: ["ignore", fd, fd],
      windowsHide: true,
    })
    try { closeSync(fd) } catch {}
    child.unref()
    ownedPid = child.pid
    state.pid = child.pid
    state.runtimeTag = BACKEND_RUNTIME_TAG
    state.updatedAt = new Date().toISOString()
    saveState(dataDir, state)
    info("info", `gateway spawned pid=${child.pid} port=${state.port}`)
    return child.pid
  }

  async function waitHealthy(timeoutMs = 60_000) {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if (await isHealthy()) return true
      await sleep(500)
    }
    return false
  }

  async function ensure() {
    if (pending) return pending
    pending = (async () => {
      try {
        if (await isHealthy()) {
          if (state.runtimeTag === BACKEND_RUNTIME_TAG) {
            return { baseUrl: baseUrl(), apiUrl: baseUrl(), apiBaseUrl: apiBaseUrl(), apiKey: state.apiKey, port: state.port, reused: true }
          }
          const retired = await retireStaleBackend()
          if (!retired) {
            info("warn", "old backend could not be retired; reusing it for now")
            return { baseUrl: baseUrl(), apiUrl: baseUrl(), apiBaseUrl: apiBaseUrl(), apiKey: state.apiKey, port: state.port, reused: true }
          }
        }
        if (!runtime.autoStart) throw new GatewayError("本地 Muse 后端未运行，且插件选项关闭了自动启动")
        await installBackend()
        const py = await ensurePythonEnv()
        if (await isHealthy()) {
          if (state.runtimeTag === BACKEND_RUNTIME_TAG) {
            return { baseUrl: baseUrl(), apiUrl: baseUrl(), apiBaseUrl: apiBaseUrl(), apiKey: state.apiKey, port: state.port, reused: true }
          }
          const retired = await retireStaleBackend()
          if (!retired) {
            info("warn", "old backend could not be retired; reusing it for now")
            return { baseUrl: baseUrl(), apiUrl: baseUrl(), apiBaseUrl: apiBaseUrl(), apiKey: state.apiKey, port: state.port, reused: true }
          }
        }
        if (await isPortOpen(state.port)) {
          throw new GatewayError(`端口 ${state.port} 已被其他程序占用；请在插件选项中把 port 改成别的端口`)
        }
        spawnBackend(py)
        if (!(await waitHealthy(60_000))) {
          let logTail = ""
          try { logTail = tail(readFileSync(logFile, "utf8"), 1800) } catch {}
          throw new GatewayError(`Muse 后端启动超时。日志：${logFile}\n${logTail}`)
        }
        lastError = ""
        return { baseUrl: baseUrl(), apiUrl: baseUrl(), apiBaseUrl: apiBaseUrl(), apiKey: state.apiKey, port: state.port, reused: false }
      } catch (e) {
        lastError = e?.message ?? String(e)
        info("error", lastError)
        throw e
      } finally {
        pending = null
      }
    })()
    return pending
  }

  function start() {
    if (started) return
    started = true
    if (runtime.autoStart) {
      ensure().catch(() => {})
    }
    if (runtime.keepAlive) {
      timer = setInterval(async () => {
        if (pending) return
        if (await isHealthy()) return
        try { await ensure() } catch {}
      }, 30_000)
      timer.unref?.()
    }
  }

  function stop() {
    if (timer) clearInterval(timer)
    timer = null
    started = false
  }

  function shutdownOwned() {
    stop()
    if (!ownedPid) return
    try {
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(ownedPid), "/t", "/f"], { windowsHide: true })
      else {
        try { process.kill(-ownedPid, "SIGTERM") } catch { process.kill(ownedPid, "SIGTERM") }
      }
    } catch {}
    ownedPid = null
  }

  return {
    runtime,
    paths: { dataDir, backendDir, venvDir, logsDir, logFile, bootstrapLog },
    get state() { return state },
    baseUrl,
    apiBaseUrl,
    ensure,
    start,
    stop,
    shutdownOwned,
    isHealthy,
    status: () => ({ baseUrl: baseUrl(), port: state.port, healthy: null, pid: ownedPid, lastError }),
    // exposed for tests and for the login module
    _internal: { installBackend, ensurePythonEnv, patchBackend, findSystemPython, importCheck, isPortOpen, spawnBackend, waitHealthy, ensureUv, venvPython, processCommandLine, looksLikeBackendProcess, findListeningPid, retireStaleBackend },
  }
}