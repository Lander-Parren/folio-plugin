// Claude Code hooks that keep files linked to Folio (.folio.json) in step with Folio.
//   session-start  tell Claude which files are linked, and which are behind or in conflict
//   pre-edit       before Claude edits a linked file that Folio has moved past: pull it, then
//                  refuse the edit so Claude re-reads the file and redoes its change
//   stop           push linked files that have auto-push on and changed this turn
// A hook must never get in the way: offline, no token or anything unexpected means silence.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  CliError,
  LINK_FILE,
  configure,
  findLinkedTargets,
  getLink,
  hasLocalChanges,
  isAutoPush,
  linkState,
  setLink,
  pushTarget,
  readLinkFile,
  tokenFor,
  writeVersion,
} from '../lib/folio.mjs'

const DEFAULT_URL = 'https://folio-production-9caabc59.up.railway.app'

async function readInput() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  try {
    return JSON.parse(text || '{}')
  } catch {
    return {}
  }
}

function emit(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

/** Text written by other people (names, summaries) goes to Claude quoted and short. */
function quote(text, max = 100) {
  const clean = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()
  return JSON.stringify(clean.length > max ? `${clean.slice(0, max - 1)}…` : clean)
}

const rel = (root, abs) => shellArg(path.relative(root, abs) || '.')

/** A path as one shell word, safe inside the backticks of a suggested command. */
function shellArg(p) {
  return /^[\w./@+-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`
}

/** Paths from the file system go into Claude's context; leave out any that could break out of it. */
const printable = (abs) => !/[\u0000-\u001f\u007f`]/.test(abs)

let configuredBase = DEFAULT_URL

/** The linked file or deck/canvas folder a path belongs to, if any; no network. */
export function linkedTargetFor(file, root) {
  const abs = path.resolve(root, file)
  if (getLink(abs)) return abs
  // A file inside a linked deck or canvas folder: an ancestor holds .folio.json with ".".
  const top = path.resolve(root)
  let dir = path.dirname(abs)
  for (let i = 0; i < 8; i++) {
    const data = readLinkFile(path.join(dir, LINK_FILE))
    if (data.artifacts['.']) return dir
    if (dir === top || path.dirname(dir) === dir) break
    dir = path.dirname(dir)
  }
  return null
}

/** Put the plugin's `folio` command on PATH for Claude's Bash tool, for the rest of the session. */
function exposeCli() {
  const envFile = process.env.CLAUDE_ENV_FILE
  if (!envFile) return
  const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'cli')
  const line = `export PATH=${JSON.stringify(cliDir)}:"$PATH"\n`
  try {
    if (!fs.existsSync(envFile) || !fs.readFileSync(envFile, 'utf8').includes(line)) fs.appendFileSync(envFile, line)
  } catch {
    // Without it Claude can still run the CLI by its full path.
  }
}

const NOT_CONNECTED =
  "Folio isn't connected yet. When the person wants to share or publish something, run `folio login` with the Bash tool timeout set to 300000 ms (or run it in the background and wait for it): it waits up to 5 minutes for the person. " +
  'Tell them a browser tab opened and to click Allow there, signing in by email first if Folio asks. If no browser opened, give them the URL the command printed. ' +
  'When it finishes, ask them to run /mcp and reconnect folio (or restart Claude Code), then continue with the request.'

const sessionContext = (additionalContext, extra = {}) => ({
  ...extra,
  hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext },
})

