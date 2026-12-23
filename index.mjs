import { createGateway } from "./src/gateway.mjs"
import { buildAuthHook, ensureUsablePool } from "./src/auth.mjs"
import { buildConfigHook, buildProviderHook } from "./src/provider.mjs"
import { buildTools } from "./src/tools.mjs"

function makeLog(input) {
  return (level, message) => {
    try {
      input?.client?.app?.log?.({ level, service: "muse-proto", message })
    } catch {}
  }
}

export const MuseProtoPlugin = async (input, options) => {
  const log = makeLog(input)
  const gateway = createGateway({ input, options, log })
  try {
    gateway.start()
    if (gateway.runtime.autoStart) {
      gateway.ensure()
        .then(() => ensureUsablePool(gateway, { log }))
        .catch((e) => log("warn", `Muse pool startup check failed: ${e?.message ?? e}`))
    }
  } catch (e) {
    log("warn", `gateway start failed: ${e?.message ?? e}`)
  }
  return {
    config: buildConfigHook(gateway),
    auth: buildAuthHook({ gateway, log }),
    provider: buildProviderHook(gateway),
    tool: await buildTools({ gateway, input }),
  }
}