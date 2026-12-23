import { makeToolDefinitions } from "./definitions.mjs"
import { toJsonSchema, toZod } from "./schema.mjs"
import { loadSdk } from "./sdk.mjs"

export async function buildTools({ gateway, input, sdk: sdkOverride } = {}) {
  const definitions = makeToolDefinitions({ gateway })
  const sdk = sdkOverride !== undefined ? sdkOverride : await loadSdk(input)
  const toolFn = sdk?.tool
  const schema = sdk?.tool?.schema
  const out = {}
  for (const [name, def] of Object.entries(definitions)) {
    if (typeof toolFn === "function" && schema) {
      out[name] = toolFn({
        description: def.description,
        args: toZod(def.argsSpec, schema),
        execute: def.execute,
      })
    } else {
      out[name] = {
        description: def.description,
        args: toJsonSchema(def.argsSpec),
        execute: def.execute,
      }
    }
  }
  return out
}