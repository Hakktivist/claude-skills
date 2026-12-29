// Runs codex-review.mjs against a fake `codex` and a stub plugin. No model calls.
//   node skills/build-and-codex-review/tests/codex-review.test.mjs
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT = fileURLToPath(new URL('../codex-review.mjs', import.meta.url))
const root = mkdtempSync(join(tmpdir(), 'codex-review-test.'))
const bin = join(root, 'bin')
const plugin = join(root, 'plugin')
for (const d of [bin, join(plugin, 'scripts/lib'), join(plugin, 'prompts'), join(plugin, 'schemas')]) mkdirSync(d, { recursive: true })
writeFileSync(join(plugin, 'scripts/lib/git.mjs'), `
export const resolveReviewTarget = (cwd, o) => ({ label: 'target ' + (o.base || o.scope) })
export const collectReviewContext = (cwd, target) => ({ repoRoot: cwd, target, collectionGuidance: 'GUIDE', content: 'DIFF' })`)
writeFileSync(join(plugin, 'scripts/lib/prompts.mjs'), `
import fs from 'node:fs'
export const loadPromptTemplate = (dir, name) => fs.readFileSync(dir + '/prompts/' + name + '.md', 'utf8')
export const interpolateTemplate = (t, v) => t.replace(/\\{\\{([A-Z_]+)\\}\\}/g, (_, k) => v[k])`)
writeFileSync(join(plugin, 'prompts/adversarial-review.md'), '{{TARGET_LABEL}}|{{REVIEW_COLLECTION_GUIDANCE}}|{{REVIEW_INPUT}}|{{USER_FOCUS}}')
writeFileSync(join(plugin, 'schemas/review-output.schema.json'), '{}')
writeFileSync(join(plugin, 'package.json'), '{"type":"module"}')

// Records its arguments and stdin, then behaves as FAKE says.
writeFileSync(join(bin, 'codex'), `#!/bin/sh
echo run >> "$LOG/launches"
echo $$ > "$LOG/pid"
printf '%s\\n' "$@" > "$LOG/args"
cat > "$LOG/stdin"
while [ $# -gt 0 ]; do [ "$1" = -o ] && OUT=$2; shift; done
case "$FAKE" in
  slow) sleep 2 ;;
  hang) sleep 60 ;;
  refuse) echo '{"type":"turn.failed","error":{"message":"model not supported"}}'; echo "boring stderr" >&2; exit 1 ;;
  garbage) echo 'not json' > "$OUT"; exit 0 ;;
esac
echo '{"type":"item.completed","item":{"type":"agent_message","text":"Looking at the lock"}}'
echo '{"type":"item.completed","item":{"type":"agent_message","text":"{\\"verdict\\":\\"approve\\",\\"summary\\":\\"fine\\",\\"findings\\":[]}"}}'
echo '{"verdict":"approve","summary":"fine","findings":[]}' > "$OUT"
`)
chmodSync(join(bin, 'codex'), 0o755)

let n = 0
function setup(fake = '') {
  const dir = join(root, `case${++n}`)
  mkdirSync(dir)
  writeFileSync(join(dir, 'HANDOFF.md'), '# the handoff')
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, BCR_CODEX_PLUGIN_ROOT: plugin, LOG: dir, FAKE: fake }
  const call = ({ base = 'lens1-r1', focus = "FOCUS: it's $HOME", handoff = join(dir, 'HANDOFF.md'), extra = [], env: more = {} } = {}) =>
    spawnSync(process.execPath, [SCRIPT, 'run', '--base-path', join(dir, 'p', base), '--handoff', handoff, '--model', 'gpt-x', '--effort', 'high', ...extra],
      { input: focus, encoding: 'utf8', cwd: dir, env: { ...env, ...more } })
  const read = f => readFileSync(join(dir, f), 'utf8')
  return { dir, call, read, env, launches: () => (existsSync(join(dir, 'launches')) ? read('launches').trim().split('\n').length : 0) }
}

const tests = []
const test = (name, fn) => tests.push([name, fn])

test('passes the pinned model, effort and a read-only sandbox, and prints the review', () => {
  const t = setup()
  const { stdout } = t.call()
  assert.match(stdout, /^BCR_EXIT=0\n/)
  assert.equal(JSON.parse(stdout.replace(/^.*\n/, '')).verdict, 'approve')
  const args = t.read('args')
  assert.match(args, /^-m\ngpt-x$/m)
  assert.match(args, /^model_reasoning_effort="high"$/m)
  assert.match(args, /^-s\nread-only$/m)
  assert.match(args, /^--ephemeral$/m)
})

