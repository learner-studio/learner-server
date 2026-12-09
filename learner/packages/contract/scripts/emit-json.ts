import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { RPC } from '../src/rpc.js'
import * as Desktop from '../src/learning/desktop.js'

/** Writes contract.json: JSON Schema for every RPC, and the device-authorization (pairing) wire, for non-TypeScript clients. */
const out = Object.fromEntries(Object.entries(RPC).map(([name, { input, output, client }]) => [name, {
  client, input: z.toJSONSchema(input, { io: 'input', unrepresentable: 'any' }), output: z.toJSONSchema(output, { unrepresentable: 'any' }),
}]))
const schema = (type: z.ZodType) => z.toJSONSchema(type, { unrepresentable: 'any' })
const deviceAuth = {
  paths: Desktop.DEVICE_AUTH, grantType: Desktop.DEVICE_GRANT_TYPE,
  codeRequest: schema(Desktop.DeviceCodeRequest), codeResponse: schema(Desktop.DeviceCodeResponse),
  tokenRequest: schema(Desktop.DeviceTokenRequest), tokenResponse: schema(Desktop.DeviceTokenResponse), tokenError: schema(Desktop.DeviceTokenError),
}
writeFileSync(join(import.meta.dir, '..', 'contract.json'), JSON.stringify({ rpc: out, deviceAuth }, null, 2) + '\n')
console.log(`contract.json: ${Object.keys(out).length} RPCs`)
