import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs"
import { spawn } from "node:child_process"
import { platform } from "node:os"
import { join } from "node:path"

const CANDIDATES = {
  win32: [
    "PROGRAMFILES/Google/Chrome/Application/chrome.exe",
    "PROGRAMFILES(X86)/Google/Chrome/Application/chrome.exe",
    "LOCALAPPDATA/Google/Chrome/Application/chrome.exe",
    "PROGRAMFILES/Microsoft/Edge/Application/msedge.exe",
    "PROGRAMFILES(X86)/Microsoft/Edge/Application/msedge.exe",
    "PROGRAMFILES/Chromium/Application/chrome.exe",
    "PROGRAMFILES/BraveSoftware/Brave-Browser/Application/brave.exe",
  ],
  darwin: [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  ],
  linux: ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge", "brave-browser"],
}

function expand(p) {
  return p
    .replace(/PROGRAMFILES\(X86\)/g, process.env["ProgramFiles(x86)"] ?? "")
    .replace(/PROGRAMFILES/g, process.env.ProgramFiles ?? "")
    .replace(/LOCALAPPDATA/g, process.env.LOCALAPPDATA ?? "")
}

export function findBrowser() {
  const os = platform()
  const list = CANDIDATES[os] ?? []
  for (const item of list) {
    if (os === "linux") {
      const found = typeof Bun !== "undefined" ? Bun.which(item) : null
      if (found) return found
      continue
    }
    const p = expand(item)
    if (p && existsSync(p)) return p
  }
  return null
}

export function profileRoot(dataDir) {
  return join(dataDir, "login-profiles")
}

export function newProfileDir(dataDir, now = Date.now()) {
  const root = profileRoot(dataDir)
  mkdirSync(root, { recursive: true })
  const dir = join(root, `p-${now}-${Math.random().toString(36).slice(2, 8)}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function removeProfile(dir) {
  if (!dir) return false
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
    return true
  } catch {
    return false
  }
}

export function cleanupProfiles(dataDir, { maxAgeMs = 12 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const root = profileRoot(dataDir)
  if (!existsSync(root)) return 0
  let removed = 0
  for (const name of readdirSync(root)) {
    const dir = join(root, name)
    try {
      if (now - statSync(dir).mtimeMs < maxAgeMs) continue
      if (removeProfile(dir)) removed++
    } catch {}
  }
  return removed
}

export function freePort() {
  const server = Bun.serve({ port: 0, fetch: () => new Response("") })
  const port = server.port
  server.stop(true)
  return port
}

export function launchBrowser({ browser, cdpPort, url, profile }) {
  const args = [
    `--remote-debugging-port=${cdpPort}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    "--disable-background-networking",
    "--disable-sync",
    "--window-size=1100,860",
    url,
  ]
  const proc = spawn(browser, args, {
    stdio: "ignore",
    windowsHide: false,
    detached: process.platform !== "win32",
  })
  proc.on("error", () => {})
  return proc.pid
}

export function killTree(pid) {
  if (!pid) return
  try {
    if (platform() === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/t", "/f"], { stdio: "ignore", windowsHide: true })
      return
    }
    try {
      process.kill(-pid, "SIGKILL")
    } catch {
      process.kill(pid, "SIGKILL")
    }
  } catch {}
}