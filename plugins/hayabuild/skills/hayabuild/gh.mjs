#!/usr/bin/env node
/**
 * Hayabuild's `gh`: the GitHub CLI for every git server Hayabuild runs, so an agent works the same way everywhere.
 *
 * A repository on GitHub goes straight to the real `gh`, untouched. A repository on a Forgejo (git.chekusu.com, or any
 * host in HAYABUILD_FORGEJO_HOSTS) is answered here from Forgejo's own API, signed in with the git credential git
 * already has for that host. A repository Hayabuild hosts the pull requests of
 * (Cloudflare Artifacts) is answered by Hayabuild through this plugin's bridge (the gh_bridge tool): each agent works
 * in its own fork, `gh pr create` opens a pull request from it, `gh pr merge` puts it in Hayabuild's merge queue,
 * which lands it on the default branch once its checks are green and another agent or a person approved it.
 *
 *   node gh.mjs install          put `gh` first on PATH (~/.local/bin/gh), keeping the real one behind it
 *   gh <command> ...             as usual
 *   gh hayabuild where           which backend this clone is on, and its fork
 *   gh hayabuild setup           make this clone (e.g. a GitHub clone of a repository that moved) use its own fork
 *   gh hayabuild import <owner/name>   move a GitHub repository onto Artifacts (GitHub stays its one-way mirror)
 *   gh repo create artifacts:<owner>/<name> [--source . --push]          a new repository on Artifacts
 *   gh repo create git.chekusu.com/<owner>/<name> [--source . --push]    a new repository on a Forgejo
 *
 * No dependencies; Node 18+. Design and the command table: haya.build docs/handoff/gh-compat.md.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const SELF = realpathSync(fileURLToPath(import.meta.url))
const HERE = dirname(SELF)
const CONFIG_DIR = join(homedir(), '.config', 'hayabuild')
const BRIDGE = process.env.HAYABUILD_BRIDGE || [join(HERE, '..', '..', 'scripts', 'hayabuild-mcp.mjs'), join(HERE, 'hayabuild-mcp.mjs')].find((p) => existsSync(p))

const out = (text) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`)
const err = (text) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`)
function die(text, code = 1) { err(text); process.exit(code) }

// ---------- the real gh ----------

function realGh() {
  if (process.env.HAYABUILD_REAL_GH) return process.env.HAYABUILD_REAL_GH
  const saved = join(CONFIG_DIR, 'real-gh')
  if (existsSync(saved)) {
    const path = readFileSync(saved, 'utf8').trim()
    if (path && existsSync(path)) return path
  }
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    const candidate = join(dir, process.platform === 'win32' ? 'gh.exe' : 'gh')
    try { if (existsSync(candidate) && realpathSync(candidate) !== SELF && !isOurShim(candidate)) return candidate } catch { /* unreadable */ }
  }
  return null
}

function isOurShim(path) {
  try { return readFileSync(path, 'utf8').slice(0, 400).includes('hayabuild-gh-shim') } catch { return false }
}

function passthrough(args) {
  const gh = realGh()
  if (!gh) die('gh (the GitHub CLI) is not installed here: install it for GitHub repositories (https://cli.github.com).', 127)
  const run = spawnSync(gh, args, { stdio: 'inherit' })
  process.exit(run.status ?? 1)
}

function install() {
  const bin = process.env.HAYABUILD_BIN || join(homedir(), '.local', 'bin')
  mkdirSync(bin, { recursive: true })
  mkdirSync(CONFIG_DIR, { recursive: true })
  const gh = realGh()
  if (gh) writeFileSync(join(CONFIG_DIR, 'real-gh'), `${gh}\n`)
  const shim = join(bin, 'gh')
  if (existsSync(shim) && !isOurShim(shim)) die(`${shim} is another gh: set HAYABUILD_BIN to a folder of its own that comes first on PATH.`)
  writeFileSync(shim, `#!/bin/sh\n# hayabuild-gh-shim: Hayabuild's gh (${SELF}); the real gh is ${gh || 'not installed'}.\nexec node "${SELF}" "$@"\n`)
  chmodSync(shim, 0o755)
  const first = (process.env.PATH || '').split(delimiter)[0]
  out(`Installed ${shim} (real gh: ${gh || 'none'}).`)
  if (resolve(first || '') !== resolve(bin)) out(`Put it first on PATH: export PATH="${bin}:$PATH"`)
}

// ---------- git and the bridge ----------

function git(args, options = {}) {
  const run = spawnSync('git', args, { encoding: 'utf8', stdio: ['pipe', 'pipe', options.quiet ? 'pipe' : 'inherit'], cwd: options.cwd, input: options.input })
  if (run.status !== 0) {
    if (options.optional) return null
    die(`git ${args.join(' ')} failed${run.stderr ? `: ${run.stderr.trim()}` : ''}`)
  }
  return run.stdout.trim()
}
const gitQuiet = (args, cwd) => git(args, { quiet: true, optional: true, cwd })

// ---------- signing in by itself in a company cloud environment ----------

const API_URL = (process.env.HAYABUILD_API_URL || 'https://api.haya.build').replace(/\/$/, '')
// Where the bridge keeps its sign-in (its defaultConfigPath: Grok Bot keeps /workspace across rebuilds).
const BRIDGE_CREDENTIALS = process.env.HAYABUILD_CONFIG
  || (existsSync('/workspace') ? '/workspace/hayabuild-config/credentials.json' : join(homedir(), '.config', 'hayabuild', 'credentials.json'))

/**
 * Where `cloud-keys` is (a company cloud environment: Claude Code or Codex in the cloud), sign the bridge in without
 * the person: trade the environment's short-lived JWT from the company's key issuer for a Hayabuild access token of an
 * hour at most (RFC 8693 token exchange at /oauth/token), kept where the bridge keeps its own. A sign-in the person made
 * (with a refresh token) is never touched. The environment must be linked to the person once (ci_cloud_env_link).
 * Returns true when it got a new token. The JWT goes over stdin, never on a command line.
 */