test('focus and handoff reach codex literally, inside the plugin prompt', () => {
  const t = setup()
  t.call({ extra: ['--base', 'main'] })
  assert.equal(t.read('stdin'), "target main|GUIDE|DIFF|FOCUS: it's $HOME# the handoff")
})

test('a second call re-attaches to the running review instead of paying for another', () => {
  const t = setup('slow')
  assert.equal(t.call({ env: { BCR_WAIT_MS: '300' } }).stdout.trim(), 'BCR_PENDING')
  assert.match(t.call().stdout, /^BCR_EXIT=0\n/)
  assert.match(t.call().stdout, /^BCR_EXIT=0\n/)
  assert.equal(t.launches(), 1)
})

test('a new round starts a new review', () => {
  const t = setup()
  t.call({ base: 'lens1-r1' })
  t.call({ base: 'lens1-r2' })
  assert.equal(t.launches(), 2)
})

test('a refused model is an error that says why', () => {
  const { stdout } = setup('refuse').call()
  assert.match(stdout, /^BCR_EXIT=1\n/)
  assert.match(stdout, /model not supported/)
  assert.match(stdout, /boring stderr/)
})

test('output that is not JSON is an error, not a clean review', () => {
  assert.match(setup('garbage').call().stdout, /^BCR_EXIT=65\n[^]*no valid JSON/)
})

test('a hung codex is stopped and reported', () => {
  const t = setup('hang')
  const { stdout } = t.call({ env: { BCR_LIMIT_MS: '500' } })
  assert.match(stdout, /^BCR_EXIT=124\n/)
})

test('a missing codex binary is reported, and leaves nothing running', () => {
  const t = setup()
  assert.match(t.call({ env: { PATH: '/nonexistent' } }).stdout, /^BCR_EXIT=70\n[^]*ENOENT/)
  spawnSync('sleep', ['0.5'])
  assert.throws(() => process.kill(Number(t.read('p/lens1-r1.started')), 0), /ESRCH/)
})

test('a review whose process died is an error, not a slow review', () => {
  const t = setup('hang')
  assert.equal(t.call({ env: { BCR_WAIT_MS: '300' } }).stdout.trim(), 'BCR_PENDING')
  process.kill(Number(t.read('p/lens1-r1.started')), 'SIGKILL')
  assert.match(t.call().stdout, /^BCR_EXIT=71\n[^]*died before finishing/)
  process.kill(-Number(t.read('pid')), 'SIGKILL')  // codex leads its own group, so this is only ours
})

test('a start that was cut off before launching is an error, not a slow review', () => {
  const t = setup()
  mkdirSync(join(t.dir, 'p'))
  writeFileSync(join(t.dir, 'p/lens1-r1.started'), '')
  assert.match(t.call().stdout, /^BCR_EXIT=71\n/)
})

test('a missing handoff or plugin never starts a blind review', () => {
  const t = setup()
  assert.match(t.call({ handoff: join(t.dir, 'nope.md') }).stdout, /^BCR_ERROR: handoff missing/)
  assert.match(t.call({ env: { BCR_CODEX_PLUGIN_ROOT: '', HOME: t.dir } }).stdout, /^BCR_ERROR: codex plugin not installed/)
  assert.equal(t.launches(), 0)
})

test('watch labels each lens and shows progress, the verdict and failures', () => {
  const good = setup()
  good.call({ base: 'lens2-r1' })
  const watch = t => spawnSync(process.execPath, [SCRIPT, 'watch', join(t.dir, 'p')], { encoding: 'utf8', env: { ...t.env, BCR_WATCH_ONCE: '1' } }).stdout
  assert.equal(watch(good), '[lens2-r1] » Looking at the lock\n[lens2-r1] approve, 0 finding(s): fine\n')
  const bad = setup('refuse')
  bad.call()
  assert.match(watch(bad), /\[lens1-r1\] FAILED: codex exited 1\n\[lens1-r1\] FAILED: model not supported/)
})

let failed = 0
for (const [name, fn] of tests) {
  try { fn(); console.log(`ok   ${name}`) } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split('\n').slice(0, 4).join('\n     ')}`) }
}
console.log(`${tests.length - failed} of ${tests.length} passed`)
process.exit(failed ? 1 : 0)
