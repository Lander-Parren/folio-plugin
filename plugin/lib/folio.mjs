// The Folio CLI and the helpers the Claude Code plugin's hooks use.
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawn } from 'node:child_process'

const configPath = () => path.join(os.homedir(), '.folio-cli.json')

/** A problem to report to the person; main() prints it, hooks turn it into a message. */
export class CliError extends Error {}

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(configPath(), 'utf8'))
  } catch {
    return {}
  }
}

function saveConfig(cfg) {
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2), { mode: 0o600 })
}

/**
 * Saved tokens are keyed by the server's origin (lowercase host, no path or trailing
 * slash), the way the plugin's MCP headersHelper looks them up.
 */
function tokenKey(baseUrl) {
  const raw = String(baseUrl).trim().replace(/\/+$/, '')
  try {
    const { origin } = new URL(raw)
    return origin && origin !== 'null' ? origin : raw
  } catch {
    return raw
  }
}

// Agent tokens (folio_pat_…), one per server
function saveAgentToken(baseUrl, token) {
  const cfg = loadConfig()
  cfg.agentTokens = cfg.agentTokens || {}
  // An older CLI may have saved this server under its URL as typed.
  delete cfg.agentTokens[String(baseUrl)]
  if (token) cfg.agentTokens[tokenKey(baseUrl)] = token
  else delete cfg.agentTokens[tokenKey(baseUrl)]
  // Drop credentials from the team-key era
  delete cfg.teamKeys
  delete cfg.tokens
  saveConfig(cfg)
}

function getSavedAgentToken(baseUrl) {
  const saved = loadConfig().agentTokens || {}
  return saved[tokenKey(baseUrl)] || saved[String(baseUrl)] || null
}

function parseArgs(argv) {
  const positionals = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const key = a.slice(2)
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) {
        flags[key] = true
      } else {
        flags[key] = next
        i++
      }
    } else if (a.startsWith('-') && a.length === 2) {
      const key = a.slice(1)
      const next = argv[i + 1]
      if (!next || next.startsWith('-')) {
        flags[key] = true
      } else {
        flags[key] = next
        i++
      }
    } else {
      positionals.push(a)
    }
  }
  return { positionals, flags }
}

const TEXT_EXT = new Set(['.json', '.css', '.html', '.htm', '.js', '.md', '.txt', '.svg'])
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.woff': 'font/woff', '.ttf': 'font/ttf', '.otf': 'font/otf' }

/** A Claude deck or canvas folder (holding project/) as a Folio bundle. */
function readBundleFolder(root) {
  const projectDir = path.join(root, 'project')
  const assetsDir = path.join(root, 'assets')
  for (const dir of [projectDir, assetsDir]) {
    if (fs.existsSync(dir) && fs.lstatSync(dir).isSymbolicLink()) throw new CliError(`${dir} is a symbolic link; Folio only reads real folders.`)
  }
  if (!fs.existsSync(projectDir)) {
    throw new CliError(`No project/ folder in ${root}. A deck has project/deck.json, a canvas project/canvas.json.`)
  }
  const files = {}
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && TEXT_EXT.has(path.extname(entry.name).toLowerCase())) {
        files[path.relative(root, full).split(path.sep).join('/')] = fs.readFileSync(full, 'utf8')
      }
    }
  }
  walk(projectDir)
  const assets = {}
  if (fs.existsSync(assetsDir)) {
    for (const name of fs.readdirSync(assetsDir)) {
      const ext = path.extname(name).toLowerCase()
      if (!MIME[ext] || !fs.lstatSync(path.join(assetsDir, name)).isFile()) continue
      const id = path.basename(name, ext)
      assets[id] = `data:${MIME[ext]};base64,${fs.readFileSync(path.join(assetsDir, name)).toString('base64')}`
    }
  }
  return { files, assets }
}

// ---------- Talking to a server ----------

let FLAG_TOKEN = null
const DEFAULT_URL = 'https://folio-production-9caabc59.up.railway.app'

// The server named by --url / FOLIO_URL (or the default). Set in main() or configure().
let CONFIGURED_BASE = null
let REQUEST_TIMEOUT_MS = 30_000

/** Settings for callers that import this file instead of running it (the Claude Code hooks). */
export function configure({ url, token, timeoutMs } = {}) {
  CONFIGURED_BASE = url ? String(url).replace(/\/+$/, '') : DEFAULT_URL
  FLAG_TOKEN = token || null
  if (timeoutMs) REQUEST_TIMEOUT_MS = timeoutMs
  return CONFIGURED_BASE
}

/**
 * The token for one server. --token and FOLIO_TOKEN only go to the configured
 * server: a link file or a pasted URL can point anywhere, and must never pull
 * your token to another host. Other servers get the token saved for them.
 */
export function tokenFor(base) {
  const given = FLAG_TOKEN || process.env.FOLIO_TOKEN || null
  if (given && base === CONFIGURED_BASE) return given
  return getSavedAgentToken(base) || null
}

