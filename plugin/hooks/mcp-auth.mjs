// Claude Code `headersHelper` for the folio MCP server: prints the Authorization header as one
// JSON object, using the token `folio login` saved in ~/.folio-cli.json. Prints `{}` when there
// is no token. Stdout carries only that object; a helper must never log.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_URL = 'https://folio-production-9caabc59.up.railway.app'

function savedToken(origin) {
  try {
    const config = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.folio-cli.json'), 'utf8'))
    const token = config?.agentTokens?.[origin]
    return typeof token === 'string' && token ? token : null
  } catch {
    return null
  }
}

/** The server being connected to; the token for any other origin must never be printed. */
function serverOrigin() {
  const asked = process.env.CLAUDE_CODE_MCP_SERVER_URL
  if (!asked) return DEFAULT_URL
  try {
    return new URL(asked).origin
  } catch {
    return null
  }
}

const origin = serverOrigin()
const token = origin ? savedToken(origin) : null
process.stdout.write(`${JSON.stringify(token ? { Authorization: `Bearer ${token}` } : {})}\n`)
