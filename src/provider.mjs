import {
  PROVIDER_ID,
  PROVIDER_NAME,
  authHeaders,
  formatBytes,
  MAX_REFERENCE_IMAGES,
  MAX_REFERENCE_IMAGE_BYTES,
  MAX_REFERENCE_TOTAL_BYTES,
} from "./config.mjs"

export function baseModels() {
  return {
    "muse-spark": {
      name: "Muse Spark",
      reasoning: false,
      attachment: false,
      tool_call: false,
      modalities: { input: ["text"], output: ["text"] },
      limit: { context: 128000, output: 16000 },
      cost: { input: 0, output: 0 },
    },
    "muse-image": {
      name: "Muse Image",
      reasoning: false,
      attachment: true,
      tool_call: false,
      modalities: { input: ["text", "image"], output: ["image"] },
      limit: { context: 32000, output: 8192 },
      cost: { input: 0, output: 0 },
    },
    "muse-video": {
      name: "Muse Video",
      reasoning: false,
      attachment: true,
      tool_call: false,
      modalities: { input: ["text", "image"], output: ["video"] },
      limit: { context: 32000, output: 8192 },
      cost: { input: 0, output: 0 },
    },
  }
}

export const AUTH_ICON =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA2NCA2NCI+PHJlY3Qgd2lkdGg9IjY0IiBoZWlnaHQ9IjY0IiByeD0iMTQiIGZpbGw9IiMxMTE4MjciLz48Y2lyY2xlIGN4PSIzMiIgY3k9IjMyIiByPSIxNyIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMzhiZGY4IiBzdHJva2Utd2lkdGg9IjQiLz48cGF0aCBkPSJNMjIgMzNsNyA3IDEzLTE0IiBmaWxsPSJub25lIiBzdHJva2U9IiNhN2YzZDAiIHN0cm9rZS13aWR0aD0iNSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBzdHJva2UtbGluZWpvaW49InJvdW5kIi8+PC9zdmc+"

export function buildConfigHook(gateway) {
  return async (cfg) => {
    cfg.provider ??= {}
    const was = cfg.provider[PROVIDER_ID] ?? {}
    cfg.provider[PROVIDER_ID] = {
      ...was,
      name: was.name ?? PROVIDER_NAME,
      npm: was.npm ?? "@ai-sdk/openai-compatible",
      api: was.api ?? gateway.apiBaseUrl(),
      models: { ...baseModels(), ...(was.models ?? {}) },
    }
  }
}

export function buildProviderHook(gateway) {
  return {
    id: PROVIDER_ID,
    async models(provider, { auth } = {}) {
      const fallback = provider?.models ?? baseModels()
      // The local backend has one canonical key stored with its state.
      const key = String(gateway.state.apiKey ?? "").trim()
      if (!key || !(auth?.key || auth?.access)) return fallback
      try {
        const info = await gateway.ensure()
        const res = await fetch(`${info.baseUrl}/v1/models`, {
          headers: authHeaders(key),
          signal: AbortSignal.timeout(8_000),
        })
        if (!res.ok) return fallback
        const body = await res.json()
        const list = Array.isArray(body?.data) ? body.data : []
        const out = {}
        for (const m of list) {
          const base = fallback[m?.id]
          if (base) out[m.id] = { ...base, id: m.id, name: m.name ?? base.name }
        }
        return Object.keys(out).length ? out : fallback
      } catch {
        return fallback
      }
    },
  }
}

export { PROVIDER_ID, PROVIDER_NAME, formatBytes, MAX_REFERENCE_IMAGES, MAX_REFERENCE_IMAGE_BYTES, MAX_REFERENCE_TOTAL_BYTES }