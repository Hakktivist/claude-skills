#!/usr/bin/env node
// Runs one Codex adversarial review with a pinned model and reasoning effort.
//
//   run --base-path P --handoff H --model M --effort E [--scope S] [--base REF] < focus
//       First call starts Codex detached, then waits. Later calls with the same --base-path
//       re-attach to that run instead of starting another. Prints one of:
//         BCR_PENDING          still working, run the same command again
//         BCR_EXIT=0 + JSON    finished
//         BCR_EXIT=<n> + why   Codex failed
//         BCR_ERROR: <why>     never started; do not retry
//   watch DIR
//       Follows every review under DIR and prints a line as each one reports something.
//
// Why not the codex plugin's own `adversarial-review` command: it has no effort flag, so reviews ran
// at whatever ~/.codex/config.toml said that day. The prompt, diff collection and output schema
// still come from the installed plugin, so only the model and effort differ from it.
//
// Why detached: a foreground Bash call is capped at 10 minutes and the cap kills Codex mid-review,
// and a schema-bound subagent that backgrounds its work is torn down before Codex finishes.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const WAIT_MS = Number(process.env.BCR_WAIT_MS || 500_000)            // under the runner's 540s Bash timeout
const LIMIT_MS = Number(process.env.BCR_LIMIT_MS || 45 * 60_000)     // under the runner's give-up point
const SELF = fileURLToPath(import.meta.url)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const filesFor = base => ({
  started: `${base}.started`, done: `${base}.done`, out: `${base}.out.json`,
  events: `${base}.events.jsonl`, err: `${base}.err`, focus: `${base}.focus`,
})

// Newest installed version first, then whatever copy the marketplace checkout has.
function findPlugin() {
  if (process.env.BCR_CODEX_PLUGIN_ROOT) return process.env.BCR_CODEX_PLUGIN_ROOT
  const plugins = join(homedir(), '.claude', 'plugins')
  const usable = root => existsSync(join(root, 'scripts', 'lib', 'git.mjs')) && existsSync(join(root, 'prompts', 'adversarial-review.md'))
  const cache = join(plugins, 'cache', 'openai-codex', 'codex')
  const versions = existsSync(cache)
    ? readdirSync(cache).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })).map(v => join(cache, v)) : []
  return [...versions, join(plugins, 'marketplaces', 'openai-codex', 'plugins', 'codex')].find(usable)
}

const size = path => (existsSync(path) ? statSync(path).size : 0)
const alive = pid => { if (!(pid > 0)) return false; try { process.kill(pid, 0); return true } catch { return false } }
const fail = why => { console.log(`BCR_ERROR: ${why}`); process.exit(9) }

async function run(o) {
  if (!o['base-path'] || !o.handoff || !o.model || !o.effort) fail('run needs --base-path, --handoff, --model and --effort')
  const f = filesFor(o['base-path'])
  if (!existsSync(f.started)) {
    if (!findPlugin()) fail('codex plugin not installed')
    if (!size(o.handoff)) fail(`handoff missing or empty at ${o.handoff}`)
    mkdirSync(dirname(f.started), { recursive: true })
    writeFileSync(f.started, '', { flag: 'wx' })
    writeFileSync(f.focus, readFileSync(0, 'utf8'))
    const child = spawn(process.execPath, [SELF, 'worker', ...process.argv.slice(3)], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})  // no pid, which reads as dead below
    child.unref()
    writeFileSync(f.started, String(child.pid))
  }
  const pid = Number(readFileSync(f.started, 'utf8'))
  const deadline = Date.now() + WAIT_MS
  while (!existsSync(f.done) && Date.now() < deadline) {
    // Without this, a review that died would look like a slow one until the runner gave up on it.
    if (!alive(pid)) {
      await sleep(200)  // it may have finished between the two checks
      if (!existsSync(f.done)) return console.log(`BCR_EXIT=71\nBCR_STDERR:\nthe review process died before finishing\n${failureText(f)}`)
      break
    }
    await sleep(Math.min(1000, WAIT_MS))
  }
  if (!existsSync(f.done)) return console.log('BCR_PENDING')
  const code = readFileSync(f.done, 'utf8').trim()
  console.log(`BCR_EXIT=${code}`)
  if (code === '0') console.log(readFileSync(f.out, 'utf8'))
  else console.log(`BCR_STDERR:\n${failureText(f)}`)
}

// Codex reports a refused model or an API error as an event, not on stderr.
function failureText(f) {
  const events = existsSync(f.events) ? readFileSync(f.events, 'utf8').split('\n').map(describe).filter(e => e?.bad).map(e => e.text) : []
  const err = existsSync(f.err) ? readFileSync(f.err, 'utf8').trim().split('\n').slice(-20) : []
  return [...events, ...err].join('\n')
}