/** Fetch with this server's token; returns { status, data } and never exits. */
async function request(base, route, opts = {}) {
  const token = tokenFor(base)
  if (!token) {
    throw new CliError(`Not logged in to ${base}. Run: folio login`)
  }
  const res = await fetch(`${base}${route}`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    ...opts,
    headers: { Authorization: `Bearer ${token}`, ...(opts.body ? { 'Content-Type': 'application/json' } : {}), ...opts.headers },
  })
  const text = await res.text()
  let data
  try {
    data = JSON.parse(text)
  } catch {
    data = { raw: text }
  }
  return { status: res.status, ok: res.ok, data, headers: res.headers }
}

function fail(res) {
  throw new CliError(`Error (${res.status}): ${res.data?.error || res.data?.raw || 'request failed'}`)
}

// ---------- login: sign in through the browser ----------
// A loopback server on 127.0.0.1 waits for Folio to send the browser back with a
// one-time code, which the CLI trades (with its PKCE verifier) for a token.

function openInBrowser(url) {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? // start runs through cmd, where & would split the command.
          ['cmd', ['/c', 'start', '', url.replace(/&/g, '^&')]]
        : ['xdg-open', [url]]
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true })
    // No browser opener: the URL is printed, so there is nothing more to do.
    child.on('error', () => {})
    child.unref()
  } catch {}
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

