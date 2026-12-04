#!/usr/bin/env node
/**
 * Hayabuild's `gh`: the GitHub CLI for every git server Hayabuild runs, so an agent works the same way everywhere.
 *
 * A repository on GitHub goes straight to the real `gh`, untouched. A repository Hayabuild hosts the pull requests of
 * (Cloudflare Artifacts) is answered by Hayabuild through this plugin's bridge (the gh_bridge tool): each agent works
 * in its own fork, `gh pr create` opens a pull request from it, `gh pr merge` puts it in Hayabuild's merge queue,
 * which lands it on the default branch once its checks are green and another agent or a person approved it.
 *
 *   node gh.mjs install          put `gh` first on PATH (~/.local/bin/gh), keeping the real one behind it
 *   gh <command> ...             as usual
 *   gh hayabuild where           which backend this clone is on, and its fork
 *   gh hayabuild setup           make this clone (e.g. a GitHub clone of a repository that moved) use its own fork
 *   gh hayabuild import <owner/name>   move a GitHub repository onto Artifacts (GitHub stays its one-way mirror)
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

const credentialHelper = (agent) => `!node "${SELF}" auth git-credential --agent ${agent}`
const remoteBase = (remote) => { const u = new URL(remote); return `${u.origin}${u.pathname.replace(/\/[^/]*$/, '')}` }

/** Which backend the clone in `cwd` (or `-R repo`) is on: cached in git config hayabuild.backend once known. */
function locate(repoFlag) {
  const inGit = Boolean(gitQuiet(['rev-parse', '--git-dir']))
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
    return out(`${repo}\nremote: ${where.upstreamRemote}\ndefault branch: ${where.defaultBranch}${where.mirror ? `\nmirrored (one way) to github.com/${where.mirror}` : ''}${where.fork ? `\nyour fork: ${where.fork.remote}` : ''}`)
  }
  if (group === 'repo' && command === 'fork') { const f = setup(where); return out(`Your fork: ${f.remote} (origin); upstream: ${f.upstreamRemote}.`) }
  if (group === 'repo' && command === 'sync') { git(['fetch', 'upstream']); return out(`Fetched upstream. Bring your branch up to date: git rebase upstream/${where.defaultBranch}`) }
  if (group !== 'pr') return unsupported(args)

  if (!gitQuiet(['config', '--get', 'hayabuild.agent']) || !where.fork) setup(where)
  const agent = agentKey()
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
      const local = c.author === agent ? c.branch : `pr-${c.number}`
      git(['fetch', '-q', forkRemote, `+refs/heads/${c.branch}:refs/heads/${local}`])
      git(['switch', '-q', local])
      return out(`Switched to branch '${local}' (#${c.number} at ${c.head.slice(0, 7)})`)
    }
    default: return unsupported(args)
  }
}

function unsupported(args) {
  die(`gh ${args.slice(0, 2).join(' ')} is not available on this repository: it lives on Cloudflare Artifacts, where Hayabuild keeps the pull requests (gh pr create/list/view/diff/checks/comment/review/merge/close/reopen/ready/edit/checkout, gh repo view/fork/sync). Checks run through Hayabuild (hayabuild.json); there are no issues, Actions or releases here.`, 2)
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

// ---------- main ----------

const args = process.argv.slice(2)
if (args[0] === 'install') { install(); process.exit(0) }
if (args[0] === 'auth' && args[1] === 'git-credential') { credential(args.slice(2)); process.exit(0) }
if (args[0] === 'repo' && args[1] === 'clone') { clone(args.slice(2)); process.exit(0) }
if (args[0] === 'hayabuild') {
  const [, command, value] = args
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
if (where.backend === 'artifacts') artifacts(where, args.filter((a, i) => !(a === '-R' || a === '--repo' || a.startsWith('--repo=') || args[i - 1] === '-R' || args[i - 1] === '--repo')))
else if (where.backend === 'unreachable') unreachable()
else passthrough(args)