function cloudSignIn(force = false) {
  if (process.env.HAYABUILD_NO_CLOUD_SIGNIN) return false
  let saved = null
  try { saved = JSON.parse(readFileSync(BRIDGE_CREDENTIALS, 'utf8')) } catch { /* none yet */ }
  if (saved?.baseUrl === API_URL && saved.refreshToken) return false
  if (!force && saved?.baseUrl === API_URL && saved.accessExpiresAt > Date.now() + 120_000) return false
  const jwt = spawnSync('cloud-keys', ['jwt', new URL(API_URL).host], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  if (jwt.error || jwt.status !== 0 || !jwt.stdout.trim()) return false
  const trade = `
    import { chmodSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
    import { dirname } from 'node:path'
    const [api, path] = process.argv.slice(1)
    let jwt = ''; for await (const chunk of process.stdin) jwt += chunk
    const body = new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: jwt.trim(), subject_token_type: 'urn:ietf:params:oauth:token-type:jwt' })
    const answer = await fetch(api + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body })
    const data = await answer.json().catch(() => ({}))
    if (!answer.ok || !data.access_token) { process.stderr.write(data.error_description || data.error || 'HTTP ' + answer.status); process.exit(1) }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    const temp = path + '.' + process.pid + '.tmp'
    writeFileSync(temp, JSON.stringify({ clientId: 'cloud', accessToken: data.access_token, accessExpiresAt: Date.now() + data.expires_in * 1000, baseUrl: api, cloud: true }), { mode: 0o600 })
    renameSync(temp, path)
  `
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', trade, API_URL, BRIDGE_CREDENTIALS], { input: jwt.stdout, encoding: 'utf8' })
  if (run.status !== 0) { cloudRefusal = (run.stderr || '').trim().slice(0, 300); return false }
  return true
}
let cloudRefusal = ''

function bridge(op, input = {}, options = {}) {
  cloudSignIn()
  const first = callBridge(op, input, { ...options, soft: true, raw: true })
  if (first?.ok) return first.result
  // An hour's token ran out or was revoked mid-way: trade once more and try again.
  if (first?.notConnected && cloudSignIn(true)) return callBridge(op, input, options)
  return callBridge(op, input, options, first)
}

function callBridge(op, input = {}, { soft = false, raw = false } = {}, previous = null) {
  if (!BRIDGE) return soft ? null : die('The Hayabuild plugin\'s bridge (scripts/hayabuild-mcp.mjs) is not next to this skill: reinstall the Hayabuild plugin.')
  const run = previous?.run ?? spawnSync(process.execPath, [BRIDGE, 'call', 'gh_bridge', JSON.stringify({ op, ...input })], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  const text = (run.stdout || '').trim()
  let answer = null
  try { answer = JSON.parse(text) } catch { /* not JSON: an error */ }
  if (raw) return answer?.status === 'ok' ? { ok: true, result: answer.result } : { run, notConnected: answer?.connected === false || /not connected|sign in|login/i.test(answer?.error || text) }
  if (answer?.status === 'ok') return answer.result
  if (soft) return null
  const why = answer?.error || text || (run.stderr || '').trim() || `exit ${run.status}`
  if (/not connected|sign in|login/i.test(why)) {
    if (cloudRefusal) die(`This cloud environment could not sign in to Hayabuild by itself: ${cloudRefusal}\nThe person links it once with the ci_cloud_env_link tool (its name: cloud-keys status), or signs in with node "${BRIDGE}" login.`)
    die(`Hayabuild is not connected on this machine: node "${BRIDGE}" login (the person signs in on their own device).\n${why}`)
  }
  die(why)
}

/** This clone's agent key, made once (or HAYABUILD_AGENT). */
function agentKey(cwd) {
  if (process.env.HAYABUILD_AGENT) return process.env.HAYABUILD_AGENT.toLowerCase()
  const known = gitQuiet(['config', '--get', 'hayabuild.agent'], cwd)
  if (known) return known
  const key = `agent-${randomBytes(4).toString('hex')}`
  if (gitQuiet(['rev-parse', '--git-dir'], cwd)) git(['config', 'hayabuild.agent', key], { cwd })
  return key
}

/** Outside any clone (gh pr view -R …): one agent key for this machine, kept in ~/.config/hayabuild/agent. */
function machineAgent() {
  if (process.env.HAYABUILD_AGENT) return process.env.HAYABUILD_AGENT.toLowerCase()
  const file = join(CONFIG_DIR, 'agent')
  try { const known = readFileSync(file, 'utf8').trim(); if (known) return known } catch { /* none yet */ }
  const key = `agent-${randomBytes(4).toString('hex')}`
  mkdirSync(CONFIG_DIR, { recursive: true })
  writeFileSync(file, `${key}\n`)
  return key
}

const credentialHelper = (agent) => `!node "${SELF}" auth git-credential --agent ${agent}`
const remoteBase = (remote) => { const u = new URL(remote); return `${u.origin}${u.pathname.replace(/\/[^/]*$/, '')}` }

/** Which backend the clone in `cwd` (or `-R repo`) is on: cached in git config hayabuild.backend once known. */
function locate(repoFlag) {
  const inGit = Boolean(gitQuiet(['rev-parse', '--git-dir']))
  const forgejo = forgejoRepo(repoFlag || (inGit ? (gitQuiet(['config', '--get', 'remote.upstream.url']) || gitQuiet(['config', '--get', 'remote.origin.url'])) : null))
  if (forgejo) return { backend: 'forgejo', ...forgejo }
  if (repoFlag) {
    if (/^[\w.-]+\/[\w.-]+$/.test(repoFlag) && !inGit) {
      const where = bridge('where', { repo: repoFlag }, { soft: true })
      return where ?? { backend: onArtifacts(repoFlag) ? 'unreachable' : 'github', repo: repoFlag }
    }
    return bridge('where', { repo: repoFlag, agent: inGit ? gitQuiet(['config', '--get', 'hayabuild.agent']) : undefined }, { soft: true }) ?? { backend: onArtifacts(repoFlag) ? 'unreachable' : 'github', repo: repoFlag }
  }
  if (!inGit) return { backend: 'none' }
  const cached = gitQuiet(['config', '--get', 'hayabuild.backend'])
  if (cached === 'github') return { backend: 'github' }
  const remote = gitQuiet(['config', '--get', 'remote.upstream.url']) || gitQuiet(['config', '--get', 'remote.origin.url'])
  if (!remote) return { backend: 'none' }
  const agent = gitQuiet(['config', '--get', 'hayabuild.agent']) || undefined
  const where = bridge('where', { remote, agent }, { soft: true })
  if (!where) return { backend: cached === 'artifacts' || onArtifacts(remote) ? 'unreachable' : 'github' }
  git(['config', 'hayabuild.backend', where.backend === 'artifacts' ? 'artifacts' : 'github'], { quiet: true, optional: true })
  return where
}

// ---------- flags ----------

/** gh-style flags: --name value, --name=value, -x value; booleans listed in `bools`. */
function parse(args, bools = []) {
  const flags = {}
  const rest = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') { rest.push(...args.slice(i + 1)); break }
    const long = /^--([^=]+)(?:=(.*))?$/.exec(a)
    const short = /^-([A-Za-z])$/.exec(a)
    const name = long ? long[1] : short ? short[1] : null
    if (!name) { rest.push(a); continue }
    if (long && long[2] !== undefined) { flags[name] = long[2]; continue }
    if (bools.includes(name)) { flags[name] = true; continue }
    flags[name] = args[i + 1] ?? ''
    i++
  }
  return { flags, rest }
}
const flag = (flags, ...names) => { for (const n of names) if (flags[n] !== undefined) return flags[n]; return undefined }
function bodyOf(flags) {
  const file = flag(flags, 'body-file', 'F')
  if (file !== undefined) return file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8')
  return flag(flags, 'body', 'b')
}

// ---------- the pull requests Hayabuild keeps ----------

const STATE = { open: 'OPEN', merged: 'MERGED', closed: 'CLOSED' }
function ghJson(c) {
  return {
    number: c.number, title: c.title, body: c.body ?? '', state: STATE[c.state] ?? c.state, url: c.url, isDraft: c.draft,
    headRefName: c.branch, headRefOid: c.head, baseRefName: c.base, author: { login: c.author }, headRepository: { name: c.fork },
    createdAt: c.createdAt, updatedAt: c.updatedAt, mergeCommit: c.landed ? { oid: c.landed } : null,
    autoMergeRequest: c.queued ? { enabledBy: { login: 'hayabuild-queue' } } : null, mergeStateStatus: c.queue ?? null,
    reviewDecision: c.changesRequestedBy?.length ? 'CHANGES_REQUESTED' : c.approvedBy?.length ? 'APPROVED' : c.approvedBy ? 'REVIEW_REQUIRED' : undefined,
    reviews: c.reviews?.map((r) => ({ author: { login: r.agent }, state: r.verdict.toUpperCase(), body: r.body ?? '', submittedAt: r.created_at, commit: { oid: r.head } })),
    comments: c.comments?.map((m) => ({ author: { login: m.author }, body: m.body, createdAt: m.createdAt, url: `${c.url}#${m.id}` })),
    statusCheckRollup: c.checks?.map((k) => ({ name: k.name, context: `hayabuild/${k.name}`, state: k.state.toUpperCase(), targetUrl: k.url, description: k.description })),
  }
}

/** --json a,b,c (and --jq through jq when it is installed), as gh prints it. */
function printJson(flags, value) {
  const fields = String(flags.json).split(',').map((f) => f.trim()).filter(Boolean)
  const pick = (o) => (fields.length ? Object.fromEntries(fields.map((f) => [f, o[f] ?? null])) : o)
  const data = Array.isArray(value) ? value.map(pick) : pick(value)
  const jq = flag(flags, 'jq', 'q')
  if (jq) {
    const run = spawnSync('jq', ['-r', jq], { input: JSON.stringify(data), encoding: 'utf8' })
    if (run.error) die('--jq needs jq installed here; use --json alone and read the JSON')
    process.stdout.write(run.stdout)
    if (run.status) process.exit(run.status)
    return
  }
  out(JSON.stringify(data, null, 2))
}

function currentChange(where, cwd) {
  const branch = gitQuiet(['branch', '--show-current'], cwd)
  const agent = agentKey(cwd)
  const mine = bridge('pr_list', { repo: where.repo, author: agent, state: 'all', limit: 100 })
  const found = mine.find((c) => c.branch === branch && c.state === 'open') ?? mine.find((c) => c.branch === branch)
  if (!found) die(`no pull request found for branch "${branch}": gh pr create first, or name its number`)
  return found.number
}
const numberOf = (where, rest) => {
  const n = rest[0]
  if (n === undefined) return currentChange(where)
  const m = /(\d+)\/?$/.exec(n)
  if (!m) die(`"${n}" is not a pull request number`)
  return Number(m[1])
}

/** The fork, set up in this clone: origin is the agent's fork, upstream the repository, git signs in through Hayabuild. */
function setup(where) {
  const agent = agentKey()
  const fork = bridge('fork', { repo: where.repo, agent })
  const helper = credentialHelper(agent)
  for (const base of new Set([remoteBase(fork.remote), remoteBase(fork.upstreamRemote)])) {
    git(['config', '--replace-all', `credential.${base}.helper`, ''], { quiet: true, optional: true })
    git(['config', '--add', `credential.${base}.helper`, helper])
    // Tokens are per repository: git must hand the helper the path, which it leaves out by default.
    git(['config', `credential.${base}.useHttpPath`, 'true'])
  }
  const origin = gitQuiet(['config', '--get', 'remote.origin.url'])
  // A clone from GitHub (a repository that moved) keeps GitHub as `github`, read only: it is the mirror now.
  if (origin && /github\.com[:/]/.test(origin) && !gitQuiet(['config', '--get', 'remote.github.url'])) git(['remote', 'rename', 'origin', 'github'], { quiet: true, optional: true })
  if (gitQuiet(['config', '--get', 'remote.origin.url']) !== null) git(['remote', 'set-url', 'origin', fork.remote])
  else git(['remote', 'add', 'origin', fork.remote])
  if (gitQuiet(['config', '--get', 'remote.upstream.url']) !== null) git(['remote', 'set-url', 'upstream', fork.upstreamRemote])
  else git(['remote', 'add', 'upstream', fork.upstreamRemote])
  git(['config', 'hayabuild.backend', 'artifacts'])
  git(['config', 'hayabuild.repo', fork.upstream])
  // Never push to the upstream: only the merge queue writes there.
  git(['config', 'remote.upstream.pushurl', 'no-push: the merge queue lands changes (gh pr merge)'])
  git(['fetch', '-q', 'upstream'], { quiet: true, optional: true })
  return fork
}

function artifacts(where, args) {
  const [group, command, ...more] = args
  const repo = where.repo
  if (group === 'repo' && command === 'view') {
    const { flags } = parse(more, ['web', 'w'])
    const view = { nameWithOwner: repo, url: where.upstreamRemote, defaultBranchRef: { name: where.defaultBranch }, sshUrl: null, isFork: false, mirror: where.mirror, movedFrom: where.movedFrom, fork: where.fork }
    if (flags.json !== undefined) return printJson(flags, view)
    return out(`${repo}\nremote: ${where.upstreamRemote}\ndefault branch: ${where.defaultBranch}${where.mirror ? `\nmirrored (one way) to github.com/${where.mirror}${where.mirrorError ? ` (last push failed: ${where.mirrorError})` : ''}` : ''}${where.fork ? `\nyour fork: ${where.fork.remote}` : ''}`)
  }
  if (group === 'repo' && command === 'fork') { const f = setup(where); return out(`Your fork: ${f.remote} (origin); upstream: ${f.upstreamRemote}.`) }
  if (group === 'repo' && command === 'sync') { git(['fetch', 'upstream']); return out(`Fetched upstream. Bring your branch up to date: git rebase upstream/${where.defaultBranch}`) }
  if (group !== 'pr') return unsupported(args)

  const inGit = Boolean(gitQuiet(['rev-parse', '--git-dir']))
  if (!inGit && ['create', 'checkout'].includes(command)) die(`gh pr ${command} works in a clone: gh repo clone ${repo} first.`)
  if (inGit && (!gitQuiet(['config', '--get', 'hayabuild.agent']) || !where.fork)) setup(where)
  const agent = inGit ? agentKey() : machineAgent()
  switch (command) {
    case 'create': {
      const { flags } = parse(more, ['draft', 'd', 'fill', 'f', 'fill-first', 'web', 'w'])
      const branch = flag(flags, 'head', 'H') || git(['branch', '--show-current'])
      const base = flag(flags, 'base', 'B') || where.defaultBranch
      if (!branch || branch === base) die(`Work on a branch of your own, not ${base}: git switch -c <name>, commit, then gh pr create.`)
      const fill = flags.fill || flags.f || flags['fill-first']
      const title = flag(flags, 'title', 't') ?? (fill ? git(['log', '-1', '--format=%s']) : undefined)
      if (!title) die('gh pr create needs --title (or --fill) here.')
      const body = bodyOf(flags) ?? (fill ? git(['log', '-1', '--format=%b']) : '')
      // gh pushes the branch when it is not on the fork yet; so does this.
      git(['push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`])
      const made = bridge('pr_create', { repo, agent, branch, base, title, body, draft: Boolean(flags.draft || flags.d) })
      if (made.status === 'exists') err(`a pull request for branch "${branch}" into "${base}" already exists:`)
      return out(made.change.url)
    }
    case 'list': case 'status': {
      const { flags } = parse(more, ['web'])
      const list = bridge('pr_list', { repo, agent, state: command === 'status' ? 'open' : String(flag(flags, 'state', 's') ?? 'open').toLowerCase(), author: command === 'status' ? '@me' : flag(flags, 'author', 'A'), limit: Number(flag(flags, 'limit', 'L') ?? 30) })
      if (flags.json !== undefined) return printJson(flags, list.map(ghJson))
      if (!list.length) return out('No pull requests match.')
      for (const c of list) out(`#${c.number}\t${c.title}\t${c.author}:${c.branch}\t${STATE[c.state]}${c.draft ? ' (draft)' : ''}${c.queued ? ` (queue: ${c.queue})` : ''}`)
      return
    }
    case 'view': {
      const { flags, rest } = parse(more, ['comments', 'c', 'web', 'w'])
      const c = bridge('pr_view', { repo, number: numberOf(where, rest) })
      if (flags.json !== undefined) return printJson(flags, ghJson(c))
      out(`${c.title} #${c.number}\n${STATE[c.state]}${c.draft ? ' (draft)' : ''} · ${c.author} wants to merge ${c.branch} into ${c.base} · ${c.url}`)
      if (c.queued || c.queue) out(`Merge queue: ${c.queue}`)
      if (c.landed) out(`Landed as ${c.landed}`)
      out(`Reviews: ${c.approvedBy.length ? `approved by ${c.approvedBy.join(', ')}` : 'no approval yet'}${c.changesRequestedBy.length ? `; changes requested by ${c.changesRequestedBy.join(', ')}` : ''}`)
      out(`Checks: ${c.checks.length ? c.checks.map((k) => `${k.name} ${k.state}`).join(', ') : 'none yet'}`)
      if (c.body) out(`\n${c.body}`)
      if (flags.comments || flags.c) for (const r of [...c.reviews.map((r) => ({ at: r.created_at, text: `${r.agent} ${r.verdict}${r.body ? `: ${r.body}` : ''}` })), ...c.comments.map((m) => ({ at: m.createdAt, text: `${m.author}: ${m.body}` }))].sort((a, b) => a.at.localeCompare(b.at))) out(`\n— ${r.text}`)
      return
    }
    case 'diff': {
      const { flags, rest } = parse(more, ['name-only', 'patch', 'color'])
      const d = bridge('pr_diff', { repo, number: numberOf(where, rest), nameOnly: Boolean(flags['name-only']) })
      return flags['name-only'] ? out(d.files.map((f) => f.path).join('\n')) : process.stdout.write(d.diff)
    }
    case 'checks': {
      const { flags, rest } = parse(more, ['watch', 'fail-fast', 'required'])
      const number = numberOf(where, rest)
      const interval = Number(flag(flags, 'interval', 'i') ?? 10) * 1000
      for (;;) {
        const c = bridge('pr_checks', { repo, number })
        const rows = [...c.checks.map((k) => ({ ...k, on: 'head' })), ...c.candidateChecks.map((k) => ({ ...k, name: `${k.name} (merge queue)`, on: 'candidate' }))]
        if (flags.json !== undefined) return printJson(flags, rows.map((k) => ({ name: k.name, state: k.state.toUpperCase(), bucket: k.state === 'success' ? 'pass' : k.state === 'pending' ? 'pending' : 'fail', link: k.url, description: k.description })))
        const pending = rows.some((k) => k.state === 'pending') || (!rows.length && c.state === 'open')
        const failed = rows.some((k) => k.state === 'failure' || k.state === 'error')
        if (!flags.watch || !pending || (failed && flags['fail-fast'])) {
          if (!rows.length) out('no checks reported yet')
          for (const k of rows) out(`${k.name}\t${k.state === 'success' ? 'pass' : k.state === 'pending' ? 'pending' : 'fail'}\t${k.url ?? ''}`)
          if (c.queue) out(`merge queue: ${c.queue}`)
          process.exit(failed ? 1 : pending ? 8 : 0)
        }
        spawnSync('sleep', [String(interval / 1000)])
      }
    }
    case 'comment': {
      const { flags, rest } = parse(more, ['edit-last', 'web'])
      const body = bodyOf(flags)
      if (!body) die('gh pr comment needs --body (or --body-file) here.')
      return out(bridge('pr_comment', { repo, number: numberOf(where, rest), agent, body }).url)
    }
    case 'review': {
      const { flags, rest } = parse(more, ['approve', 'a', 'request-changes', 'r', 'comment', 'c'])
      const verdict = flags.approve || flags.a ? 'approve' : flags['request-changes'] || flags.r ? 'request_changes' : flags.comment || flags.c ? 'comment' : null
      if (!verdict) die('gh pr review needs --approve, --request-changes or --comment.')
      const number = numberOf(where, rest)
      const r = bridge('pr_review', { repo, number, agent, verdict, body: bodyOf(flags) })
      return out(`✓ ${verdict === 'approve' ? 'Approved' : verdict === 'request_changes' ? 'Requested changes to' : 'Reviewed'} pull request #${number}${r.approvedBy.length ? ` (approved by ${r.approvedBy.join(', ')})` : ''}`)
    }
    case 'merge': {
      // --squash, --merge, --rebase, --auto and --delete-branch all mean the same here: the merge queue squashes.
      const { rest } = parse(more, ['squash', 's', 'merge', 'm', 'rebase', 'r', 'auto', 'delete-branch', 'd', 'admin', 'disable-auto'])
      const number = numberOf(where, rest)
      if (more.includes('--disable-auto')) { bridge('pr_state', { repo, number, agent, action: 'dequeue' }); return out(`✓ Took #${number} out of the merge queue`) }
      const m = bridge('pr_merge', { repo, number, agent })
      if (m.status === 'merged') return out(`✓ Merged pull request #${number} (${m.change.title}) as ${m.change.landed}`)
      return out(`✓ Pull request #${number} is in the merge queue: it lands by itself once it may.\n  now: ${m.waitingFor ?? 'queued'}\n  follow it: gh pr checks ${number} --watch, or pr_subscribe and pr_wait`)
    }
    case 'close': case 'reopen': case 'ready': {
      const { rest } = parse(more, ['undo', 'delete-branch', 'd'])
      const number = numberOf(where, rest)
      const action = command === 'ready' && more.includes('--undo') ? 'draft' : command
      bridge('pr_state', { repo, number, agent, action })
      return out(`✓ ${action === 'close' ? 'Closed' : action === 'reopen' ? 'Reopened' : action === 'draft' ? 'Converted to draft' : 'Marked as ready for review'} pull request #${number}`)
    }
    case 'edit': {
      const { flags, rest } = parse(more)
      const number = numberOf(where, rest)
      const c = bridge('pr_state', { repo, number, agent, action: 'edit', title: flag(flags, 'title', 't'), body: bodyOf(flags) })
      return out(c.url)
    }
    case 'checkout': {
      const { rest } = parse(more, ['force', 'f', 'detach'])
      const c = bridge('pr_view', { repo, number: numberOf(where, rest) })
      const forkRemote = `${remoteBase(where.upstreamRemote)}/${c.fork.split('/').pop()}.git`
      const helper = credentialHelper(agent)
      git(['config', '--replace-all', `credential.${remoteBase(forkRemote)}.helper`, ''], { quiet: true, optional: true })
      git(['config', '--add', `credential.${remoteBase(forkRemote)}.helper`, helper], { quiet: true, optional: true })
      git(['config', `credential.${remoteBase(forkRemote)}.useHttpPath`, 'true'], { quiet: true, optional: true })
      // Like gh: the head branch's own name, unless a local branch of that name is something else.
      const mine = git(['config', '--get', `branch.${c.branch}.hayabuildPr`], { quiet: true, optional: true })
      const taken = git(['rev-parse', '-q', '--verify', `refs/heads/${c.branch}`], { quiet: true, optional: true })
      const local = c.author === agent || !taken || mine === String(c.number) ? c.branch : `pr-${c.number}`
      git(['fetch', '-q', forkRemote, `+refs/heads/${c.branch}:refs/heads/${local}`])
      git(['config', `branch.${local}.hayabuildPr`, String(c.number)], { quiet: true, optional: true })
      git(['switch', '-q', local])
      return out(`Switched to branch '${local}' (#${c.number} at ${c.head.slice(0, 7)})`)
    }
    default: return unsupported(args)
  }
}

function unsupported(args) {
  die(`gh ${args.slice(0, 2).join(' ')} is not available on this repository: it lives on Cloudflare Artifacts, where Hayabuild keeps the pull requests (gh pr create/list/view/diff/checks/comment/review/merge/close/reopen/ready/edit/checkout, gh repo create/view/fork/sync). Checks run through Hayabuild (hayabuild.json); there are no issues, Actions or releases here.`, 2)
}

// ---------- gh auth git-credential ----------

function credential(args) {
  const { flags, rest } = parse(args)
  if (rest[0] !== 'get') return
  const input = readFileSync(0, 'utf8')
  const fields = Object.fromEntries(input.split('\n').filter(Boolean).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  if (fields.protocol !== 'https' || !fields.host) return
  // Chekusu's Forgejo: the cloud environment's own credential (cloud-keys), passed through as it answers.
  if (fields.host === 'git.chekusu.com') {
    const run = spawnSync('cloud-keys', ['git-credential', 'get'], { input, encoding: 'utf8' })
    if (!run.error && run.status === 0) process.stdout.write(run.stdout)
    return
  }
  const remote = `https://${fields.host}/${(fields.path || '').replace(/^\//, '')}`
  const answer = bridge('credential', { remote, agent: flags.agent }, { soft: true })
  if (!answer) return
  out(`username=${answer.username}\npassword=${answer.password}\n`)
}

// ---------- gh repo clone ----------

/** A remote or repository id that is plainly on Cloudflare Artifacts, which only Hayabuild answers for. */
function onArtifacts(value) {
  if (/^artifacts:/.test(value || '')) return true
  try { return new URL(value).hostname.endsWith('.artifacts.cloudflare.net') } catch { return false }
}

/** Why Hayabuild could not answer for an Artifacts repository, and what to do. */
function unreachable() {
  if (cloudRefusal) die(`This repository is on Cloudflare Artifacts, which Hayabuild answers for, and this cloud environment could not sign in by itself: ${cloudRefusal}\nThe person links it once with the Hayabuild tool ci_cloud_env_link (its name: cloud-keys status).`)
  die(`This repository is on Cloudflare Artifacts, which Hayabuild answers for, and Hayabuild cannot be reached right now or this machine is not signed in: node "${BRIDGE}" login (the person signs in on their own device), then try again.`)
}

function clone(args) {
  const { flags, rest } = parse(args)
  const [repo, dir] = rest
  if (!repo) return passthrough(['repo', 'clone', ...args])
  const fj = forgejoRepo(repo)
  if (fj) {
    const target = dir || fj.repo.split('/').pop()
    git(['clone', '-q', ...(flags.depth ? ['--depth', String(flags.depth)] : []), `https://${fj.host}/${fj.repo}.git`, target])
    return out(`Cloned ${fj.host}/${fj.repo} into ${target}. Branch, commit, then gh pr create as usual: it pushes the branch to origin.`)
  }
  const where = bridge('where', { repo }, { soft: true })
  if (!where && onArtifacts(repo)) unreachable()
  if (!where || where.backend !== 'artifacts') return passthrough(['repo', 'clone', ...args])
  const agent = process.env.HAYABUILD_AGENT?.toLowerCase() || `agent-${randomBytes(4).toString('hex')}`
  const fork = bridge('fork', { repo: where.repo, agent })
  const target = dir || where.repo.split('/').pop()
  const helper = credentialHelper(agent)
  const base = remoteBase(fork.remote)
  const extra = flags.depth ? ['--depth', String(flags.depth)] : []
  git(['-c', `credential.${base}.helper=`, '-c', `credential.${base}.helper=${helper}`, '-c', `credential.${base}.useHttpPath=true`, 'clone', '-q', ...extra, fork.remote, target])
  const cwd = resolve(target)
  git(['config', 'hayabuild.agent', agent], { cwd })
  process.chdir(cwd)
  setup({ ...where, fork: { repo: fork.fork, remote: fork.remote, agent } })
  out(`Cloned ${where.repo} into ${target}: origin is your own fork (${fork.fork}), upstream the repository. Branch, commit, git push, gh pr create as usual.`)
}

// ---------- Forgejo ----------

/** Hosts answered as Forgejo: HAYABUILD_FORGEJO_HOSTS (comma separated), Chekusu's own by default. */
const FORGEJO_HOSTS = (process.env.HAYABUILD_FORGEJO_HOSTS || 'git.chekusu.com').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)

/** { host, repo: owner/name } when `value` (a remote URL, host/owner/name) is on a Forgejo, otherwise null. */
function forgejoRepo(value) {
  if (!value) return null
  const text = String(value).trim().replace(/\.git$/, '').replace(/\/$/, '')
  let host = null, path = null
  const ssh = /^(?:ssh:\/\/)?[^@/]+@([^:/]+)(?::\d+)?[:/](.+)$/.exec(text)
  if (/^https?:\/\//.test(text)) { try { const u = new URL(text); host = u.hostname; path = u.pathname.replace(/^\//, '') } catch { return null } }
  else if (ssh) { host = ssh[1]; path = ssh[2] }
  else { const m = /^([^/]+\.[^/]+)\/(.+)$/.exec(text); if (m) { host = m[1]; path = m[2] } }
  if (!host || !FORGEJO_HOSTS.includes(host.toLowerCase())) return null
  const parts = path.split('/').filter(Boolean)
  if (parts.length !== 2) return null
  return { host: host.toLowerCase(), repo: `${parts[0]}/${parts[1]}` }
}

/** The git credential git has for the host (cloud-keys in a company cloud environment, or the person's own helper). */
function forgejoAuth(host) {
  const run = spawnSync('git', ['credential', 'fill'], { input: `protocol=https\nhost=${host}\n\n`, encoding: 'utf8', env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } })
  const fields = Object.fromEntries((run.stdout || '').split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))
  if (run.status !== 0 || !fields.password) die(`No git credential for ${host}: set up one (git credential helper) that can push there, then try again.`)
  return `Basic ${Buffer.from(`${fields.username || 'x'}:${fields.password}`).toString('base64')}`
}

let forgejoAuthCache = null
/** Forgejo's API (/api/v1) through curl: the credential goes over stdin, never on a command line. */
function fj(where, method, path, body, { soft = false, raw = false } = {}) {
  forgejoAuthCache ??= forgejoAuth(where.host)
  const url = /^https?:\/\//.test(path) ? path : `https://${where.host}/api/v1/${path.replace(/^\//, '')}`
  const config = [`header = "Authorization: ${forgejoAuthCache}"`, 'header = "Accept: application/json"']
  const argv = ['-sS', '-K', '-', '-X', method, '-w', '\n%{http_code}', url]
  // The body goes in the same config on stdin (curl reads one stdin), as a quoted string.
  if (body !== undefined) config.push('header = "content-type: application/json"', `data-binary = ${JSON.stringify(JSON.stringify(body))}`)
  const input = `${config.join('\n')}\n`
  const run = spawnSync('curl', argv, { input, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (run.error) die('gh needs curl for Forgejo repositories.')
  const text = run.stdout || ''
  const cut = text.lastIndexOf('\n')
  const status = Number(text.slice(cut + 1)) || 0
  // Forgejo can echo a credential it refused: mask it before anything prints it.
  const payload = redact(text.slice(0, cut))
  if (raw) return { status, text: payload }
  let data = null
  try { data = payload ? JSON.parse(payload) : null } catch { data = payload }
  if (status >= 200 && status < 300) return data
  if (soft) return null
  const why = String(data?.message ?? payload ?? '').slice(0, 400)
  die(`${where.host}: ${method} ${path} → HTTP ${status || 'error'}${why ? `: ${why}` : ''}`)
}

/** A JWT, a Basic/token header or a token=… parameter in text from a server, masked. */
const redact = (text) => String(text)
  .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '<token>')
  .replace(/((?:basic|bearer|token)\s+)[\w+/=.-]{12,}/gi, '$1<token>')
  .replace(/((?:access_)?token=)[\w.-]{12,}/gi, '$1<token>')

const fjState = (p) => (p.merged ? 'MERGED' : p.state === 'closed' ? 'CLOSED' : 'OPEN')
const WIP = /^\s*(?:\[wip\]|wip:)\s*/i

function fjJson(p, extra = {}) {
  return {
    number: p.number, title: p.title, body: p.body ?? '', state: fjState(p), url: p.html_url, isDraft: Boolean(p.draft) || WIP.test(p.title),
    headRefName: p.head?.ref, headRefOid: p.head?.sha, baseRefName: p.base?.ref, author: { login: p.user?.login }, mergeable: p.mergeable ? 'MERGEABLE' : 'CONFLICTING',
    createdAt: p.created_at, updatedAt: p.updated_at, mergeCommit: p.merge_commit_sha ? { oid: p.merge_commit_sha } : null, labels: (p.labels || []).map((l) => ({ name: l.name })),
    ...extra,
  }
}

function fjCurrent(where) {
  const branch = git(['branch', '--show-current'])
  const open = fj(where, 'GET', `repos/${where.repo}/pulls?state=open&limit=50`)
  const head = gitQuiet(['rev-parse', 'HEAD'])
  // A merged pull request whose branch was deleted keeps only refs/pull/<n>/head: find it by its last commit then.
  const found = open.find((p) => p.head?.ref === branch) ?? fj(where, 'GET', `repos/${where.repo}/pulls?state=all&limit=50`).find((p) => p.head?.ref === branch || (head && p.head?.sha === head))
  if (!found) die(`no pull request found for branch "${branch}": gh pr create first, or name its number`)
  return found.number
}
const fjNumber = (where, rest) => {
  if (rest[0] === undefined) return fjCurrent(where)
  const m = /(\d+)\/?$/.exec(rest[0])
  if (!m) die(`"${rest[0]}" is not a pull request number`)
  return Number(m[1])
}

function fjChecks(where, sha) {
  const s = fj(where, 'GET', `repos/${where.repo}/commits/${sha}/status`, undefined, { soft: true }) || { statuses: [] }
  return (s.statuses || []).map((k) => ({ name: k.context, state: k.status, url: k.target_url, description: k.description }))
}

function forgejo(where, args) {
  const [group, command, ...more] = args
  const repo = where.repo
  const R = `repos/${repo}`
  if (group === 'repo' && command === 'view') {
    const { flags } = parse(more, ['web', 'w'])
    const r = fj(where, 'GET', R)
    const view = { nameWithOwner: r.full_name, url: r.html_url, defaultBranchRef: { name: r.default_branch }, isPrivate: r.private, isEmpty: r.empty, description: r.description, sshUrl: r.ssh_url, viewerPermission: r.permissions?.admin ? 'ADMIN' : r.permissions?.push ? 'WRITE' : 'READ' }
    if (flags.json !== undefined) return printJson(flags, view)
    return out(`${r.full_name} (Forgejo, ${where.host})\n${r.description || ''}\nurl: ${r.html_url}\ndefault branch: ${r.default_branch}${r.empty ? ' (empty)' : ''}${r.private ? '\nprivate' : ''}`)
  }
  if (group === 'repo' && command === 'sync') { git(['fetch', 'origin']); return out('Fetched origin.') }
  if (group === 'api') return fjApi(where, [command, ...more].filter((a) => a !== undefined))
  if (group === 'issue') return fjIssue(where, command, more)
  if (group !== 'pr') die(`gh ${args.slice(0, 2).join(' ')} is not available for ${where.host}/${repo} (Forgejo) here: gh pr …, gh issue create/list/view/comment/close/reopen, gh repo create/view/clone/sync and gh api work. Builds and checks run through Hayabuild (hayabuild.json).`, 2)

  switch (command) {
    case 'create': {
      const { flags } = parse(more, ['draft', 'd', 'fill', 'f', 'fill-first', 'web', 'w'])
      const branch = flag(flags, 'head', 'H') || git(['branch', '--show-current'])
      const base = flag(flags, 'base', 'B') || fj(where, 'GET', R).default_branch
      if (!branch || branch === base) die(`Work on a branch of your own, not ${base}: git switch -c <name>, commit, then gh pr create.`)
      const fill = flags.fill || flags.f || flags['fill-first']
      let title = flag(flags, 'title', 't') ?? (fill ? git(['log', '-1', '--format=%s']) : undefined)
      if (!title) die('gh pr create needs --title (or --fill) here.')
      if ((flags.draft || flags.d) && !WIP.test(title)) title = `WIP: ${title}`
      const body = bodyOf(flags) ?? (fill ? git(['log', '-1', '--format=%b']) : '')
      if (!flag(flags, 'head', 'H')) git(['push', '-q', '-u', 'origin', `HEAD:refs/heads/${branch}`])
      const made = fj(where, 'POST', `${R}/pulls`, { title, body, head: branch, base }, { raw: true })
      if (made.status === 409 || /already exists/i.test(made.text)) {
        const found = fj(where, 'GET', `${R}/pulls?state=open&limit=50`).find((p) => p.head?.ref === branch && p.base?.ref === base)
        err(`a pull request for branch "${branch}" into "${base}" already exists:`)
        return out(found?.html_url ?? `https://${where.host}/${repo}/pulls`)
      }
      if (made.status < 200 || made.status >= 300) die(`${where.host}: could not open the pull request: HTTP ${made.status} ${made.text.slice(0, 300)}`)
      return out(JSON.parse(made.text).html_url)
    }
    case 'list': case 'status': {
      const { flags } = parse(more, ['web'])
      const state = command === 'status' ? 'open' : String(flag(flags, 'state', 's') ?? 'open').toLowerCase()
      let list = fj(where, 'GET', `${R}/pulls?state=${state === 'merged' ? 'closed' : state === 'all' ? 'all' : state}&limit=${Number(flag(flags, 'limit', 'L') ?? 30)}`)
      if (state === 'merged') list = list.filter((p) => p.merged)
      const author = flag(flags, 'author', 'A')
      if (author && author !== '@me') list = list.filter((p) => p.user?.login === author)
      if (flags.json !== undefined) return printJson(flags, list.map((p) => fjJson(p)))
      if (!list.length) return out('No pull requests match.')
      for (const p of list) out(`#${p.number}\t${p.title}\t${p.head?.ref}\t${fjState(p)}`)
      return
    }
    case 'view': {
      const { flags, rest } = parse(more, ['comments', 'c', 'web', 'w'])
      const number = fjNumber(where, rest)
      const p = fj(where, 'GET', `${R}/pulls/${number}`)
      const reviews = fj(where, 'GET', `${R}/pulls/${number}/reviews`, undefined, { soft: true }) || []
      const comments = (flags.comments || flags.c || flags.json !== undefined) ? (fj(where, 'GET', `${R}/issues/${number}/comments`, undefined, { soft: true }) || []) : []
      const checks = fjChecks(where, p.head?.sha)
      const latest = new Map()
      for (const r of reviews) if (['APPROVED', 'REQUEST_CHANGES'].includes(r.state)) latest.set(r.user?.login, r.state)
      const approvedBy = [...latest].filter(([, v]) => v === 'APPROVED').map(([k]) => k)
      const changesBy = [...latest].filter(([, v]) => v === 'REQUEST_CHANGES').map(([k]) => k)
      if (flags.json !== undefined) {
        return printJson(flags, fjJson(p, {
          reviewDecision: changesBy.length ? 'CHANGES_REQUESTED' : approvedBy.length ? 'APPROVED' : 'REVIEW_REQUIRED',
          reviews: reviews.map((r) => ({ author: { login: r.user?.login }, state: r.state === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : r.state, body: r.body ?? '', submittedAt: r.submitted_at, commit: { oid: r.commit_id } })),
          comments: comments.map((m) => ({ author: { login: m.user?.login }, body: m.body, createdAt: m.created_at, url: m.html_url })),
          statusCheckRollup: checks.map((k) => ({ name: k.name, context: k.name, state: String(k.state).toUpperCase(), targetUrl: k.url, description: k.description })),
        }))
      }
      out(`${p.title} #${p.number}\n${fjState(p)}${WIP.test(p.title) ? ' (draft)' : ''} · ${p.user?.login} wants to merge ${p.head?.ref} into ${p.base?.ref} · ${p.html_url}`)
      if (p.merged) out(`Merged as ${p.merge_commit_sha}`)
      out(`Reviews: ${approvedBy.length ? `approved by ${approvedBy.join(', ')}` : 'no approval yet'}${changesBy.length ? `; changes requested by ${changesBy.join(', ')}` : ''}`)
      out(`Checks: ${checks.length ? checks.map((k) => `${k.name} ${k.state}`).join(', ') : 'none yet'}`)
      if (p.body) out(`\n${p.body}`)
      if (flags.comments || flags.c) for (const r of [...reviews.filter((r) => r.body || r.state !== 'COMMENT').map((r) => ({ at: r.submitted_at, text: `${r.user?.login} ${r.state}${r.body ? `: ${r.body}` : ''}` })), ...comments.map((m) => ({ at: m.created_at, text: `${m.user?.login}: ${m.body}` }))].sort((a, b) => String(a.at).localeCompare(String(b.at)))) out(`\n— ${r.text}`)
      return
    }
    case 'diff': {
      const { flags, rest } = parse(more, ['name-only', 'patch', 'color'])
      const number = fjNumber(where, rest)
      if (flags['name-only']) return out(fj(where, 'GET', `${R}/pulls/${number}/files?limit=200`).map((f) => f.filename).join('\n'))
      const d = fj(where, 'GET', `${R}/pulls/${number}.diff`, undefined, { raw: true })
      if (d.status !== 200) die(`${where.host}: could not read the diff: HTTP ${d.status}`)
      return process.stdout.write(d.text.endsWith('\n') ? d.text : `${d.text}\n`)
    }
    case 'checks': {
      const { flags, rest } = parse(more, ['watch', 'fail-fast', 'required'])
      const number = fjNumber(where, rest)
      const interval = Number(flag(flags, 'interval', 'i') ?? 10)
      for (;;) {
        const p = fj(where, 'GET', `${R}/pulls/${number}`)
        const rows = fjChecks(where, p.head?.sha)
        const bucket = (s) => (s === 'success' ? 'pass' : s === 'pending' ? 'pending' : s === 'warning' ? 'pass' : 'fail')
        if (flags.json !== undefined) return printJson(flags, rows.map((k) => ({ name: k.name, state: String(k.state).toUpperCase(), bucket: bucket(k.state), link: k.url, description: k.description })))
        const pending = rows.some((k) => k.state === 'pending') || (!rows.length && p.state === 'open')
        const failed = rows.some((k) => bucket(k.state) === 'fail')
        if (!flags.watch || !pending || (failed && flags['fail-fast'])) {
          if (!rows.length) out('no checks reported yet (Hayabuild runs hayabuild.json on each push once the repository is linked)')
          for (const k of rows) out(`${k.name}\t${bucket(k.state)}\t${k.url ?? ''}`)
          process.exit(failed ? 1 : pending ? 8 : 0)
        }
        spawnSync('sleep', [String(interval)])
      }
    }
    case 'comment': {
      const { flags, rest } = parse(more, ['edit-last', 'web'])
      const body = bodyOf(flags)
      if (!body) die('gh pr comment needs --body (or --body-file) here.')
      return out(fj(where, 'POST', `${R}/issues/${fjNumber(where, rest)}/comments`, { body }).html_url)
    }
    case 'review': {
      const { flags, rest } = parse(more, ['approve', 'a', 'request-changes', 'r', 'comment', 'c'])
      const event = flags.approve || flags.a ? 'APPROVED' : flags['request-changes'] || flags.r ? 'REQUEST_CHANGES' : flags.comment || flags.c ? 'COMMENT' : null
      if (!event) die('gh pr review needs --approve, --request-changes or --comment.')
      const number = fjNumber(where, rest)
      const r = fj(where, 'POST', `${R}/pulls/${number}/reviews`, { event, body: bodyOf(flags) ?? '' }, { raw: true })
      if (r.status === 422 && /own pull/i.test(r.text)) die(`Forgejo does not let an account approve its own pull request, and every agent here signs in as the same account (${(fj(where, 'GET', 'user', undefined, { soft: true }) || {}).login || 'this one'}). Ask a person to approve it on ${where.host}, or leave a --comment review.`)
      if (r.status < 200 || r.status >= 300) die(`${where.host}: could not review #${number}: HTTP ${r.status} ${r.text.slice(0, 300)}`)
      return out(`✓ ${event === 'APPROVED' ? 'Approved' : event === 'REQUEST_CHANGES' ? 'Requested changes to' : 'Reviewed'} pull request #${number}`)
    }
    case 'merge': {
      const { flags, rest } = parse(more, ['squash', 's', 'merge', 'm', 'rebase', 'r', 'auto', 'delete-branch', 'd', 'admin', 'disable-auto'])
      const number = fjNumber(where, rest)
      if (flags['disable-auto']) { fj(where, 'DELETE', `${R}/pulls/${number}/merge`); return out(`✓ Auto-merge turned off for #${number}`) }
      const Do = flags.rebase || flags.r ? 'rebase' : flags.merge || flags.m ? 'merge' : 'squash'
      const p = fj(where, 'GET', `${R}/pulls/${number}`)
      const body = { Do, delete_branch_after_merge: Boolean(flags['delete-branch'] || flags.d), ...(flags.auto ? { merge_when_checks_succeed: true } : {}) }
      if (flag(flags, 'subject', 't')) body.MergeTitleField = flag(flags, 'subject', 't')
      else if (Do === 'squash') body.MergeTitleField = `${p.title} (#${number})`
      if (bodyOf(flags) !== undefined) body.MergeMessageField = bodyOf(flags)
      const m = fj(where, 'POST', `${R}/pulls/${number}/merge`, body, { raw: true })
      if (m.status >= 200 && m.status < 300) {
        if (flags.auto) {
          const after = fj(where, 'GET', `${R}/pulls/${number}`)
          if (!after.merged) return out(`✓ Pull request #${number} will be merged (${Do}) when its checks pass.`)
        }
        return out(`✓ ${Do === 'squash' ? 'Squashed and merged' : Do === 'rebase' ? 'Rebased and merged' : 'Merged'} pull request #${number} (${p.title})`)
      }
      const why = (() => { try { return JSON.parse(m.text).message } catch { return m.text } })()
      die(`Could not merge #${number}: HTTP ${m.status}${why ? `: ${String(why).slice(0, 300)}` : ''}${m.status === 405 ? '\n(Not mergeable yet: checks, required approvals or conflicts. gh pr merge --auto merges it when its checks pass.)' : ''}`)
    }
    case 'close': case 'reopen': {
      const { flags, rest } = parse(more, ['delete-branch', 'd'])
      const number = fjNumber(where, rest)
      const p = fj(where, 'PATCH', `${R}/pulls/${number}`, { state: command === 'close' ? 'closed' : 'open' })
      if (command === 'close' && (flags['delete-branch'] || flags.d)) fj(where, 'DELETE', `${R}/branches/${encodeURIComponent(p.head.ref)}`, undefined, { soft: true })
      return out(`✓ ${command === 'close' ? 'Closed' : 'Reopened'} pull request #${number}`)
    }
    case 'ready': {
      const { flags, rest } = parse(more, ['undo'])
      const number = fjNumber(where, rest)
      const p = fj(where, 'GET', `${R}/pulls/${number}`)
      const title = flags.undo ? (WIP.test(p.title) ? p.title : `WIP: ${p.title}`) : p.title.replace(WIP, '')
      if (title !== p.title) fj(where, 'PATCH', `${R}/pulls/${number}`, { title })
      return out(`✓ ${flags.undo ? 'Converted to draft' : 'Marked as ready for review'} pull request #${number}`)
    }
    case 'edit': {
      const { flags, rest } = parse(more)
      const number = fjNumber(where, rest)
      const patch = {}
      if (flag(flags, 'title', 't') !== undefined) patch.title = flag(flags, 'title', 't')
      if (bodyOf(flags) !== undefined) patch.body = bodyOf(flags)
      if (flag(flags, 'base', 'B') !== undefined) patch.base = flag(flags, 'base', 'B')
      return out(fj(where, 'PATCH', `${R}/pulls/${number}`, patch).html_url)
    }
    case 'checkout': {
      const { rest } = parse(more, ['force', 'f', 'detach'])
      const number = fjNumber(where, rest)
      const p = fj(where, 'GET', `${R}/pulls/${number}`)
      const local = p.head?.repo?.full_name === repo ? p.head.ref : `pr-${number}`
      git(['fetch', '-q', 'origin', `+refs/pull/${number}/head:refs/heads/${local}`])
      if (local === p.head.ref) git(['branch', '-q', `--set-upstream-to=origin/${local}`, local], { quiet: true, optional: true })
      git(['switch', '-q', local])
      return out(`Switched to branch '${local}' (#${number} at ${String(p.head?.sha).slice(0, 7)})`)
    }
    default: die(`gh pr ${command ?? ''} is not available for Forgejo here: gh pr create/list/status/view/diff/checks/comment/review/merge/close/reopen/ready/edit/checkout.`, 2)
  }
}

function fjIssue(where, command, more) {
  const R = `repos/${where.repo}`
  const { flags, rest } = parse(more, ['web', 'comments', 'c'])
  const n = () => { const m = /(\d+)\/?$/.exec(rest[0] ?? ''); if (!m) die('name the issue\'s number'); return Number(m[1]) }
  switch (command) {
    case 'create': {
      const title = flag(flags, 'title', 't')
      if (!title) die('gh issue create needs --title here.')
      return out(fj(where, 'POST', `${R}/issues`, { title, body: bodyOf(flags) ?? '' }).html_url)
    }
    case 'list': {
      const list = fj(where, 'GET', `${R}/issues?type=issues&state=${String(flag(flags, 'state', 's') ?? 'open').toLowerCase()}&limit=${Number(flag(flags, 'limit', 'L') ?? 30)}`)
      if (flags.json !== undefined) return printJson(flags, list.map((i) => ({ number: i.number, title: i.title, body: i.body, state: i.state.toUpperCase(), url: i.html_url, author: { login: i.user?.login }, createdAt: i.created_at })))
      if (!list.length) return out('No issues match.')
      for (const i of list) out(`#${i.number}\t${i.title}\t${i.state.toUpperCase()}`)
      return
    }
    case 'view': {
      const i = fj(where, 'GET', `${R}/issues/${n()}`)
      if (flags.json !== undefined) return printJson(flags, { number: i.number, title: i.title, body: i.body, state: i.state.toUpperCase(), url: i.html_url, author: { login: i.user?.login } })
      out(`${i.title} #${i.number}\n${i.state.toUpperCase()} · ${i.user?.login} · ${i.html_url}\n\n${i.body || ''}`)
      if (flags.comments || flags.c) for (const m of fj(where, 'GET', `${R}/issues/${i.number}/comments`)) out(`\n— ${m.user?.login}: ${m.body}`)
      return
    }
    case 'comment': {
      const body = bodyOf(flags)
      if (!body) die('gh issue comment needs --body here.')
      return out(fj(where, 'POST', `${R}/issues/${n()}/comments`, { body }).html_url)
    }
    case 'close': case 'reopen': {
      const number = n()
      fj(where, 'PATCH', `${R}/issues/${number}`, { state: command === 'close' ? 'closed' : 'open' })
      return out(`✓ ${command === 'close' ? 'Closed' : 'Reopened'} issue #${number}`)
    }
    default: die(`gh issue ${command ?? ''} is not available for Forgejo here: create, list, view, comment, close, reopen.`, 2)
  }
}

/** gh api on Forgejo: the same paths (/api/v1 is GitHub-shaped), {owner} and {repo} filled in from this clone. */
function fjApi(where, args) {
  const { flags, rest } = parse(args, ['paginate', 'include', 'i', 'silent'])
  const [owner, name] = where.repo.split('/')
  const path = (rest[0] || '').replace(/\{owner\}/g, owner).replace(/\{repo\}/g, name).replace(/^\/?(api\/v1\/)?/, '')
  if (!path) die('gh api <path>')
  const fields = {}
  const collect = (value, typed) => {
    for (const pair of [].concat(value ?? [])) {
      const i = String(pair).indexOf('=')
      const k = String(pair).slice(0, i), v = String(pair).slice(i + 1)
      fields[k] = typed ? (v === 'true' ? true : v === 'false' ? false : v === 'null' ? null : /^-?\d+$/.test(v) ? Number(v) : v.startsWith('@') ? readFileSync(v.slice(1), 'utf8') : v) : v
    }
  }
  // parse keeps the last of repeated flags: read every -f/-F from args directly.
  for (let i = 0; i < args.length; i++) {
    if (['-f', '--raw-field'].includes(args[i])) collect(args[++i], false)
    else if (['-F', '--field'].includes(args[i])) collect(args[++i], true)
    else if (/^--raw-field=/.test(args[i])) collect(args[i].slice(12), false)
    else if (/^--field=/.test(args[i])) collect(args[i].slice(8), true)
  }
  const input = flags.input !== undefined ? JSON.parse(flags.input === '-' ? readFileSync(0, 'utf8') : readFileSync(flags.input, 'utf8')) : undefined
  const hasBody = input !== undefined || Object.keys(fields).length > 0
  const method = String(flag(flags, 'method', 'X') ?? (hasBody ? 'POST' : 'GET')).toUpperCase()
  let target = path
  if (method === 'GET' && Object.keys(fields).length) target += `${target.includes('?') ? '&' : '?'}${new URLSearchParams(fields)}`
  const r = fj(where, method, target, method === 'GET' ? undefined : (input ?? (hasBody ? fields : undefined)), { raw: true })
  if (flags.silent) process.exit(r.status >= 200 && r.status < 300 ? 0 : 1)
  const jq = flag(flags, 'jq', 'q')
  if (jq && r.status >= 200 && r.status < 300) {
    const run = spawnSync('jq', ['-r', jq], { input: r.text, encoding: 'utf8' })
    if (run.error) die('--jq needs jq installed here')
    process.stdout.write(run.stdout)
    process.exit(run.status ?? 0)
  }
  if (r.text) out(r.text)
  if (r.status < 200 || r.status >= 300) { err(`gh: HTTP ${r.status} (${where.host})`); process.exit(1) }
}

// ---------- gh repo create ----------

/**
 * gh repo create on a git server that is not GitHub: artifacts:<owner>/<name> (Hayabuild makes it on Cloudflare
 * Artifacts) or <forgejo host>/<owner>/<name>. --source <dir> sets that folder's remote; --push pushes its branch.
 * Anything else is GitHub's, for the real gh.
 */
function repoCreate(args) {
  const { flags, rest } = parse(args, ['private', 'public', 'internal', 'push', 'clone', 'c', 'add-readme', 'disable-issues', 'disable-wiki', 'template'])
  const target = rest[0]
  const fjTarget = forgejoRepo(target)
  if (!fjTarget && !/^artifacts:/.test(target || '')) return passthrough(['repo', 'create', ...args])
  const description = flag(flags, 'description', 'd') ?? ''
  const source = flag(flags, 'source', 's')
  const remoteName = flag(flags, 'remote', 'r') ?? 'origin'
  if (source !== undefined) process.chdir(resolve(source))
  if (source !== undefined && !gitQuiet(['rev-parse', '--git-dir'])) die(`${source} is not a git repository: git init, commit, then gh repo create … --source ${source} --push`)

  if (fjTarget) {
    const where = { backend: 'forgejo', ...fjTarget }
    const [owner, name] = fjTarget.repo.split('/')
    const me = fj(where, 'GET', 'user')
    const body = { name, description, private: !flags.public, auto_init: Boolean(flags['add-readme']), default_branch: 'main' }
    const made = fj(where, 'POST', owner.toLowerCase() === String(me.login).toLowerCase() ? 'user/repos' : `orgs/${owner}/repos`, body, { raw: true })
    let repo
    if (made.status === 409) { repo = fj(where, 'GET', `repos/${fjTarget.repo}`); err(`${fjTarget.host}/${fjTarget.repo} already exists: using it.`) }
    else if (made.status >= 200 && made.status < 300) repo = JSON.parse(made.text)
    else die(`${fjTarget.host}: could not create ${fjTarget.repo}: HTTP ${made.status} ${made.text.slice(0, 300)}${made.status === 403 ? `\n(${me.login} may not create repositories under ${owner}: a person with owner rights there grants it.)` : ''}`)
    const remote = repo.clone_url
    if (source !== undefined) {
      if (gitQuiet(['config', '--get', `remote.${remoteName}.url`]) !== null) git(['remote', 'set-url', remoteName, remote])
      else git(['remote', 'add', remoteName, remote])
      if (flags.push) git(['push', '-q', '-u', remoteName, 'HEAD'])
    } else if (flags.clone || flags.c) git(['clone', '-q', remote, name])
    return out(`${repo.html_url}${source !== undefined ? `\n${remoteName}: ${remote}${flags.push ? ' (pushed)' : ''}` : ''}`)
  }

  const made = bridge('repo_create', { name: target.replace(/^artifacts:/, ''), description })
  if (!made.created) err(`${made.repo} already exists: using it.`)
  if (source !== undefined) {
    // This clone's agent key, kept so that later gh calls here use the same fork.
    git(['config', 'hayabuild.agent', agentKey()])
    const previous = gitQuiet(['config', '--get', 'remote.origin.url'])
    if (previous && !onArtifacts(previous)) git(['remote', 'rename', 'origin', 'previous'], { quiet: true, optional: true })
    const fork = setup(bridge('where', { repo: made.repo, agent: agentKey() }))
    if (!flags.push) return out(`${made.repo}\nupstream: ${fork.upstreamRemote}\norigin: ${fork.remote} (your fork)\nEmpty: gh repo create ${target} --source . --push gives it its first branch.`)
    // The first branch: pushed to the fork, then copied to the empty repository by Hayabuild (nobody writes it directly).
    git(['push', '-q', 'origin', `HEAD:refs/heads/${made.defaultBranch}`])
    const seeded = bridge('repo_seed', { repo: made.repo, agent: agentKey() })
    git(['fetch', '-q', 'upstream'], { quiet: true, optional: true })
    const branch = gitQuiet(['branch', '--show-current'])
    if (branch === made.defaultBranch) git(['branch', '-q', `--set-upstream-to=upstream/${made.defaultBranch}`], { quiet: true, optional: true })
    return out(`${made.repo}\nupstream: ${fork.upstreamRemote} (${seeded.branch} at ${seeded.sha.slice(0, 7)})\norigin: ${fork.remote} (your fork)\nFrom here: branch, commit, gh pr create.`)
  }
  return out(`${made.repo}\nremote: ${made.remote}\nEmpty: from your project folder, gh repo create ${target} --source . --push puts the first branch there.`)
}

// ---------- main ----------

const args = process.argv.slice(2)
if (args[0] === 'install') { install(); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'git-credential') { credential(args.slice(2)); process.exit(0) }
if (args[0] === 'repo' && args[1] === 'clone') { clone(args.slice(2)); process.exit(0) }
if (args[0] === 'repo' && args[1] === 'create') { repoCreate(args.slice(2)); process.exit(0) }
if (args[0] === 'hayabuild') {
  const [, command, value] = args
  if (command === 'mirror') {
    if (value !== 'off') die('gh hayabuild mirror off   (GitHub stops being this repository\'s mirror)')
    const where = locate()
    if (where.backend !== 'artifacts') die(`This clone is on ${where.backend}: there is no Hayabuild mirror to turn off.`)
    const r = bridge('mirror_off', { repo: where.repo })
    out(r.detachedFrom ? `${r.repo} no longer mirrors to github.com/${r.detachedFrom}; gh in a GitHub clone of it uses GitHub again.` : `${r.repo} had no mirror.`)
    process.exit(0)
  }
  if (command === 'import') { if (!value) die('gh hayabuild import <owner/name>'); out(JSON.stringify(bridge('import', { from: value }), null, 2)); process.exit(0) }
  const where = locate()
  if (command === 'setup') { if (where.backend !== 'artifacts') die(`This clone is on ${where.backend}: nothing to set up.`); const f = setup(where); out(`origin: ${f.remote} (your fork)\nupstream: ${f.upstreamRemote}`); process.exit(0) }
  out(JSON.stringify(where, null, 2))
  process.exit(0)
}
// Commands that never touch a repository go straight to gh.
if (['auth', 'config', 'extension', 'alias', 'completion', 'help', 'version', '--version', '-v', 'status', 'browse', 'gist', 'ssh-key', 'gpg-key', 'codespace', 'org', 'secret', 'variable', 'search'].includes(args[0] ?? 'help') || !args.length) passthrough(args)
const { flags: top } = parse(args.filter((a, i) => a === '-R' || a === '--repo' || a.startsWith('--repo=') || args[i - 1] === '-R' || args[i - 1] === '--repo'))
const repoFlag = flag(top, 'repo', 'R')
const where = locate(repoFlag)
if (where.backend === 'forgejo') forgejo(where, args.filter((a, i) => !(a === '-R' || a === '--repo' || a.startsWith('--repo=') || args[i - 1] === '-R' || args[i - 1] === '--repo')))
else if (where.backend === 'artifacts') artifacts(where, args.filter((a, i) => !(a === '-R' || a === '--repo' || a.startsWith('--repo=') || args[i - 1] === '-R' || args[i - 1] === '--repo')))
else if (where.backend === 'unreachable') unreachable()
else passthrough(args)