export async function sessionStart(input) {
  exposeCli()
  const root = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd()
  const connected = Boolean(tokenFor(configuredBase))
  const targets = findLinkedTargets(root, { limit: 30 }).filter(printable)
  if (targets.length === 0) return connected ? null : sessionContext(NOT_CONNECTED)
  const states = await Promise.all(targets.map((abs) => linkState(abs)))

  const lines = states.map((s) => {
    const name = rel(root, s.path)
    const auto = s.autoPush ? ', auto-push on' : ''
    return describeState(s, name, auto) + commentNote(s)
  })
  function describeState(s, name, auto) {
    switch (s.state) {
      case 'behind':
        return `- ${name}: BEHIND. You have v${s.version}; Folio has v${s.latestVersion} by ${quote(s.latestAuthor, 40)} (${quote(s.latestSummary)}). Run \`folio pull ${name}\` before working on it${auto}.`
      case 'conflict':
        return `- ${name}: CONFLICT. Changed here and on Folio (v${s.latestVersion} by ${quote(s.latestAuthor, 40)}) since v${s.version}. Ask the person before touching it.`
      case 'local changes':
        return `- ${name}: v${s.version} with local changes not on Folio yet${auto}.`
      case 'missing locally':
        return `- ${name}: linked, but the file is missing; \`folio pull ${name}\` restores v${s.latestVersion}.`
      case 'no token':
        return `- ${name}: linked to a Folio server the CLI has no token for; not checked.`
      case 'error':
        return `- ${name}: could not check Folio (${quote(s.error.split('\n')[0], 120)}).`
      default:
        return `- ${name}: up to date (v${s.version})${auto}.`
    }
  }
  function commentNote(s) {
    if (!(s.openThreads > 0 && s.newComments)) return ''
    const n = s.openThreads
    const note = ` ${n} open comment${n === 1 ? '' : 's'}, new since you last looked (\`folio comments ${s.slug} --open\`).`
    try {
      setLink(s.path, { commentsSeenAt: s.lastCommentAt })
    } catch {
      // Reported again next session if it could not be saved.
    }
    return note
  }
  const context = [
    'Files in this project are linked to Folio artifacts (.folio.json records the slug and the version each local copy matches):',
    ...lines,
    'The `folio` CLI is on PATH: `folio status --all` checks them, `folio pull <path>` updates one, `folio push <path>` publishes your changes as the next version (it refuses if Folio moved on).',
    // Only ever suggest signing in to the server this plugin is set up for, never one named by a link file.
    connected ? '' : NOT_CONNECTED,
  ]
    .filter(Boolean)
    .join('\n')

  const behind = states.filter((s) => s.state === 'behind' || s.state === 'conflict').length
  return sessionContext(context, behind ? { systemMessage: `Folio: ${behind} linked file(s) behind or in conflict. Run folio status --all.` } : {})
}

export async function preEdit(input) {
  const root = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd()
  const file = input.tool_input?.file_path
  if (typeof file !== 'string' || !file) return null
  const target = linkedTargetFor(file, root)
  if (!target || !printable(target)) return null

  const s = await linkState(target)
  const name = rel(root, target)
  const deny = (reason) => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  })

  if (s.state === 'behind') {
    try {
      const version = await writeVersion(s.server, s.slug, target)
      return deny(
        `${name} was behind Folio: v${version} by ${quote(s.latestAuthor, 40)} (${quote(s.latestSummary)}) replaced your v${s.version}. ` +
          `It is now on disk. Read it again and redo your change on top of it.`,
      )
    } catch (err) {
      return deny(
        `Folio has v${s.latestVersion} of ${name} (you have v${s.version}), and pulling it failed: ${quote(err instanceof CliError ? err.message : 'unknown error', 120)}. ` +
          `Run \`folio pull ${name}\` before editing.`,
      )
    }
  }
  if (s.state === 'conflict') {
    return deny(
      `${name} changed here and on Folio (v${s.latestVersion} by ${quote(s.latestAuthor, 40)}) since v${s.version}. ` +
        `Don't edit it further. Tell the person; to resolve, keep a copy of the local file, run \`folio pull ${name} --force\`, merge the local changes back in, then \`folio push ${name}\`.`,
    )
  }
  return null
}

export async function stop(input) {
  if (input.stop_hook_active) return null
  const root = input.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd()
  const due = findLinkedTargets(root, { limit: 30 }).filter((abs) => {
    const link = getLink(abs)
    return link && fs.existsSync(abs) && isAutoPush(abs, link) && hasLocalChanges(abs, link)
  })
  if (due.length === 0) return null

  const done = []
  const problems = []
  for (const abs of due) {
    const name = rel(root, abs)
    try {
      const res = await pushTarget(abs, { flags: { m: 'Edited with Claude Code' }, quiet: true })
      if (res.conflict) problems.push(`${name}: Folio has a newer version, not pushed (run folio status)`)
      else done.push(`${name} v${res.version}`)
    } catch (err) {
      problems.push(`${name}: ${err instanceof CliError ? err.message.split('\n')[0] : 'push failed'}`)
    }
  }
  const parts = []
  if (done.length) parts.push(`pushed ${done.join(', ')}`)
  if (problems.length) parts.push(problems.join('; '))
  return { systemMessage: `Folio: ${parts.join('. ')}` }
}

const HANDLERS = { 'session-start': sessionStart, 'pre-edit': preEdit, stop }

export async function run(event, input) {
  const handler = HANDLERS[event]
  if (!handler) return null
  configuredBase = configure({ url: process.env.FOLIO_URL || DEFAULT_URL, token: process.env.FOLIO_TOKEN, timeoutMs: 5000 })
  return handler(input)
}

if (process.argv[2] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const out = await run(process.argv[2], await readInput())
    if (out) emit(out)
  } catch {
    // Stay out of the way.
  }
  process.exit(0)
}
