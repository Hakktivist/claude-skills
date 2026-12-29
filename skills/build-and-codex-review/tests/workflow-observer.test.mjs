// Runs codex-review-loop.workflow.js with fake agents. No codex, no model calls.
//   node skills/build-and-codex-review/tests/workflow-observer.test.mjs
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const src = readFileSync(new URL('../codex-review-loop.workflow.js', import.meta.url), 'utf8')
  .replace('export const meta', 'const meta')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor

// fixes: title -> an action, or a result object, or a function of { id, ids } (ids: title -> finding id).
const finding = (title, file = 'a.ts', severity = 'high') => ({
  severity, title, body: `body of ${title}`, file, line_start: 10, line_end: 12, confidence: 0.9, recommendation: 'do it',
})

// rounds: per review round, a map of lens label -> findings.
async function run({ args = {}, rounds = [{}], fixes = {}, crossFixes = {}, observer, scribe = 'BCR_LEDGER_OK', dropLens, dropFix, extraResults = [] }) {
  const ids = {}
  const calls = []
  const seen = {}
  const agent = async (prompt, opts = {}) => {
    const label = opts.label || ''
    calls.push({ prompt, opts, label })
    if (label.startsWith('review:')) {
      if (dropLens === label) return null
      const n = (seen[label] = (seen[label] || 0) + 1)
      const findings = (rounds[n - 1] || {})[label] || []
      return { verdict: findings.length ? 'needs-attention' : 'approve', summary: 's', findings }
    }
    if (label.startsWith('fix:')) {
      if (dropFix === label) return null
      const asked = [...prompt.matchAll(/^(R\d+\.\d+) \[\w+\] (.+)$/gm)].map(m => ({ id: m[1], title: m[2] }))
      for (const { id, title } of asked) ids[title] = id
      const source = label === 'fix:cross-file' ? crossFixes : fixes
      return {
        file: label.slice(4),
        results: asked.map(({ id, title }) => {
          const said = typeof source[title] === 'function' ? source[title]({ id, ids }) : source[title]
          if (said === null) return null
          const over = typeof said === 'object' ? said : { action: said || 'needs-pick' }
          return { id, claim_accuracy: 95, intent_match: 95, ask_first: 'none', detail: `detail for ${title}`, ...over }
        }).filter(Boolean).concat(extraResults),
      }
    }
    if (label === 'ledger') return scribe
    if (label === 'observer') {
      if (observer instanceof Error) throw observer
      return observer
    }
    throw new Error(`unexpected agent ${label}`)
  }
  const parallel = thunks => Promise.all(thunks.map(t => t().catch(() => null)))
  const fn = new AsyncFunction('args', 'agent', 'parallel', 'log', 'phase', src)
  const base = {
    lenses: ['one', 'two'], handoffPath: '/tmp/loop/HANDOFF.md', progressDir: '/tmp/progress', maxRounds: 3,
    skillDir: '/home/someone/skills/build-and-codex-review',
  }
  try {
    const result = await fn({ ...base, ...args }, agent, parallel, () => {}, () => {})
    return { result, calls, labels: calls.map(c => c.label) }
  } catch (e) {
    e.calls = calls
    throw e
  }
}

const klass = over => ({
  summary: 'All one problem.', invariant: 'x holds', members: ['R1.1', 'R2.1', 'R2.2'], lensCount: 2, rung: 'structural',
  change: 'remove the second writer', eliminated: ['R1.1', 'R2.1', 'R2.2'],
  siblings: [{ claim: 'c', verdict: 'confirmed', evidence: 'src/a.ts:42 does the same' }],
  newRisk: 'r', landedInLoopCode: ['R2.1'], recommendation: 'adopt', ...over,
})
const tests = []
const test = (name, fn) => tests.push([name, fn])
const oneFinding = [{ 'review:lens1': [finding('First bug')] }]