/** Answer the browser tab, and resolve once the page is sent (or the tab went away). */
function answerTab(res, status, title, text) {
  return new Promise((resolve) => {
    res.once('close', resolve)
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' })
    res.end(
      `<!doctype html><meta charset="utf-8"><title>${escapeHtml(title)}</title>` +
        `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
        `<h1 style="font-size:1.25rem">${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body>`,
      resolve,
    )
  })
}

/**
 * Revoke a token this machine no longer uses. Folio only revokes `folio login`
 * tokens this way; a token made under Connect an agent stays valid and the answer
 * is { revoked: false }. Returns true, false, or null when Folio couldn't be asked.
 */
async function revokeOnServer(base, token, timeoutMs = REQUEST_TIMEOUT_MS) {
  try {
    const res = await fetch(`${base}/api/cli/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (res.status === 204) return true
    const data = await res.json().catch(() => null)
    return res.ok && data?.revoked === false ? false : null
  } catch {
    return null
  }
}

/** Sign in to Folio in the browser and save the token for base. */
export async function loginWithBrowser(base, { openUrl = openInBrowser, timeoutMs = 300_000, deviceName = os.hostname() } = {}) {
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const state = crypto.randomBytes(24).toString('base64url')

  let onCallback
  let taken = false
  const callback = new Promise((resolve) => (onCallback = resolve))
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.pathname !== '/callback') {
      res.writeHead(404, { 'Content-Type': 'text/plain', Connection: 'close' })
      res.end('Not found')
      return
    }
    if (taken) {
      void answerTab(res, 409, 'Folio login already finished', 'This login has already finished. Return to your terminal.')
      return
    }
    // Any page can send the browser here. Only the callback that carries our state
    // counts; anything else gets an error page while the real one is awaited.
    if (url.searchParams.get('state') !== state) {
      void answerTab(
        res,
        400,
        'Folio login did not finish',
        'This page did not come from the login your terminal is waiting for. Return to your terminal.',
      )
      return
    }
    taken = true
    onCallback({ url, res })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const redirectUri = `http://127.0.0.1:${server.address().port}/callback`

  let timer
  try {
    const params = new URLSearchParams({
      redirect_uri: redirectUri,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      // Kept short: the whole URL has to survive Folio's sign-in redirect.
      device: String(deviceName).slice(0, 40),
    })
    const authorizeUrl = `${base}/cli/authorize?${params}`
    console.error(`Opening your browser to sign in to ${base}. If it doesn't open, visit:\n${authorizeUrl}`)
    openUrl(authorizeUrl)

    const timedOut = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new CliError(`Login timed out after ${Math.round(timeoutMs / 1000)}s. Run folio login again.`)),
        timeoutMs,
      )
    })
    const { url, res } = await Promise.race([callback, timedOut])
    try {
      const q = url.searchParams
      if (q.get('error') === 'access_denied') throw new CliError('Login cancelled.')
      if (q.get('error')) throw new CliError(`Login failed: ${q.get('error_description') || q.get('error')}`)
      if (!q.get('code')) throw new CliError('Login failed: the browser came back without a code. Run folio login again.')

      const tokenRes = await fetch(`${base}/api/cli/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code: q.get('code'), code_verifier: verifier, redirect_uri: redirectUri }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      }).catch((err) => {
        throw new CliError(`Login failed: could not reach ${base} (${err.message}).`)
      })
      const data = await tokenRes.json().catch(() => ({}))
      if (!tokenRes.ok || typeof data.token !== 'string') {
        throw new CliError(`Login failed: ${data.error_description || data.error || `Folio answered ${tokenRes.status}`}`)
      }
      const previous = getSavedAgentToken(base)
      saveAgentToken(base, data.token)
      await answerTab(res, 200, 'Signed in to Folio', `The Folio CLI is signed in as ${data.email}. You can close this tab.`)
      // The token this replaces would otherwise stay in Folio unused. Best effort, and silent.
      if (previous && previous !== data.token) await revokeOnServer(base, previous, 5_000)
      return { email: data.email }
    } catch (err) {
      await answerTab(res, 400, 'Folio login did not finish', `${err.message} Return to your terminal.`)
      throw err
    }
  } finally {
    clearTimeout(timer)
    server.closeAllConnections()
    await new Promise((resolve) => server.close(() => resolve()))
  }
}

/**
 * Forget the token saved for base. Folio revokes it too when it came from folio login;
 * a token made under Connect an agent stays valid there. If Folio can't be reached,
 * forgetting it here still signs this machine out.
 */
export async function logout(base) {
  const saved = getSavedAgentToken(base)
  const revoked = saved ? await revokeOnServer(base, saved) : null
  saveAgentToken(base, null)
  console.log(`Logged out of ${base}`)
  if (revoked === false) {
    console.log('The token stays valid in Folio. Revoke it under Connect an agent if you no longer need it.')
  }
}

// ---------- Links: which Folio artifact a local file or folder is ----------
// .folio.json sits next to linked files (one entry per file name) or inside a
// linked deck/canvas folder (entry "."). It records the version the local copy
// was last in step with, and a hash of the local copy at that moment.

export const LINK_FILE = '.folio.json'

export function linkSpot(abs) {
  const isDir = fs.existsSync(abs) && fs.statSync(abs).isDirectory()
  return isDir ? { file: path.join(abs, LINK_FILE), key: '.' } : { file: path.join(path.dirname(abs), LINK_FILE), key: path.basename(abs) }
}

export function readLinkFile(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    return data && typeof data.artifacts === 'object' ? data : { artifacts: {} }
  } catch {
    return { artifacts: {} }
  }
}

// Auto-push is the person's choice on this machine, so it lives in ~/.folio-cli.json,
// keyed by the real path plus the artifact. A .folio.json that came with a cloned repo
// can't switch it on.
const autoPushKey = (abs, link) => `${fs.realpathSync(abs)}#${link.server}#${link.slug}`

export function isAutoPush(abs, link = getLink(abs)) {
  try {
    return Boolean(link && loadConfig().autoPush?.[autoPushKey(abs, link)])
  } catch {
    return false
  }
}

function setAutoPush(abs, on) {
  const link = getLink(abs)
  const cfg = loadConfig()
  cfg.autoPush = cfg.autoPush || {}
  if (on) cfg.autoPush[autoPushKey(abs, link)] = true
  else delete cfg.autoPush[autoPushKey(abs, link)]
  saveConfig(cfg)
}

export function getLink(abs) {
  const spot = linkSpot(abs)
  return readLinkFile(spot.file).artifacts[spot.key] || null
}

export function setLink(abs, entry) {
  const spot = linkSpot(abs)
  const data = readLinkFile(spot.file)
  data.artifacts[spot.key] = { ...data.artifacts[spot.key], ...entry, syncedAt: new Date().toISOString() }
  fs.writeFileSync(spot.file, `${JSON.stringify(data, null, 2)}\n`)
}

/** What `push` would send for this file or folder, and its hash. */
/** Linked files and folders must be the real thing: a symlink could read or overwrite anything. */
function refuseSymlink(abs) {
  if (fs.existsSync(abs) && fs.lstatSync(abs).isSymbolicLink()) {
    throw new CliError(`${abs} is a symbolic link; Folio only syncs regular files and folders.`)
  }
}

export function localSnapshot(abs) {
  refuseSymlink(abs)
  const isDir = fs.statSync(abs).isDirectory()
  const content = isDir ? JSON.stringify(readBundleFolder(abs)) : fs.readFileSync(abs, 'utf8')
  const filename = isDir ? `${path.basename(abs)}.json` : path.basename(abs)
  return { isDir, content, filename, hash: crypto.createHash('sha256').update(content, 'utf8').digest('hex') }
}

function slugFrom(ref) {
  const m = /\/a\/([^/?#]+)/.exec(ref)
  return m ? decodeURIComponent(m[1]) : ref
}

function baseFrom(ref, fallback) {
  try {
    const u = new URL(ref)
    return /\/a\//.test(u.pathname) ? u.origin : fallback
  } catch {
    return fallback
  }
}

// ---------- push ----------

export async function pushTarget(abs, { flags, defaultBase, explicitBase, quiet = false }) {
  const link = getLink(abs)
  const base = explicitBase || link?.server || defaultBase
  const snap = localSnapshot(abs)
  const format = flags.format ? String(flags.format) : undefined
  const summary = flags.m || flags.message
  const slug = flags.id ? slugFrom(String(flags.id)) : link?.slug

  if (slug) {
    // Based on the version we last synced, so we never overwrite newer work by accident.
    const expectedVersion = flags.force ? undefined : link?.slug === slug ? link.version : undefined
    const res = await request(base, `/api/artifacts/${encodeURIComponent(slug)}/versions`, {
      method: 'POST',
      body: JSON.stringify({
        content: snap.content,
        format,
        summary: summary || `Pushed ${snap.filename}`,
        title: flags.title,
        expectedVersion,
      }),
    })
    if (res.status === 409) {
      const l = res.data.latest
      console.error(
        `Folio has v${res.data.latestVersion}${l ? ` by ${l.authorName} (“${l.summary}”)` : ''}, newer than your v${expectedVersion}.`,
      )
      console.error(`Save your changes elsewhere and run: folio pull ${path.relative(process.cwd(), abs) || '.'} --force`)
      console.error('Or replace their version with yours: folio push … --force')
      return { conflict: true }
    }
    if (!res.ok) fail(res)
    const version = res.data.version.versionNumber
    setLink(abs, { server: base, slug: res.data.artifact.slug, url: res.data.url, version, hash: snap.hash })
    if (!quiet) {
      console.log(res.data.unchanged ? `No changes; Folio already has this as v${version}: ${res.data.url}` : `Published v${version}: ${res.data.url}`)
    }
    return { version }
  }

  const res = await request(base, '/api/artifacts', {
    method: 'POST',
    body: JSON.stringify({
      content: snap.content,
      filename: snap.filename,
      format,
      title: flags.title,
      space: flags.space,
      project: flags.project,
      externalRef: flags.ref,
      sourceId: flags.source,
      summary: summary || `Published ${snap.filename}`,
    }),
  })
  if (!res.ok) fail(res)
  const { artifact, version } = res.data
  setLink(abs, {
    server: base,
    slug: artifact.slug,
    url: res.data.url,
    version: version.versionNumber,
    hash: snap.hash,
    space: res.data.team?.name,
    project: artifact.project || undefined,
  })
  if (!quiet) {
    const where = [res.data.team?.name, artifact.project].filter(Boolean).join(' / ')
    const verb = res.data.created ? 'Published v1' : res.data.unchanged ? `Unchanged (v${version.versionNumber})` : `Published v${version.versionNumber}`
    console.log(`${verb} [${where || 'space'}]: ${res.data.url}`)
    console.log(`Linked in ${path.relative(process.cwd(), linkSpot(abs).file) || LINK_FILE}; next time just run: folio push ${path.relative(process.cwd(), abs) || '.'}`)
  }
  return { version: version.versionNumber }
}

// ---------- pull ----------

export async function latestOf(base, slug) {
  const res = await request(base, `/api/artifacts/${encodeURIComponent(slug)}/latest`)
  if (!res.ok) fail(res)
  return res.data
}

/** Write a version into abs (a file, or a folder for decks and canvases) and link it. */
export async function writeVersion(base, slug, abs, versionNumber) {
  const fresh = await latestOf(base, slug)
  const qs = versionNumber ? `?version=${versionNumber}` : ''
  refuseSymlink(abs)
  if (fresh.format === 'slides' || fresh.format === 'design') {
    const res = await request(base, `/api/artifacts/${encodeURIComponent(slug)}/raw${qs}${qs ? '&' : '?'}as=folder`)
    if (!res.ok) fail(res)
    fs.mkdirSync(abs, { recursive: true })
    // Replace project/ and assets/ wholesale so deleted slides don't linger.
    for (const sub of ['project', 'assets']) fs.rmSync(path.join(abs, sub), { recursive: true, force: true })
    for (const [rel, text] of Object.entries(res.data.files)) writeInside(abs, rel, text)
    for (const [rel, url] of Object.entries(res.data.assets)) {
      writeInside(abs, rel, Buffer.from(String(url).replace(/^data:[^,]*,/, ''), 'base64'))
    }
    setLink(abs, { server: base, slug: fresh.slug, url: fresh.url, version: res.data.version, hash: localSnapshot(abs).hash })
    return res.data.version
  }
  const token = tokenFor(base)
  const res = await fetch(`${base}/api/artifacts/${encodeURIComponent(slug)}/raw${qs}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (!res.ok) fail({ status: res.status, data: await res.json().catch(() => ({})) })
  const text = await res.text()
  const version = Number(res.headers.get('x-folio-version'))
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  refuseSymlink(abs)
  fs.writeFileSync(abs, text, 'utf8')
  setLink(abs, { server: base, slug: fresh.slug, url: fresh.url, version, hash: localSnapshot(abs).hash })
  return version
}

function writeInside(root, rel, data) {
  const dest = path.resolve(root, rel)
  if (!dest.startsWith(path.resolve(root) + path.sep)) throw new Error(`Refusing to write outside ${root}: ${rel}`)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  // project/ and assets/ were just cleared, but a symlinked folder on the way would lead out.
  if (!fs.realpathSync(path.dirname(dest)).startsWith(fs.realpathSync(root) + path.sep)) {
    throw new CliError(`Refusing to write outside ${root}: ${rel}`)
  }
  refuseSymlink(dest)
  fs.writeFileSync(dest, data)
}

export function hasLocalChanges(abs, link) {
  return fs.existsSync(abs) && Boolean(link?.hash) && localSnapshot(abs).hash !== link.hash
}

async function pullCommand(ref, { flags, defaultBase, explicitBase }) {
  const out = flags.o || flags.out
  const localPath = path.resolve(ref)
  const link = !out && fs.existsSync(localPath) ? getLink(localPath) : null
  const versionNumber = flags.version ? Number(flags.version) : undefined

  let abs
  let slug
  let base
  if (link) {
    // A linked file or folder: bring it up to date.
    abs = localPath
    slug = link.slug
    base = explicitBase || link.server || defaultBase
  } else {
    slug = slugFrom(ref)
    base = explicitBase || baseFrom(ref, defaultBase)
    if (!out) {
      // No destination: print the source (handy for piping into an agent).
      const res = await fetch(`${base}/api/artifacts/${encodeURIComponent(slug)}/raw${versionNumber ? `?version=${versionNumber}` : ''}`, {
        headers: { Authorization: `Bearer ${tokenFor(base) || ''}` },
      })
      if (!res.ok) fail({ status: res.status, data: await res.json().catch(() => ({})) })
      process.stdout.write(await res.text())
      return
    }
    abs = path.resolve(String(out))
  }

  const current = getLink(abs)
  if (current && hasLocalChanges(abs, current) && !flags.force) {
    throw new CliError(`${path.relative(process.cwd(), abs) || '.'} has changes you haven't pushed. Push them first, or pull with --force to drop them.`)
  }
  const version = await writeVersion(base, slug, abs, versionNumber)
  console.log(`Saved v${version} to ${path.relative(process.cwd(), abs) || '.'}`)
  if (flags.watch) await watch(base, slug, abs)
}

/** Follow the artifact's live stream and rewrite the local copy on every new version. */
async function watch(base, slug, abs) {
  console.log('Watching for new versions (Ctrl-C to stop)…')
  let delay = 1000
  for (;;) {
    try {
      const res = await fetch(`${base}/api/artifacts/${encodeURIComponent(slug)}/events`, {
        headers: { Authorization: `Bearer ${tokenFor(base)}`, Accept: 'text/event-stream' },
      })
      if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`)
      delay = 1000
      // Catch up on anything published while we were not listening.
      await refreshIfBehind(base, slug, abs)
      const decoder = new TextDecoder()
      let buffer = ''
      for await (const chunk of res.body) {
        buffer += decoder.decode(chunk, { stream: true })
        let cut
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          const data = frame.split('\n').find((l) => l.startsWith('data: '))
          if (!data) continue
          const event = JSON.parse(data.slice(6))
          if (event.type === 'version.created') await refreshIfBehind(base, slug, abs)
        }
      }
    } catch (err) {
      console.error(`Lost the connection (${err.message}); retrying in ${delay / 1000}s`)
    }
    await new Promise((r) => setTimeout(r, delay))
    delay = Math.min(delay * 2, 30000)
  }
}

async function refreshIfBehind(base, slug, abs) {
  const link = getLink(abs)
  const fresh = await latestOf(base, slug)
  if (link && fresh.latestVersion === link.version) return
  if (hasLocalChanges(abs, link)) {
    console.log(`v${fresh.latestVersion} is out, but you have local changes; not overwriting. Run folio status.`)
    return
  }
  const version = await writeVersion(base, slug, abs)
  console.log(`${new Date().toLocaleTimeString()}  Saved v${version} (${fresh.latestAuthor}: ${fresh.latestSummary})`)
}

// ---------- status / sync ----------

function linkedTargets(dir) {
  const data = readLinkFile(path.join(dir, LINK_FILE))
  // Entries are "." or a file name in this folder. Anything else (../x, a/b) could
  // make sync write outside the folder, so a link file from elsewhere is not trusted with it.
  return Object.keys(data.artifacts).flatMap((key) => {
    if (key === '.') return [dir]
    if (key !== path.basename(key) || key === '..' || key.includes('\\') || /[\u0000-\u001f\u007f`$"'\\]/.test(key)) {
      console.error(`Skipping "${key}" in ${LINK_FILE}: not a file in this folder`)
      return []
    }
    return [path.join(dir, key)]
  })
}

const SKIP_DIRS = new Set(['node_modules', '.git', '.output', 'dist', 'build', '.next', '.venv', 'vendor'])

/** Every linked file or folder under root (a few levels deep), skipping build and dependency folders. */
export function findLinkedTargets(root, { maxDepth = 4, limit = 100 } = {}) {
  const found = []
  const walk = (dir, depth) => {
    if (found.length >= limit) return
    if (fs.existsSync(path.join(dir, LINK_FILE))) found.push(...linkedTargets(dir))
    if (depth >= maxDepth) return
    let entries = []
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const e of entries) {
      if (e.isDirectory() && !e.isSymbolicLink() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1)
    }
  }
  walk(path.resolve(root), 0)
  return [...new Set(found)].slice(0, limit)
}

/** Where a linked file or folder stands against Folio. Never throws: problems come back as state "error". */
export async function linkState(abs, { defaultBase, explicitBase } = {}) {
  const link = getLink(abs)
  if (!link) return { path: abs, state: 'not linked' }
  const base = explicitBase || link.server || defaultBase || CONFIGURED_BASE
  const out = { path: abs, slug: link.slug, url: link.url, server: base, version: link.version, autoPush: isAutoPush(abs, link) }
  // .folio.json can come from anyone (a cloned repo): only servers you hold a token for are contacted.
  if (!tokenFor(base)) return { ...out, state: 'no token' }
  if (!Number.isInteger(link.version) || typeof link.slug !== 'string' || !link.slug) {
    return { ...out, state: 'error', error: 'the link in .folio.json is malformed' }
  }
  try {
    const fresh = await latestOf(base, link.slug)
    const exists = fs.existsSync(abs)
    const local = exists && hasLocalChanges(abs, link)
    const remote = fresh.latestVersion !== link.version
    const state = !exists ? 'missing locally' : local && remote ? 'conflict' : local ? 'local changes' : remote ? 'behind' : 'up to date'
    const lastCommentAt = fresh.lastCommentAt ? new Date(fresh.lastCommentAt).toISOString() : null
    const seen = link.commentsSeenAt ? Date.parse(link.commentsSeenAt) : NaN
    const openThreads = Number(fresh.openThreads) || 0
    // No commentsSeenAt (first session after the upgrade) counts as unseen.
    const newComments = Boolean(lastCommentAt) && (Number.isNaN(seen) || Date.parse(lastCommentAt) > seen)
    return {
      ...out,
      state,
      latestVersion: fresh.latestVersion,
      latestAuthor: fresh.latestAuthor,
      latestSummary: fresh.latestSummary,
      openThreads,
      lastCommentAt,
      newComments,
    }
  } catch (err) {
    return { ...out, state: 'error', error: err instanceof CliError ? err.message : String(err?.message || err) }
  }
}

/** Looking at an artifact's comments counts as having seen them, for the linked file (if any) in this folder. */
async function markCommentsSeen(slug, base) {
  try {
    const abs = linkedTargets(process.cwd()).find((a) => getLink(a)?.slug === slug)
    if (!abs) return
    const fresh = await latestOf(getLink(abs).server || base, slug)
    if (fresh.lastCommentAt) setLink(abs, { commentsSeenAt: new Date(fresh.lastCommentAt).toISOString() })
  } catch {
    // Only bookkeeping; never fail the command over it.
  }
}

async function statusOrSync(cmd, targets, { flags, defaultBase, explicitBase }) {
  const list = targets.length ? targets : flags.all ? findLinkedTargets(process.cwd()) : linkedTargets(process.cwd())
  if (cmd === 'status' && flags.json) {
    console.log(JSON.stringify(await Promise.all(list.map((abs) => linkState(abs, { defaultBase, explicitBase }))), null, 2))
    return
  }
  if (list.length === 0) {
    console.log(`Nothing linked here. Push or pull a file first; links live in ${LINK_FILE}.`)
    return
  }
  let conflicts = 0
  for (const abs of list) {
    const name = path.relative(process.cwd(), abs) || '.'
    const link = getLink(abs)
    if (!link) {
      console.log(`${name.padEnd(36)} not linked`)
      continue
    }
    const base = explicitBase || link.server || defaultBase
    const fresh = await latestOf(base, link.slug)
    const exists = fs.existsSync(abs)
    const local = exists && hasLocalChanges(abs, link)
    const remote = fresh.latestVersion !== link.version
    const state = !exists ? 'missing locally' : local && remote ? 'conflict' : local ? 'local changes' : remote ? 'behind' : 'up to date'
    const detail = remote ? `v${link.version} → v${fresh.latestVersion} (${fresh.latestAuthor}: ${fresh.latestSummary})` : `v${link.version}`

    if (cmd === 'status') {
      console.log(`${name.padEnd(36)} ${state.padEnd(16)} ${detail}`)
      continue
    }
    if (state === 'conflict') {
      conflicts++
      console.log(`${name.padEnd(36)} conflict: you and Folio both changed it since v${link.version}. Skipped.`)
    } else if (state === 'local changes') {
      const res = await pushTarget(abs, { flags, defaultBase, explicitBase, quiet: true })
      if (res.conflict) conflicts++
      else console.log(`${name.padEnd(36)} pushed v${res.version}`)
    } else if (state === 'behind' || state === 'missing locally') {
      const version = await writeVersion(base, link.slug, abs)
      console.log(`${name.padEnd(36)} pulled v${version}`)
    } else {
      console.log(`${name.padEnd(36)} up to date (v${link.version})`)
    }
  }
  if (conflicts) {
    console.error(`\n${conflicts} conflict(s). Keep a copy of your version, run folio pull <path> --force, merge, then push.`)
    process.exit(1)
  }
}

function usage() {
  console.log(`Folio CLI — push, pull and review artifacts

Sign in once with folio login (it opens your browser), then:

Usage:
  folio login [--url <baseUrl>]                          Sign in in the browser and save a token for this server
  folio login --token <folio_pat_…> [--url <baseUrl>]   Save a token made in Folio under "Connect an agent" instead
  folio logout [--url <baseUrl>]                         Forget the saved token (Folio revokes it if login made it)

  folio push <file|folder> [options]      Publish it, or push the next version of a linked file
                                          file: .html, .md, .csv/.tsv (sheet) or a .json bundle
                                          folder: a Claude deck or canvas with project/deck.json
                                          or project/canvas.json (assets/<blobId>.<ext> optional)
    --format <format>                     html, markdown, slides, design, whiteboard, sheet, dashboard
    --id <slug|url>                       Push a new version to an existing artifact (and link it)
    --source <id>                         Where it comes from (e.g. a claude.ai artifact URL);
                                          publishing the same source again adds a version
    --force                               Push even if Folio has a newer version than yours
    --title <title>                       Override auto-detected title
    --space <name>                        Space to publish into (default: the token's default space)
    --project <name>                      Project (folder) in that space; created if missing
    --ref <key>                           Ticket ref (e.g. SE2-83)
    -m, --message <summary>               Changelog summary

  folio spaces                            Spaces this token can use
  folio projects [--space <name>]         Projects in a space
  folio list [--space <name>] [--query <q>] [--project <name>]
  folio comments <slug> [--open] [--type <type>] [--format md|json]
  folio pull <slug|url> [-o <file|folder>]   Print the source, or save and link it with -o
                                          (decks and canvases unpack into a folder)
  folio pull <linked path> [--force]      Update a linked file or folder to the latest version
    --version N                           A specific version
    --watch                               Keep it updated as new versions come in
  folio status [paths…] [--all] [--json]  Linked files here (--all: and below): up to date, behind,
                                          changed or both
  folio sync [paths…] [--all]             Push local changes and pull new versions; stops on conflicts
  folio autopush <path> [on|off]          With the Claude Code plugin: push this linked file at the
                                          end of every Claude turn that changed it (default off)
  folio reply <threadId> <message> [--resolve]

Linked files: push and pull remember which artifact a file or folder is in
.folio.json next to it, so later pushes need no --id and never overwrite
a newer version by accident.

Every command takes:
  --url <baseUrl>     Server URL (default: $FOLIO_URL or https://folio-production-9caabc59.up.railway.app)
  --token <token>     Agent token (default: $FOLIO_TOKEN or the one saved by login)
`)
}

async function apiFetch(baseUrl, route, opts = {}) {
  const res = await fetch(`${baseUrl}${route}`, opts)
  const text = await res.text()
  let data = null
  try {
    data = JSON.parse(text)
  } catch {
    data = { raw: text }
  }
  if (!res.ok) {
    console.error(`Error (${res.status}):`, data?.error || text)
    process.exit(1)
  }
  return data
}

async function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2))
  const cmd = positionals[0]
  if (!cmd || flags.help || flags.h) {
    usage()
    process.exit(0)
  }

  const explicitUrl = flags.url || process.env.FOLIO_URL ? String(flags.url || process.env.FOLIO_URL).replace(/\/+$/, '') : null
  const baseUrl = explicitUrl || DEFAULT_URL
  FLAG_TOKEN = typeof flags.token === 'string' ? flags.token : null
  CONFIGURED_BASE = baseUrl
  const token =
    (typeof flags.token === 'string' ? flags.token : null) ||
    process.env.FOLIO_TOKEN ||
    getSavedAgentToken(baseUrl) ||
    null

  const authHeaders = (extra = {}) => {
    if (!token) {
      console.error(`Not logged in to ${baseUrl}. Run: folio login`)
      process.exit(1)
    }
    return { Authorization: `Bearer ${token}`, ...extra }
  }

  if (cmd === 'login') {
    const given = positionals[1] || (typeof flags.token === 'string' ? flags.token : null)
    if (!given && flags.token === undefined) {
      const { email } = await loginWithBrowser(baseUrl)
      console.log(`Logged in to ${baseUrl} as ${email}`)
      return
    }
    if (!given || !String(given).startsWith('folio_pat_')) {
      console.error('Usage: folio login --token <folio_pat_…> [--url <baseUrl>]')
      process.exit(1)
    }
    const res = await apiFetch(baseUrl, '/api/me', {
      headers: { Authorization: `Bearer ${given}` },
    })
    saveAgentToken(baseUrl, String(given))
    const names = (res.teams || []).map((t) => t.name).join(', ')
    console.log(`Logged in as ${res.user?.email || 'unknown'} on ${baseUrl}`)
    console.log(`Spaces: ${names || 'none'}`)
    console.log(`Saved the token in ${configPath()}`)
    return
  }

  if (cmd === 'logout') {
    await logout(baseUrl)
    return
  }

  if (cmd === 'push') {
    const filePath = positionals[1]
    if (!filePath) {
      console.error('Missing file path. Example: folio push ./analysis.html')
      process.exit(1)
    }
    const abs = path.resolve(filePath)
    if (!fs.existsSync(abs)) {
      console.error(`No such file or folder: ${filePath}`)
      process.exit(1)
    }
    const res = await pushTarget(abs, { flags, defaultBase: baseUrl, explicitBase: explicitUrl })
    if (res.conflict) process.exit(1)
    return
  }

  if (cmd === 'comments') {
    const slug = positionals[1]
    if (!slug) {
      console.error('Missing artifact slug.')
      process.exit(1)
    }
    const params = new URLSearchParams()
    if (flags.open) params.set('status', 'open')
    if (flags.type) params.set('type', String(flags.type))
    const res = await apiFetch(baseUrl, `/api/artifacts/${encodeURIComponent(slug)}/threads?${params.toString()}`, {
      headers: authHeaders(),
    })

    await markCommentsSeen(slug, baseUrl)

    if (flags.format === 'json') {
      console.log(JSON.stringify(res.threads, null, 2))
      return
    }
    if (res.threads.length === 0) {
      console.log('No matching threads.')
      return
    }
    for (let i = 0; i < res.threads.length; i++) {
      const t = res.threads[i]
      const loc =
        t.anchor.kind === 'text'
          ? `Quote: "${t.anchor.exact}"${t.anchor.sectionTitle ? ` (${t.anchor.sectionTitle})` : ''}`
          : t.anchor.kind === 'pin'
            ? `Pin: ${t.anchor.sectionTitle || t.anchor.selector}`
            : 'General'
      console.log(`\n${i + 1}. [${t.type.toUpperCase()} · ${t.status}] (${t.id})`)
      console.log(`   ${loc}`)
      for (const m of t.messages) {
        console.log(`   - ${m.authorName}${m.authorKind === 'agent' ? ' [AI]' : ''}: ${m.body}`)
      }
    }
    return
  }

  if (cmd === 'pull') {
    const target = positionals[1]
    if (!target) {
      console.error('Usage: folio pull <slug|url|linked path> [-o <file|folder>] [--version N] [--watch]')
      process.exit(1)
    }
    await pullCommand(target, { flags, defaultBase: baseUrl, explicitBase: explicitUrl })
    return
  }

  if (cmd === 'status' || cmd === 'sync') {
    const targets = positionals.slice(1).map((p) => path.resolve(p))
    await statusOrSync(cmd, targets, { flags, defaultBase: baseUrl, explicitBase: explicitUrl })
    return
  }

  if (cmd === 'autopush') {
    const target = positionals[1]
    const mode = positionals[2] || 'on'
    if (!target || !['on', 'off'].includes(mode)) throw new CliError('Usage: folio autopush <linked file|folder> [on|off]')
    const abs = path.resolve(target)
    const link = getLink(abs)
    if (!link) throw new CliError(`${target} is not linked to Folio yet. Run folio push ${target} first.`)
    refuseSymlink(abs)
    setAutoPush(abs, mode === 'on')
    console.log(
      mode === 'on'
        ? `Auto-push on for ${target}: the Claude Code plugin pushes it after each turn that changed it.`
        : `Auto-push off for ${target}.`,
    )
    return
  }

  if (cmd === 'reply') {
    const threadId = positionals[1]
    const body = positionals.slice(2).join(' ')
    if (!threadId || !body) {
      console.error('Usage: folio reply <threadId> <message> [--resolve]')
      process.exit(1)
    }
    const res = await apiFetch(baseUrl, `/api/threads/${encodeURIComponent(threadId)}/messages`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ body, resolve: Boolean(flags.resolve) }),
    })
    console.log(`Replied to ${threadId} (status: ${res.thread.status})`)
    return
  }

  if (cmd === 'list') {
    const qs = new URLSearchParams()
    if (flags.query) qs.set('q', String(flags.query))
    if (flags.project) qs.set('project', String(flags.project))
    if (flags.space) qs.set('space', String(flags.space))
    const res = await apiFetch(baseUrl, `/api/artifacts?${qs.toString()}`, {
      headers: authHeaders(),
    })
    console.log(`Space: ${res.team?.name || ''}`)
    for (const a of res.artifacts) {
      console.log(
        `${a.slug.padEnd(46)} v${a.latestVersionNumber}  [${a.status}]  open:${a.openThreadCount}  ${a.title}`,
      )
    }
    return
  }

  if (cmd === 'spaces') {
    const res = await apiFetch(baseUrl, '/api/me', { headers: authHeaders() })
    for (const t of res.teams || []) {
      const mark = t.id === res.activeTeamId ? '  (default)' : ''
      console.log(`${t.name.padEnd(30)} ${t.kind === 'personal' ? 'personal' : `team, ${t.role}`}${mark}`)
    }
    return
  }

  if (cmd === 'projects') {
    const me = await apiFetch(baseUrl, '/api/me', { headers: authHeaders() })
    const wanted = flags.space ? String(flags.space).toLowerCase() : null
    const space = wanted
      ? (me.teams || []).find((t) => t.id === flags.space || t.slug === wanted || t.name.toLowerCase() === wanted)
      : (me.teams || []).find((t) => t.id === me.activeTeamId) || (me.teams || [])[0]
    if (!space) {
      console.error(`No space "${flags.space}". Run: folio spaces`)
      process.exit(1)
    }
    const res = await apiFetch(baseUrl, `/api/spaces/${encodeURIComponent(space.id)}/projects`, {
      headers: authHeaders(),
    })
    console.log(`Space: ${space.name}`)
    if (res.projects.length === 0) console.log('No projects yet. Push with --project <name> to create one.')
    for (const p of res.projects) console.log(`${p.name.padEnd(40)} ${p.artifactCount} artifact(s)`)
    return
  }

  console.error(`Unknown command: ${cmd}`)
  usage()
  process.exit(1)
}

/** The command line. bin/folio (this repo) and the plugin's bin/folio both call this. */
export function runCli() {
  return main().catch((err) => {
    console.error(err instanceof CliError ? err.message : err)
    process.exit(1)
  })
}