async function worker(o) {
  const f = filesFor(o['base-path'])
  const finish = (code, why) => {
    if (why) writeFileSync(f.err, `${why}\n`, { flag: 'a' })
    writeFileSync(`${f.done}.tmp`, String(code))
    renameSync(`${f.done}.tmp`, f.done)  // the waiting call must never see it half-written
  }
  try {
    const plugin = findPlugin()
    const lib = name => import(pathToFileURL(join(plugin, 'scripts', 'lib', name)).href)
    const { collectReviewContext, resolveReviewTarget } = await lib('git.mjs')
    const { interpolateTemplate, loadPromptTemplate } = await lib('prompts.mjs')
    const context = collectReviewContext(process.cwd(), resolveReviewTarget(process.cwd(), { base: o.base, scope: o.scope }))
    const prompt = interpolateTemplate(loadPromptTemplate(plugin, 'adversarial-review'), {
      REVIEW_KIND: 'Adversarial Review',
      TARGET_LABEL: context.target.label,
      USER_FOCUS: readFileSync(f.focus, 'utf8') + readFileSync(o.handoff, 'utf8'),
      REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
      REVIEW_INPUT: context.content,
    })

    const codex = spawn('codex', [
      'exec', '--ephemeral', '--json', '-s', 'read-only', '-C', context.repoRoot,
      '-m', o.model, '-c', `model_reasoning_effort="${o.effort}"`, '-c', 'approval_policy="never"',
      '--output-schema', join(plugin, 'schemas', 'review-output.schema.json'), '-o', f.out, '-',
    ], { detached: true, stdio: ['pipe', openSync(f.events, 'a'), openSync(f.err, 'a')] })
    codex.stdin.on('error', () => {})  // Codex died before reading; its exit code says why
    codex.stdin.end(prompt)

    let hung = false
    const timer = setTimeout(() => {
      hung = true
      try { process.kill(-codex.pid, 'SIGKILL') } catch {}  // already gone
    }, LIMIT_MS)
    const code = await new Promise((resolve, reject) => { codex.on('error', reject); codex.on('close', resolve) })
      .finally(() => clearTimeout(timer))
    if (hung) return finish(124, `codex was stopped after ${Math.round(LIMIT_MS / 60_000)} minutes`)
    if (code !== 0) return finish(code ?? 1)
    try { JSON.parse(readFileSync(f.out, 'utf8')) } catch { return finish(65, 'codex exited 0 but returned no valid JSON') }
    finish(0)
  } catch (e) {
    finish(70, e.message)
  }
}

// One Codex event line -> { text, bad } worth showing, or null.
function describe(line) {
  let e
  try { e = JSON.parse(line) } catch { return null }
  const short = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, 200)
  if (e.type === 'turn.failed' || e.type === 'error') return { text: `FAILED: ${short(e.error?.message ?? e.message)}`, bad: true }
  if (e.type !== 'item.completed' || e.item?.type !== 'agent_message') return null
  try {
    const review = JSON.parse(e.item.text)
    return { text: short(`${review.verdict}, ${review.findings.length} finding(s): ${review.summary}`) }
  } catch { return { text: `» ${short(e.item.text)}` } }
}

async function watch(dir) {
  const read = new Map()
  const reported = new Set()
  for (;;) {
    for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
      const tag = name.replace(/\..*$/, '')
      const path = join(dir, name)
      if (name.endsWith('.events.jsonl')) {
        const text = readFileSync(path, 'utf8')
        const end = text.lastIndexOf('\n') + 1  // leave a half-written line for the next pass
        for (const line of text.slice(read.get(name) || 0, end).split('\n')) {
          const event = describe(line)
          if (event) console.log(`[${tag}] ${event.text}`)
        }
        read.set(name, end)
      } else if (name.endsWith('.done') && !reported.has(name)) {
        reported.add(name)
        const code = readFileSync(path, 'utf8').trim()
        if (code !== '0') console.log(`[${tag}] FAILED: codex exited ${code}`)
      }
    }
    if (process.env.BCR_WATCH_ONCE) return
    await sleep(10_000)
  }
}

const [command, ...rest] = process.argv.slice(2)
const text = { type: 'string' }
if (command === 'watch' && rest[0]) await watch(rest[0])
else if (command === 'run' || command === 'worker') {
  const { values } = parseArgs({ args: rest, options: { 'base-path': text, handoff: text, model: text, effort: text, scope: { ...text, default: 'working-tree' }, base: text } })
  await (command === 'run' ? run(values) : worker(values))
} else {
  console.log(`usage: ${basename(SELF)} run --base-path P --handoff H --model M --effort E [--scope S] [--base REF] < focus\n       ${basename(SELF)} watch DIR`)
  process.exit(2)
}