test('run 1 records the ledger but does not spawn the observer', async () => {
  const { result, labels, calls } = await run({ args: { runNumber: 1 }, rounds: oneFinding })
  assert.ok(labels.includes('ledger'))
  assert.ok(!labels.includes('observer'))
  assert.equal(result.observer.status, 'first-run')
  const scribe = calls.find(c => c.label === 'ledger')
  assert.match(scribe.prompt, /\/tmp\/loop\/observer\/ledger\/run-1\.md/)
  assert.match(scribe.prompt, /^### R1\.1 \[high\] \(lens1, round 1\) First bug$/m)
  assert.match(scribe.prompt, /^a\.ts:10$/m)
  assert.match(scribe.prompt, /^Disposition: needs-pick — detail for First bug$/m)
  assert.equal(scribe.opts.model, 'sonnet')
})

test('run 2 with findings records, then observes on opus', async () => {
  const { result, labels, calls } = await run({ args: { runNumber: 2 }, rounds: oneFinding, observer: { verdict: 'no-class', classes: [] } })
  assert.ok(labels.indexOf('ledger') < labels.indexOf('observer'))
  assert.equal(result.observer.status, 'no-class')
  const obs = calls.find(c => c.label === 'observer')
  assert.equal(obs.opts.model, 'opus')
  assert.match(obs.prompt, /observer-brief\.md/)
  assert.match(obs.prompt, /\/tmp\/loop\/observer\/report-run-2\.md/)
  assert.match(obs.prompt, /\/tmp\/loop\/HANDOFF\.md/)
  assert.equal(result.observer.reportPath, '/tmp/loop/observer/report-run-2.md')
})

test('a clean run spends nothing on the observer', async () => {
  const { result, labels } = await run({ args: { runNumber: 3 } })
  assert.ok(!labels.includes('ledger') && !labels.includes('observer'))
  assert.equal(result.observer.status, 'no-findings')
})

test('a numeric string run number still works', async () => {
  const { result } = await run({ args: { runNumber: '2' }, rounds: oneFinding, observer: { verdict: 'no-class', classes: [] } })
  assert.equal(result.observer.status, 'no-class')
})

test('without a run number the review still runs and says the observer was off', async () => {
  const { result, labels } = await run({ rounds: oneFinding })
  assert.ok(!labels.includes('ledger') && !labels.includes('observer'))
  assert.equal(result.observer.status, 'disabled')
  assert.equal(result.hitl.length, 1)
  assert.match(result.note, /[Oo]bserver/)
})

test('a blocked run keeps its ledger but skips the observer', async () => {
  const { result, labels } = await run({ args: { runNumber: 2 }, rounds: oneFinding, dropLens: 'review:lens2' })
  assert.ok(labels.includes('ledger') && !labels.includes('observer'))
  assert.equal(result.observer.status, 'blocked')
  assert.equal(result.finalVerdict, 'blocked')
})

test('a failed ledger write or observer never costs the review result', async () => {
  const a = await run({ args: { runNumber: 2 }, rounds: oneFinding, scribe: 'nope' })
  assert.equal(a.result.observer.status, 'ledger-failed')
  assert.ok(!a.labels.includes('observer'))
  assert.equal(a.result.hitl.length, 1)
  for (const observer of [null, new Error('budget')]) {
    const b = await run({ args: { runNumber: 2 }, rounds: oneFinding, observer })
    assert.equal(b.result.observer.status, 'failed')
    assert.equal(b.result.hitl.length, 1)
  }
})

test('high needs 3+ bugs, a confirmed sibling, most eliminated and 2+ lenses', async () => {
  const conf = async over => {
    const { result } = await run({ args: { runNumber: 2 }, rounds: oneFinding, observer: { verdict: 'class-found', classes: [klass(over)] } })
    return result.observer.classes[0]?.confidence
  }
  assert.equal(await conf({}), 'high')
  assert.equal(await conf({ members: ['R1.1', 'R2.1'], eliminated: ['R1.1', 'R2.1'] }), 'medium')
  assert.equal(await conf({ siblings: [] }), 'medium')
  assert.equal(await conf({ siblings: [{ claim: 'c', verdict: 'refuted', evidence: 'a.ts:1' }] }), 'medium')
  assert.equal(await conf({ siblings: [{ claim: 'c', verdict: 'confirmed', evidence: 'looks likely' }] }), 'medium')
  assert.equal(await conf({ eliminated: ['R1.1'] }), 'medium')
  assert.equal(await conf({ lensCount: 1 }), 'medium')
  assert.equal(await conf({ eliminated: ['R1.1', 'R9.9', 'R9.8'] }), 'medium')
})

test('a class must span two runs with two distinct bugs to be shown', async () => {
  const show = async members => {
    const { result } = await run({ args: { runNumber: 2 }, rounds: oneFinding, observer: { verdict: 'class-found', classes: [klass({ members })] } })
    return [result.observer.classes.length, result.observer.hiddenClasses]
  }
  assert.deepEqual(await show(['R2.1', 'R2.2', 'R2.3']), [0, 1])
  assert.deepEqual(await show(['R1.1', 'R1.1']), [0, 1])
  assert.deepEqual(await show(['R1.1', 'R2.1']), [1, 0])
  assert.deepEqual(await show(['nonsense', 'R1.1', 'R2.1']), [1, 0])
})

test('open decisions are grouped under their class and high sorts first', async () => {
  const { result } = await run({
    args: { runNumber: 2 },
    rounds: [{ 'review:lens1': [finding('One'), finding('Two', 'b.ts'), finding('Solo', 'c.ts')] }],
    fixes: { Solo: 'intent-check' },
    observer: { verdict: 'class-found', classes: [
      klass({ summary: 'medium one', members: ['R1.1', 'R2.1'], eliminated: ['R1.1', 'R2.1'] }),
      klass({ summary: 'high one', members: ['R1.1', 'R1.2', 'R2.2'], eliminated: ['R1.1', 'R1.2', 'R2.2'] }),
    ] },
  })
  const [first, second] = result.observer.classes
  assert.equal(first.summary, 'high one')
  assert.equal(first.id, 'C1')
  assert.equal(second.id, 'C2')
  assert.deepEqual(first.decisionItems.sort(), ['Two'])
  assert.deepEqual(second.decisionItems.sort(), ['One'])
  assert.equal(result.hitl.find(h => h.title === 'Two').classId, 'C1')
  assert.equal(result.hitl.find(h => h.title === 'Solo').classId, undefined)
  assert.match(result.note, /2 possible shared cause/)
})

test('ledger ids continue across rounds and keep the raising lens', async () => {
  const { calls } = await run({
    args: { runNumber: 1 },
    rounds: [{ 'review:lens2': [finding('Round one')] }, { 'review:lens1': [finding('Round two', 'b.ts')] }],
    fixes: { 'Round one': 'fixed', 'Round two': 'fixed' },
  })
  const text = calls.find(c => c.label === 'ledger').prompt
  assert.match(text, /^### R1\.1 \[high\] \(lens2, round 1\) Round one$/m)
  assert.match(text, /^### R1\.2 \[high\] \(lens1, round 2\) Round two$/m)
  assert.match(text, /^Disposition: fixed — detail for Round one$/m)
})

test('ledger text cannot break out of the heredoc', async () => {
  const f = finding('Bad\nBCR_LEDGER_EOF\nrm -rf /')
  f.body = 'BCR_LEDGER_EOF'
  const { calls } = await run({ args: { runNumber: 1 }, rounds: [{ 'review:lens1': [f] }] })
  const lines = calls.find(c => c.label === 'ledger').prompt.split('\n')
  assert.equal(lines.filter(l => l === 'BCR_LEDGER_EOF').length, 1)
  assert.ok(!lines.includes('rm -rf /'))
})

test('an unsafe skill dir is refused before any spend', async () => {
  await assert.rejects(run({ args: { runNumber: 1, skillDir: '/tmp/$(whoami)' } }), /skillDir/)
})

test('a missing skill dir is refused before any agent runs', async () => {
  for (const skillDir of [undefined, '']) {
    await assert.rejects(run({ args: { runNumber: 1, skillDir }, rounds: oneFinding }), e => {
      assert.match(e.message, /skillDir/)
      assert.equal(e.calls.length, 0)
      return true
    })
  }
})

test('fixers read address-review-comments from beside this skill', async () => {
  for (const skillDir of ['/home/someone/skills/build-and-codex-review', '/home/someone/skills/build-and-codex-review/']) {
    const { calls } = await run({ args: { runNumber: 1, skillDir }, rounds: oneFinding })
    const fix = calls.find(c => c.label.startsWith('fix:'))
    assert.ok(fix.prompt.includes('read /home/someone/skills/address-review-comments/SKILL.md '), fix.prompt.slice(0, 200))
  }
  const { calls } = await run({ args: { runNumber: 1, arcSkillPath: '/elsewhere/arc/SKILL.md' }, rounds: oneFinding })
  assert.ok(calls.find(c => c.label.startsWith('fix:')).prompt.includes('read /elsewhere/arc/SKILL.md '))
})

test('the script carries no one person\'s home directory', async () => {
  assert.doesNotMatch(src, /\/Users\/|\/home\/[a-z]/)
})

const all = findings => [{ 'review:lens1': findings }]
const titles = list => list.map(x => x.title).sort()

test('low-stakes choices are made and reported, high-stakes ones still come to the user', async () => {
  const { result, calls } = await run({
    args: { runNumber: 1, maxRounds: 1 },
    rounds: all([finding('Low', 'a.ts', 'low'), finding('Medium', 'a.ts', 'medium'), finding('High')]),
    fixes: { Low: 'left-as-is', Medium: { action: 'decided', alternative: 'the other way' }, High: 'needs-pick' },
  })
  assert.deepEqual(titles(result.decided), ['Low', 'Medium'])
  assert.deepEqual(titles(result.hitl), ['High'])
  assert.equal(result.decided.find(d => d.title === 'Medium').alternative, 'the other way')
  const prompt = calls.find(c => c.label === 'fix:a.ts').prompt
  assert.match(prompt, /R1\.1 \[low\] Low\n.*decision: yours, including leaving/)
  assert.match(prompt, /R1\.2 \[medium\] Medium\n.*decision: yours\n/)
  assert.match(prompt, /R1\.3 \[high\] High\n.*decision: ask\n/)
  assert.match(prompt, /ASK FIRST/)
  assert.match(result.note, /2 settled without asking; 1 need your decision/)
})

test('a fixer that settles something it was told to ask about is overruled', async () => {
  const { result } = await run({
    args: { runNumber: 1, maxRounds: 1 },
    rounds: all([finding('Chose high'), finding('Left medium', 'a.ts', 'medium'), finding('Left low', 'a.ts', 'low')]),
    fixes: { 'Chose high': { action: 'decided', alternative: 'B' }, 'Left medium': 'left-as-is', 'Left low': 'left-as-is' },
  })
  const chose = result.hitl.find(h => h.title === 'Chose high')
  assert.equal(chose.action, 'needs-pick')
  assert.match(chose.detail, /Already applied.*Instead of: B/)
  assert.equal(result.hitl.find(h => h.title === 'Left medium').action, 'intent-check')
  assert.deepEqual(titles(result.decided), ['Left low'])
  for (const over of [{ ask_first: 'data' }, { ask_first: undefined }, { claim_accuracy: 60 }, { intent_match: 40 }]) {
    const b = await run({
      args: { runNumber: 1, maxRounds: 1 }, rounds: all([finding('Medium', 'a.ts', 'medium')]), fixes: { Medium: { action: 'decided', ...over } },
    })
    assert.deepEqual(b.result.hitl.map(h => h.action), ['needs-pick'], JSON.stringify(over))
  }
})

test('something the user already decided is left alone at any severity', async () => {
  const { result } = await run({
    args: { runNumber: 1, userDecisions: ['Drop it', 'Keep the banner'] }, rounds: all([finding('High')]),
    fixes: { High: { action: 'left-as-is', settled_by: 'U2' } },
  })
  assert.equal(result.hitl.length, 0)
  assert.equal(result.decided[0].settled_by, 'Keep the banner')
  for (const settled_by of ['U9', 'User: keep it', ' ', undefined]) {
    const b = await run({ args: { runNumber: 1, userDecisions: ['Keep it'] }, rounds: all([finding('High')]), fixes: { High: { action: 'left-as-is', settled_by } } })
    assert.deepEqual(b.result.hitl.map(h => h.action), ['intent-check'], `settled_by ${settled_by}`)
  }
})

test('two lenses reporting one bug become one item, rated by the worse report', async () => {
  const run2 = fixes => run({
    args: { runNumber: 1, maxRounds: 1 }, fixes,
    rounds: [{ 'review:lens1': [finding('Bug', 'a.ts', 'medium')], 'review:lens2': [finding('Same bug, other words', 'a.ts', 'high')] }],
  })
  const same = ({ ids }) => ({ action: 'duplicate', same_as: ids.Bug })
  const { result } = await run2({ Bug: 'needs-pick', 'Same bug, other words': same })
  assert.deepEqual(titles(result.hitl), ['Bug'])
  assert.deepEqual(result.hitl[0].repeats, ['R1.2'])
  assert.match(result.note, /1 repeat\(s\) merged/)
  const b = await run2({ Bug: 'decided', 'Same bug, other words': same })
  assert.equal(b.result.decided.length, 0)
  assert.equal(b.result.hitl[0].action, 'needs-pick')
})

test('different bugs at the same lines are both kept', async () => {
  const { result } = await run({
    args: { runNumber: 1 }, rounds: [{ 'review:lens1': [finding('One')], 'review:lens2': [finding('Two')] }],
  })
  assert.deepEqual(titles(result.hitl), ['One', 'Two'])
})

test('a repeat that points nowhere, at itself or in a circle is surfaced, not dropped', async () => {
  for (const [One, Two] of [
    [{ action: 'duplicate', same_as: 'R9.9' }, 'needs-pick'],
    [{ action: 'duplicate' }, 'needs-pick'],
    [({ id }) => ({ action: 'duplicate', same_as: id }), 'needs-pick'],
    [{ action: 'duplicate', same_as: 'R1.2' }, { action: 'duplicate', same_as: 'R1.1' }],
  ]) {
    const { result } = await run({ args: { runNumber: 1 }, rounds: all([finding('One'), finding('Two')]), fixes: { One, Two } })
    assert.deepEqual(titles(result.hitl), ['One', 'Two'])
  }
})

test('a bug raised again after its fix goes to the user once, reworded or not', async () => {
  const again = ({ ids }) => ({ action: 'duplicate', same_as: ids.Bug, detail: 'the lock is still missing' })
  const { result, calls } = await run({
    args: { runNumber: 1 },
    rounds: [
      { 'review:lens1': [finding('Bug')] },
      { 'review:lens1': [finding('Bug, reworded')], 'review:lens2': [finding('Bug, third wording'), finding('Unrelated')] },
    ],
    fixes: { Bug: 'fixed', 'Bug, reworded': again, 'Bug, third wording': again, Unrelated: 'fixed' },
  })
  assert.deepEqual(titles(result.hitl), ['Bug, reworded'])
  assert.match(result.hitl[0].detail, /R1\.1 was fixed in round 1.*lock is still missing/)
  assert.deepEqual(titles(result.fixed), ['Bug', 'Unrelated'])
  const round2 = calls.filter(c => c.label === 'fix:a.ts')[1].prompt
  assert.match(round2, /EARLIER items[^]*R1\.1 a\.ts Bug — fixed: detail for Bug/)
})

test('something already with the user is not raised twice', async () => {
  const { result } = await run({
    args: { runNumber: 1 },
    rounds: [{ 'review:lens1': [finding('Open'), finding('Easy')] }, { 'review:lens1': [finding('Open again')] }],
    fixes: { Easy: 'fixed', 'Open again': ({ ids }) => ({ action: 'duplicate', same_as: ids.Open }) },
  })
  assert.deepEqual(titles(result.hitl), ['Open'])
})

test('a low item left alone comes back if codex later rates it worse', async () => {
  const go = over => run({
    args: { runNumber: 1, userDecisions: ['Fine'] },
    rounds: [{ 'review:lens1': [finding('Small', 'a.ts', 'low'), finding('Easy')] }, { 'review:lens1': [finding('Not small')] }],
    fixes: { Easy: 'fixed', Small: { action: 'left-as-is', ...over }, 'Not small': ({ ids }) => ({ action: 'duplicate', same_as: ids.Small }) },
  })
  assert.deepEqual(titles((await go({})).result.hitl), ['Not small'])
  assert.deepEqual(titles((await go({ settled_by: 'U1' })).result.hitl), [])
})

test('a fix that needs other files goes to one fixer after the rest, not to the user', async () => {
  const { result, calls, labels } = await run({
    args: { runNumber: 1, maxRounds: 1 },
    rounds: all([finding('Wide', 'a.ts', 'medium'), finding('Wide too', 'b.ts'), finding('Local', 'b.ts')]),
    fixes: { Wide: { action: 'cross-file', detail: 'also change c.ts' }, 'Wide too': 'cross-file', Local: 'fixed' },
    crossFixes: { Wide: 'decided', 'Wide too': 'cross-file' },
  })
  assert.equal(labels.filter(l => l === 'fix:cross-file').length, 1)
  assert.ok(labels.indexOf('fix:cross-file') > labels.indexOf('fix:b.ts'))
  const prompt = calls.find(c => c.label === 'fix:cross-file').prompt
  assert.match(prompt, /first fixer: also change c\.ts/)
  assert.doesNotMatch(prompt, /\] Local/)
  assert.deepEqual(titles(result.decided), ['Wide'])
  assert.deepEqual(result.hitl.map(h => [h.title, h.action]), [['Wide too', 'needs-pick']])
})

test('a repeat may only point at something its fixer was shown', async () => {
  // Per-file fixers run at the same time, so neither has seen the other's findings.
  const { result } = await run({
    args: { runNumber: 1 }, rounds: all([finding('In a'), finding('In b', 'b.ts')]),
    fixes: { 'In a': 'fixed', 'In b': { action: 'duplicate', same_as: 'R1.1' } },
  })
  assert.deepEqual(titles(result.hitl), ['In b'])
})

test('a multi-file fix that falls short is recognised from any file, by either fixer', async () => {
  const again = ({ ids }) => ({ action: 'duplicate', same_as: ids['Bug in a'] })
  for (const [fixes, crossFixes] of [[{ 'Bug in c': again }, {}], [{ 'Bug in c': 'cross-file' }, { 'Bug in c': again }]]) {
    const { result } = await run({
      args: { runNumber: 1 },
      rounds: [{ 'review:lens1': [finding('Bug in a')], 'review:lens2': [finding('Bug in b', 'b.ts')] }, { 'review:lens1': [finding('Bug in c', 'c.ts')] }],
      fixes: { 'Bug in a': 'cross-file', 'Bug in b': 'cross-file', ...fixes },
      crossFixes: { 'Bug in a': 'fixed', 'Bug in b': again, ...crossFixes },
    })
    assert.deepEqual(titles(result.fixed), ['Bug in a'])
    assert.deepEqual(titles(result.hitl), ['Bug in c'])
    assert.match(result.hitl[0].detail, /R1\.1 was fixed in round 1/)
  }
})

test('a fix that falls short is recognised when it resurfaces in a file it never touched', async () => {
  const { result } = await run({
    args: { runNumber: 1 },
    rounds: [{ 'review:lens1': [finding('Bug in a')] }, { 'review:lens1': [finding('Bug in caller', 'b.ts')] }],
    fixes: { 'Bug in a': 'fixed', 'Bug in caller': ({ ids }) => ({ action: 'duplicate', same_as: ids['Bug in a'] }) },
  })
  assert.deepEqual(titles(result.hitl), ['Bug in caller'])
})

test('the multi-file fixer sees what is already waiting for the user', async () => {
  const { result, calls } = await run({
    args: { runNumber: 1, maxRounds: 1 },
    rounds: all([finding('Pending'), finding('Wide', 'b.ts', 'medium')]),
    fixes: { Pending: 'needs-pick', Wide: 'cross-file' },
    crossFixes: { Wide: ({ ids }) => ({ action: 'duplicate', same_as: ids.Pending }) },
  })
  assert.match(calls.find(c => c.label === 'fix:cross-file').prompt, /OTHER findings this round[^]*R1\.1 \[high\] a\.ts Pending — needs-pick/)
  assert.deepEqual(titles(result.hitl), ['Pending'])
  assert.deepEqual(result.hitl[0].repeats, ['R1.2'])
})

test('a failed fix reported twice keeps the worse report', async () => {
  const again = detail => ({ ids }) => ({ action: 'duplicate', same_as: ids.Bug, detail })
  const { result } = await run({
    args: { runNumber: 1 },
    rounds: [{ 'review:lens1': [finding('Bug')] }, { 'review:lens1': [finding('Mild', 'a.ts', 'low')], 'review:lens2': [finding('Bad', 'a.ts', 'critical')] }],
    fixes: { Bug: 'fixed', Mild: again('mild'), Bad: again('data is lost') },
  })
  assert.equal(result.hitl.length, 1)
  assert.equal(result.hitl[0].severity, 'critical')
  assert.match(result.hitl[0].detail, /mild Also reported as critical: data is lost/)
  assert.deepEqual(result.hitl[0].repeats, ['R1.3'])
})

test('conflicting answers about one finding go to the user', async () => {
  const { result } = await run({ args: { runNumber: 1 }, rounds: oneFinding, fixes: { 'First bug': 'needs-pick' }, extraResults: [{ id: 'R1.1', action: 'fixed', detail: 'did it' }] })
  assert.equal(result.fixed.length, 0)
  assert.match(result.hitl[0].detail, /more than once.*needs-pick.*fixed \(did it\)/)
})

test('a crashed fixer or a missing result never loses the finding', async () => {
  const a = await run({ args: { runNumber: 1 }, rounds: all([finding('One'), finding('Two', 'b.ts')]), dropFix: 'fix:a.ts' })
  assert.match(a.result.hitl.find(h => h.title === 'One').detail, /crashed/)
  const b = await run({ args: { runNumber: 1 }, rounds: all([finding('One'), finding('Two')]), fixes: { One: null } })
  assert.match(b.result.hitl.find(h => h.title === 'One').detail, /no result/)
  assert.equal(b.result.hitl.length, 2)
})

test('codex is told what is settled and which approach was picked', async () => {
  const { calls } = await run({
    args: { runNumber: 1 },
    rounds: all([finding('Asked'), finding('Left', 'a.ts', 'low'), finding('Chosen', 'a.ts', 'medium'), finding('Fixed')]),
    fixes: { Left: 'left-as-is', Chosen: 'decided', Fixed: 'fixed' },
  })
  const [first, , second] = calls.filter(c => c.label.startsWith('review:')).map(c => c.prompt)
  assert.doesNotMatch(first, /ALREADY ADJUDICATED|APPROACH ALREADY CHOSEN/)
  const [settled, left, chosen] = second.split('ALREADY ADJUDICATED')[1].split(/JUDGED MINOR AND LEFT ALONE|APPROACH ALREADY CHOSEN/)
  assert.match(settled, /Asked/)
  assert.doesNotMatch(settled, /Chosen|Left/)
  assert.match(left, /unless you can show one is worse[^]*Left/)
  assert.match(chosen, /Chosen/)
  assert.doesNotMatch(second, /\] Fixed —/)
})

test('codex runs on a pinned model and effort, one base path per lens and round', async () => {
  const { calls } = await run({ args: { runNumber: 1 }, rounds: oneFinding, fixes: { 'First bug': 'fixed' } })
  const prompts = calls.filter(c => c.label.startsWith('review:')).map(c => c.prompt)
  assert.match(prompts[0], /^node "\/home\/someone\/skills\/build-and-codex-review\/codex-review\.mjs" run .*--model gpt-6\.3-astra --effort high --scope working-tree <<'BCR_FOCUS_EOF'$/m)
  const bases = prompts.map(p => p.match(/--base-path "([^"]+)"/)[1])
  assert.deepEqual(bases, ['/tmp/progress/lens1-r1', '/tmp/progress/lens2-r1', '/tmp/progress/lens1-r2', '/tmp/progress/lens2-r2'])
  const other = await run({ args: { runNumber: 1, codexModel: 'gpt-x', codexEffort: 'medium', base: 'main' } })
  assert.match(other.calls[0].prompt, /--model gpt-x --effort medium --scope working-tree --base main <</)
  await assert.rejects(run({ args: { codexEffort: 'high; rm -rf /' } }), /not a plain/)
  await assert.rejects(run({ args: { progressDir: undefined } }), /progressDir/)
})

test('edits nobody re-reviewed are called out', async () => {
  const capped = await run({ args: { runNumber: 1, maxRounds: 1 }, rounds: oneFinding, fixes: { 'First bug': 'fixed' } })
  assert.match(capped.result.note, /1 edit\(s\) that no reviewer has seen \(hit maxRounds=1\)/)
  const settled = await run({ args: { runNumber: 1 }, rounds: oneFinding, fixes: { 'First bug': 'fixed' } })
  assert.equal(settled.result.rounds, 2)
  assert.doesNotMatch(settled.result.note, /no reviewer has seen/)
})

test('an observer class that names a repeat still finds the decision it belongs to', async () => {
  const { result } = await run({
    args: { runNumber: 2 },
    rounds: [{ 'review:lens1': [finding('Bug')], 'review:lens2': [finding('Same bug')] }],
    fixes: { 'Same bug': { action: 'duplicate', same_as: 'R2.1' } },
    observer: { classes: [klass({ members: ['R1.1', 'R2.2', 'R2.1'], eliminated: ['R1.1', 'R2.2'] })] },
  })
  assert.deepEqual(result.observer.classes[0].members, ['R1.1', 'R2.1'])
  assert.equal(result.hitl[0].classId, 'C1')
})

let failed = 0
for (const [name, fn] of tests) {
  try { await fn(); console.log(`ok   ${name}`) } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message.split('\n')[0]}`) }
}
console.log(`${tests.length - failed} of ${tests.length} passed`)
process.exit(failed ? 1 : 0)
