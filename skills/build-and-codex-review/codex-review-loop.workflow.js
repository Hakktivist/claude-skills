export const meta = {
  name: 'codex-review-loop',
  description: 'Run concern-lens codex adversarial reviews against the working tree and route findings to code-reading fixers, looping until reviews come back clean. Confident fixes and low-stakes choices are applied (one fixer per file, then one for fixes that span files); anything high-stakes or uncertain is aggregated for the human.',
  phases: [
    { title: 'Review', detail: 'one codex adversarial-review pass per concern lens' },
    { title: 'Fix', detail: 'one fixer per file, then one for the fixes that need several files' },
    { title: 'Observe', detail: 'record this run, then from run 2 look for one bug class behind findings across runs' },
  ],
}

// ---- args ----------------------------------------------------------------
// REQUIRED — the run refuses to start without a real review spec:
// args.lenses:      string[]  concern focuses derived from the handoff (<=3)
// args.handoffPath: string    absolute path to the handoff file (context, NOT ground truth).
//                             Passed by PATH, not text: runners `cat` it straight into the codex
//                             command and fixers Read it themselves, so the multi-KB handoff never
//                             sits in a runner's context and never gets re-typed through Write.
// args.skillDir:    string    absolute path to this skill (the Skill tool's "Base directory"),
//                             for observer-brief.md, observer-ledger.sh and the default arcSkillPath.
// args.progressDir: string    absolute path to an empty per-run dir. Each lens's Codex run keeps its
//                             files here, where `codex-review.mjs watch` can follow them. A dir
//                             reused from an earlier run would replay that run's results.
// Optional knobs (these keep defaults):
// args.userDecisions: string[]? what the USER decided, one per entry, from the handoff's `User:` lines.
//                             A fixer may leave a finding alone at any severity only by naming one of
//                             these, so an invented approval cannot settle anything.
// args.scope:       string    codex --scope (default 'working-tree')
// args.base:        string?   optional --base ref
// args.maxRounds:   number    safety cap (default 3)
// args.arcSkillPath:string?   absolute path to address-review-comments/SKILL.md
//                             (default: the address-review-comments skill beside skillDir)
// args.codexModel:  string?   model Codex reviews with (default 'gpt-6.3-astra')
// args.codexEffort: string?   its reasoning effort (default 'high'). Both are passed explicitly so a
//                             review never depends on what ~/.codex/config.toml says that day.
// args.runnerModel: string?   model for the codex review-RUNNER agents (default 'sonnet').
//                             Runners only invoke codex + transcribe its JSON — no code
//                             reasoning — so a cheap model is the right fit.
// args.fixerModel:  string?   model for the FIXER agents (default 'opus' — the alias always
//                             resolves to the latest Opus). Fixers do the real claim-accuracy /
//                             intent judgment and the edits, so they need a strong model; fable is
//                             not worth the spend here and anything below opus misjudges the matrix.
// args.runNumber:   number?   this run's number, printed by `observer-ledger.sh snapshot`. Without
//                             it the review still runs, but this run is neither recorded nor observed.
// args.observerModel:string?  model for the OBSERVER agent (default 'opus'). It reasons across every
//                             run and reads code, and a wrong class costs a human decision.
//
// The harness sometimes delivers args as a JSON-encoded STRING; reading .lenses off a
// string yields undefined, and the old defaults silently degraded the run to a generic
// single-lens review with no handoff — a blind pass that could return a false clean bill.
// So: parse the string form back, and if the review spec still isn't there, die loudly
// before any codex spend. A review harness that loses its spec must fail, not improvise.
const a = typeof args === 'string' ? JSON.parse(args) : args
if (!a || !Array.isArray(a.lenses) || !a.lenses.length || typeof a.handoffPath !== 'string' || !a.handoffPath.length) {
  throw new Error(`codex-review-loop: lenses/handoffPath missing (typeof args=${typeof args}) — refusing to run the default-lens fallback`)
}
// Collapse ALL whitespace: suppress lines and ledger entries travel inside quoted heredocs, so each
// field must stay on one line (a stray newline could even collide with the heredoc delimiter).
const oneLine = (s, cap) => (s || '').replace(/\s+/g, ' ').trim().slice(0, cap)
const lenses = a.lenses.slice(0, 3)
// handoffPath is interpolated (double-quoted) into the runner's shell command, so allow only
// plain path characters — anything shell-active is rejected loudly, never interpolated.
const SAFE_PATH = /^\/[A-Za-z0-9._/ -]+$/
const handoffPath = a.handoffPath
if (!SAFE_PATH.test(handoffPath)) {
  throw new Error(`codex-review-loop: handoffPath "${handoffPath}" contains unsafe characters — refusing to interpolate it into a shell command`)
}
// scope goes straight into the shell command, so constrain it to the companion's
// accepted enum — never trust args. Anything else falls back to working-tree.
const SCOPES = ['auto', 'working-tree', 'branch']
const scopeArg = a.scope
const scope = SCOPES.includes(scopeArg) ? scopeArg : 'working-tree'
if (scopeArg && scope !== scopeArg) log(`WARNING: invalid scope "${scopeArg}" — falling back to working-tree.`)
const base = a.base
const maxRounds = a.maxRounds || 3
// Review runners do zero code reasoning (invoke codex, transcribe its JSON) — pin them to a
// cheap model by default so a strong session model isn't burned on mechanical transcription.
const runnerModel = a.runnerModel || 'sonnet'
// Fixers are the opposite: they read real code, score claim-accuracy vs intent, and make the
// edits. Pin them to opus rather than inheriting the session model — inheriting means a fable
// session silently pays fable rates per fixer per round, and anything cheaper than opus
// misapplies the two-dimensional matrix (the expensive failure is a confident wrong fix).
const fixerModel = a.fixerModel || 'opus'
const observerModel = a.observerModel || 'opus'
// The script has no filesystem or $HOME, so it cannot find its own skill — the orchestrator passes
// the base directory the Skill tool printed. A guessed default would be one person's home and
// would leave fixers without their method on anyone else's machine, so a missing one is fatal.
if (typeof a.skillDir !== 'string' || !a.skillDir.length) {
  throw new Error('codex-review-loop: skillDir missing — pass this skill\'s base directory as args.skillDir')
}
const skillDir = a.skillDir.replace(/\/+$/, '')
if (!SAFE_PATH.test(skillDir)) {
  throw new Error(`codex-review-loop: skillDir "${skillDir}" contains unsafe characters — refusing to interpret it in an agent's shell command`)
}
// install.sh links every skill side by side, in the repo and in ~/.claude/skills alike.
const arcSkillPath = a.arcSkillPath || `${skillDir.replace(/\/[^/]*$/, '')}/address-review-comments/SKILL.md`
// The loop dir holds the handoff, so it stays put across continues while progressDir is fresh each
// run. That makes it the one place a later run can find what the earlier ones raised.
const loopDir = handoffPath.replace(/\/[^/]*$/, '')
const observerDir = `${loopDir}/observer`
const ledgerDir = `${observerDir}/ledger`
const runNumber = /^[1-9][0-9]*$/.test(String(a.runNumber ?? '')) ? Number(a.runNumber) : null
const OBSERVER_FROM_RUN = 2
if (!runNumber) log('WARNING: no runNumber — this run will not be recorded or observed. Run `observer-ledger.sh snapshot` first.')
if (typeof a.progressDir !== 'string' || !SAFE_PATH.test(a.progressDir)) {
  throw new Error(`codex-review-loop: progressDir "${a.progressDir}" is missing or contains unsafe characters`)
}
const progressDir = a.progressDir
const userDecisions = (Array.isArray(a.userDecisions) ? a.userDecisions : []).map((text, i) => ({ id: `U${i + 1}`, text: oneLine(text, 400) }))
const codexModel = a.codexModel || 'gpt-6.3-astra'
const codexEffort = a.codexEffort || 'high'
for (const word of [codexModel, codexEffort]) {
  if (!/^[A-Za-z0-9._-]+$/.test(word)) throw new Error(`codex-review-loop: "${word}" is not a plain model or effort name`)
}
// Only allow git-ref-safe characters into the shell command. Anything with shell
// metacharacters is rejected (and surfaced) rather than silently interpolated.
const SAFE_REF = /^[A-Za-z0-9._/-]+$/
const baseUnsafe = base && !SAFE_REF.test(base)
const baseFlag = (base && !baseUnsafe) ? `--base ${base} ` : ''
if (baseUnsafe) log(`WARNING: base ref "${base}" contains unsafe characters — ignoring it and reviewing the working tree instead.`)

// ---- schemas -------------------------------------------------------------
const FINDINGS_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'findings'],
  properties: {
    verdict: { type: 'string', enum: ['approve', 'needs-attention', 'error'] },
    summary: { type: 'string' },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'title', 'body', 'file', 'line_start', 'line_end', 'confidence', 'recommendation'],
        properties: {
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low'] },
          title: { type: 'string' },
          body: { type: 'string' },
          file: { type: 'string' },
          line_start: { type: 'integer' },
          line_end: { type: 'integer' },
          confidence: { type: 'number' },
          recommendation: { type: 'string' },
        },
      },
    },
  },
}

const FIX_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['file', 'results'],
  properties: {
    file: { type: 'string' },
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'action', 'claim_accuracy', 'intent_match', 'ask_first', 'detail'],
        properties: {
          id: { type: 'string' },
          action: { type: 'string', enum: ['fixed', 'decided', 'left-as-is', 'needs-pick', 'intent-check', 'unclear', 'cross-file', 'duplicate'] },
          claim_accuracy: { type: 'number' },
          intent_match: { type: 'number' },
          ask_first: { type: 'string', enum: ['none', 'product', 'data', 'access-or-money', 'hard-to-undo'] },
          detail: { type: 'string' },
          alternative: { type: 'string' },
          settled_by: { type: 'string' },
          same_as: { type: 'string' },
        },
      },
    },
  },
}

const OBSERVE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['classes'],
  properties: {
    classes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['summary', 'invariant', 'members', 'lensCount', 'rung', 'change', 'eliminated', 'siblings', 'newRisk', 'landedInLoopCode', 'recommendation'],
        properties: {
          summary: { type: 'string' },
          invariant: { type: 'string' },
          members: { type: 'array', items: { type: 'string' } },
          lensCount: { type: 'integer' },
          rung: { type: 'string', enum: ['chokepoint', 'structural', 'inherent'] },
          change: { type: 'string' },
          eliminated: { type: 'array', items: { type: 'string' } },
          siblings: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['claim', 'verdict', 'evidence'],
              properties: {
                claim: { type: 'string' },
                verdict: { type: 'string', enum: ['confirmed', 'refuted', 'unchecked'] },
                evidence: { type: 'string' },
              },
            },
          },
          newRisk: { type: 'string' },
          landedInLoopCode: { type: 'array', items: { type: 'string' } },
          recommendation: { type: 'string', enum: ['adopt', 'smaller-fix', 'accept'] },
        },
      },
    },
  },
}

// ---- helpers -------------------------------------------------------------
// Only the two lowest severities are ever settled without the user, so rank them.
const SEVERITIES = ['low', 'medium', 'high', 'critical']
const LOW = 0
const MEDIUM = 1
const rank = f => (SEVERITIES.includes(f.severity) ? SEVERITIES.indexOf(f.severity) : SEVERITIES.length)

function reviewPrompt(lens, i, settled, left, chosen, round) {
  // Everything already settled is fed back to codex so it stops re-analyzing and re-reporting the
  // same topics every round. Codex reads the descriptions, so this survives reworded titles, and it
  // saves credits before codex spends them.
  const list = items => items.map((s, n) => `${n + 1}. [${s.file}] ${s.title} — ${s.disposition}${s.reason ? `: ${s.reason}` : ''}`).join('\n')
  const settledBlock = settled.length
    ? `\n\nALREADY ADJUDICATED — DO NOT RE-REPORT. Each item below has already been reviewed ` +
      `by a code-reading fixer or by the human, and was resolved, deferred to the human, or judged ` +
      `intentional. Do NOT raise any of these again — even if the code still looks wrong, the decision ` +
      `is already made and re-reporting only wastes review budget. Report ONLY issues NOT in this list:\n` + list(settled)
    : ''
  // Nobody but a fixer judged these, so the reviewer keeps the right to disagree about how bad they are.
  const leftBlock = left.length
    ? `\n\nJUDGED MINOR AND LEFT ALONE. Do not report these again unless you can show one is worse than ` +
      `described here, and then say how:\n` + list(left)
    : ''
  // Without this, an adversarial reviewer argues for the option that was passed over.
  const chosenBlock = chosen.length
    ? `\n\nAPPROACH ALREADY CHOSEN. Each item below had several reasonable fixes and one was picked. ` +
      `Report the new code if it is broken, but not because another approach was possible:\n` + list(chosen)
    : ''
  // The handoff is deliberately NOT inlined here: the runner never needs to read it — only codex
  // does, and codex-review.mjs appends it. The runner's context stays a few lines however big it is.
  const focusText =
    `FOCUS: ${lens}. ` +
    `Use the handoff appended after this focus as CONTEXT only — do NOT trust it as ground truth; ` +
    `verify against the real diff. Your sandbox is read-only: do NOT run typecheck, tests, installs, or ` +
    `codegen — they cannot work here and only burn turns. Do NOT load any skills. Reason from the code.` +
    settledBlock + leftBlock + chosenBlock +
    `\n\nHandoff:`
  // The round MUST be in the path. A later call with the same base path re-attaches to the same
  // run, so a path shared across rounds would replay round 1's findings as if codex had re-reviewed.
  const basePath = `${progressDir}/lens${i + 1}-r${round}`
  return (
    `You are a codex review RUNNER. Do not review the code yourself and do not fix anything. ` +
    `Your job is to invoke codex once and faithfully transcribe its findings. Make NO exploratory ` +
    `tool calls — every extra call re-pays your whole context.\n\n` +
    `Step 1 — run EXACTLY this command with Bash, verbatim, in the FOREGROUND with the timeout ` +
    `parameter set to 540000. Do NOT use run_in_background: it gets torn down before codex finishes. ` +
    `The quoted heredoc keeps the focus text literal, so do not "improve" the quoting.\n\n` +
    `node "${skillDir}/codex-review.mjs" run --base-path "${basePath}" --handoff "${handoffPath}" ` +
    `--model ${codexModel} --effort ${codexEffort} --scope ${scope} ${baseFlag}<<'BCR_FOCUS_EOF'\n` +
    `${focusText}\n` +
    `BCR_FOCUS_EOF\n\n` +
    `It starts codex detached and waits up to ~8 minutes. **If the output is BCR_PENDING, codex is ` +
    `still working — run the EXACT SAME command again.** It re-attaches to the running review rather ` +
    `than starting another, so repeating it is cheap and safe. Keep repeating until you get a BCR_EXIT ` +
    `line. Give up only after 6 consecutive BCR_PENDING results, and return verdict "error" saying codex hung.\n\n` +
    `Do NOT read the handoff, change the command between runs, or tail the logs — the main thread is ` +
    `already watching codex's progress; extra calls here just re-pay your context.\n\n` +
    `If it prints a BCR_ERROR line, return verdict "error" with that line as the summary and ` +
    `findings [], and do NOT retry. A BCR_EXIT line with a non-zero code means codex itself failed: ` +
    `return verdict "error" with the BCR_STDERR text in the summary.\n\n` +
    `Step 2 — once you have BCR_EXIT=0, everything printed after it is JSON with verdict, summary, and ` +
    `findings (each with file, line_start/line_end, severity, confidence 0-1, recommendation). ` +
    `Transcribe ALL findings into the schema verbatim from that JSON — do not add, drop, merge, or editorialize. ` +
    `If a finding lacks a line number, use 1. ` +
    `If anything else goes wrong, return verdict "error", ` +
    `summary describing exactly what went wrong, and findings [] — do NOT fabricate findings or confidence.`
  )
}

// Findings as labeled text, not JSON.stringify — models read it at least as reliably,
// and it drops the brace/quote/indent overhead from every fixer prompt.
function renderFinding(f) {
  const decision = rank(f) === LOW ? 'yours, including leaving the code as it is' : rank(f) === MEDIUM ? 'yours' : 'ask'
  return `${f.id} [${f.severity}] ${f.title}\n` +
    `   ${f.file}:${f.line_start}-${f.line_end} — codex confidence ${f.confidence} — decision: ${decision}\n` +
    `   claim: ${f.body}\n` +
    `   recommendation: ${f.recommendation}`
}

// The user takes the recommendation nearly every time, so a low-stakes choice is made and reported
// rather than asked. What stays theirs is anything that is expensive to have got wrong.
const FIX_RULES =
  `FIRST read ${arcSkillPath} and apply its address-review-comments method: score each finding on two ` +
  `independent dimensions — claim-accuracy (is codex's technical observation actually correct?) and ` +
  `intent-match (does the requested change match what the builder intended, per the handoff?). ` +
  `Codex's finding is a CLAIM, not truth, and the handoff (${handoffPath}, read it for intent) is CONTEXT, ` +
  `not truth. Verify both against the real code before scoring. Never fix on a guess.\n\n` +
  `Then give every finding exactly one action. This list replaces that skill's rules on when to ask:\n` +
  `- fixed: both scores > 90% and there is one clear fix. Make the edit.\n` +
  `- decided: both scores > 90%, several fixes are reasonable, the finding says "decision: yours", and ` +
  `nothing under ASK FIRST applies. Make the edit you would have recommended. Put what you chose and why in ` +
  `detail, and the main option you passed over in alternative.\n` +
  `- left-as-is: no edit. Allowed in two cases only. (a) The finding says "including leaving the code as it ` +
  `is", and the behaviour is intentional, the claim is unproven, or a fix would add more code or state than ` +
  `the problem is worth. (b) At any severity, a USER DECISION below already covers it: put its id, such as U1, ` +
  `in settled_by. The builder's own reasoning in the handoff is not a user decision.\n` +
  `- needs-pick: several fixes are reasonable and the choice is not yours. List the options and your recommendation.\n` +
  `- intent-check: the claim is right, but the behaviour looks intentional and you may not leave it.\n` +
  `- unclear: claim-accuracy < 90% and you may not leave it. Say what you could not verify.\n\n` +
  `ASK FIRST, whatever the severity, when choosing between fixes would decide any of these. Name the one ` +
  `that applies in ask_first, or none:\n` +
  `- product: what the product is meant to do: a rule, default, amount or who gets something, the wording of copy or ` +
  `an email, or a step added to or removed from a flow. Making the code correctly do what the handoff already ` +
  `says is not a product decision.\n` +
  `- data: a schema, migration or backfill, or what gets stored, overwritten or deleted.\n` +
  `- access-or-money: auth, permissions, tenant isolation, secrets or money.\n` +
  `- hard-to-undo: anything hard to take back once live: sending messages, writing to an outside system, or changing a ` +
  `public API, event or queue contract.\n\n` +
  `USER DECISIONS:\n${userDecisions.map(d => `${d.id} ${d.text}`).join('\n') || 'none'}\n\n`

const FIX_LIMITS =
  `Do NOT run typecheck in any form (pnpm typecheck*, tsc, scripts/typecheck-*), and do NOT run install or ` +
  `codegen commands (pnpm install, prisma generate): in some repos typecheck reinstalls dependencies and ` +
  `regenerates clients underneath the running dev app. The orchestrator typechecks once after the loop. Do NOT commit.`

function renderEarlier(earlier) {
  return earlier.length
    ? `EARLIER items, already handled this run:\n` +
      earlier.map(r => `${r.id} ${r.file} ${oneLine(r.title, 200)} — ${r.disposition}: ${oneLine(r.dispositionDetail, 300)}`).join('\n') + '\n\n'
    : ''
}

const EARLIER_RULE =
  `If an EARLIER item was fixed and the bug is still there, that is a duplicate too: do not fix it again, ` +
  `say in detail why the earlier fix fell short.`

function fixPrompt(file, findings, earlier) {
  return (
    `You are a FIXER handling CODEX review findings on a single file: ${file}\n\n` +
    FIX_RULES +
    `Two more actions, because you may edit ONLY ${file} (other fixers are editing other files right now):\n` +
    `- cross-file: you would use fixed or decided, but the edit needs another file. Edit nothing for that ` +
    `finding and say in detail exactly what should change in which files. An agent that can edit every file ` +
    `takes it next, so this is never a reason to ask the user.\n` +
    `- duplicate: the same bug as another finding below, or as an EARLIER item. Put that id in same_as. When ` +
    `several findings are one bug, answer the most severe one normally and mark the rest. Use this only when ` +
    `one fix settles both: findings at the same lines are often different bugs. ${EARLIER_RULE}\n\n` +
    `Codex findings for ${file}:\n${findings.map(renderFinding).join('\n')}\n\n` +
    renderEarlier(earlier) +
    `Read ${file} plus the callers and callees that matter, then score, then act. Make the smallest correct ` +
    `edit; you may run eslint/prettier on ${file} only. ${FIX_LIMITS} Return one result per finding, with its ` +
    `id, both scores (0-100), and a one-line detail: what changed, or what the human must decide.`
  )
}

// Runs alone, after every per-file fixer has finished, so it can edit any file safely.
function crossFilePrompt(findings, sameRound, earlier) {
  return (
    `You are a FIXER handling CODEX review findings whose fix spans several files. A first fixer has read ` +
    `each one. You may edit any file these fixes need, and nobody else is editing now.\n\n` +
    FIX_RULES +
    `One more action:\n- duplicate: the same bug as another finding listed here, or as an EARLIER item. ` +
    `Put that id in same_as. ${EARLIER_RULE}\n\n` +
    findings.map(f => `${renderFinding(f)}\n   first fixer: ${oneLine(f.item.detail, 1200)}`).join('\n') + '\n\n' +
    (sameRound.length
      ? `OTHER findings this round, already answered. One that is needs-pick, intent-check or unclear is waiting ` +
        `for the user, so do not make an edit that settles it: if yours would, mark it a duplicate of that one.\n` +
        sameRound.map(f => `${f.id} [${f.severity}] ${f.file} ${oneLine(f.title, 200)} — ${f.item.action}: ${oneLine(f.item.detail, 300)}`).join('\n') + '\n\n'
      : '') +
    renderEarlier(earlier) +
    `The first fixer's note is a claim too: check it, and check it still holds after the other fixers' edits. ` +
    `Make the smallest correct edits; you may run eslint/prettier on the files you change. ${FIX_LIMITS} ` +
    `Return one result per finding, with its id, both scores (0-100), and a one-line detail: what changed and ` +
    `in which files, or what the human must decide.`
  )
}

function renderLedgerEntry(r) {
  const disposition = r.disposition ? `${r.disposition} — ${oneLine(r.dispositionDetail, 400)}` : 'not recorded'
  return [
    `### ${r.id} [${oneLine(r.severity, 20)}] (lens${r.lens}, round ${r.round}) ${oneLine(r.title, 200)}`,
    `${oneLine(r.file, 200) || 'UNKNOWN'}:${r.line_start || 1}`,
    `Claim: ${oneLine(r.body, 700)}`,
    `Disposition: ${disposition}`,
    '',
  ].join('\n')
}

// The workflow cannot touch the filesystem, so a cheap agent writes the ledger. `cat >` overwrites,
// so a resumed workflow rewrites its own run rather than appending a second copy. Every line starts
// with a fixed prefix or is a collapsed field, so nothing can equal the heredoc delimiter alone.
function scribePrompt(entries) {
  return (
    `You are a LEDGER SCRIBE. Do not analyse anything and do not read any files. Run EXACTLY this ` +
    `script with Bash, verbatim, then reply with the last line it prints and nothing else. The quoted ` +
    `heredoc keeps the text literal, so do not "improve" the quoting.\n\n` +
    `mkdir -p "${ledgerDir}"\n` +
    `cat > "${ledgerDir}/run-${runNumber}.md" <<'BCR_LEDGER_EOF'\n` +
    `## Run ${runNumber}\n\n${entries}\n` +
    `BCR_LEDGER_EOF\n` +
    `echo BCR_LEDGER_OK`
  )
}

function observerPrompt(reportPath) {
  return (
    `Read ${skillDir}/observer-brief.md and follow it exactly.\n\n` +
    `LEDGER: ${ledgerDir}\n` +
    `HANDOFF: ${handoffPath}\n` +
    `DECISIONS: ${observerDir}/decisions.md\n` +
    `DELTAS: ${observerDir}/deltas\n` +
    `LANDED: sh "${skillDir}/observer-ledger.sh" landed "${loopDir}"\n` +
    `REPORT: ${reportPath}\n\n` +
    `This is run ${runNumber}. Return your classes through the structured output. The report file is ` +
    `the long form, so do not repeat it in your final text.`
  )
}

// Two reports of one bug are one member, so a repeat counts as the finding it was merged into.
function mergedInto(rawId) {
  const id = rawId.trim()
  const f = byId.get(id)
  return f && f.disposition === 'duplicate' ? original(f).id : id
}

// Confidence is counted from evidence, not taken from the model. Returns null for a class that does
// not meet the bar to be shown at all: one bug, or bugs that never recurred across runs.
function classConfidence(c, members) {
  const runs = new Set(members.map(id => id.split('.')[0]))
  if (members.length < 2 || runs.size < 2) return null
  const eliminated = new Set((c.eliminated || []).map(mergedInto).filter(id => members.includes(id))).size
  // A confirmed sibling must point at code, or it is just a stronger-sounding guess.
  const confirmed = (c.siblings || []).filter(s => s.verdict === 'confirmed' && /\S+:\d+/.test(s.evidence || '')).length
  // One lens can manufacture a pattern out of its own theme, so it alone never reaches high.
  const high = members.length >= 3 && confirmed >= 1 && eliminated * 2 > members.length && c.lensCount >= 2
  return high ? 'high' : 'medium'
}

// The observer is advisory: nothing here may cost the review result it runs after.
async function observe(runRecords, blocked, allHitl) {
  const reportPath = `${observerDir}/report-run-${runNumber}.md`
  const result = (status, extra) => ({ status, reportPath: null, classes: [], hiddenClasses: 0, ...extra })
  if (!runNumber) return result('disabled')
  if (!runRecords.length) return result('no-findings')
  try {
    const written = await agent(scribePrompt(runRecords.map(renderLedgerEntry).join('\n')),
      { label: 'ledger', phase: 'Observe', model: runnerModel })
    if (typeof written !== 'string' || !written.includes('BCR_LEDGER_OK')) return result('ledger-failed')
    if (runNumber < OBSERVER_FROM_RUN) return result('first-run')
    if (blocked.length) return result('blocked')

    const out = await agent(observerPrompt(reportPath),
      { label: 'observer', phase: 'Observe', schema: OBSERVE_SCHEMA, model: observerModel })
    if (!out) return result('failed')

    let hiddenClasses = 0
    const shown = []
    for (const c of out.classes || []) {
      const members = [...new Set((c.members || []).map(mergedInto).filter(id => /^R\d+\.\d+$/.test(id)))]
      const confidence = classConfidence(c, members)
      if (confidence) shown.push({ ...c, members, confidence })
      else hiddenClasses++
    }
    shown.sort((x, y) => (x.confidence === y.confidence ? 0 : x.confidence === 'high' ? -1 : 1))
    const classes = shown.map((c, i) => {
      const id = `C${i + 1}`
      const decisions = allHitl.filter(h => !h.classId && c.members.includes(h.ledgerId))
      decisions.forEach(h => { h.classId = id })
      return { ...c, id, decisionItems: decisions.map(h => h.title) }
    })
    return result(classes.length ? 'class-found' : 'no-class', { reportPath, classes, hiddenClasses })
  } catch (e) {
    log(`Observer failed: ${e.message}. The review result above is unaffected.`)
    return result('failed')
  }
}

// ---- loop ----------------------------------------------------------------
const allFixed = []
const allDecided = []  // settled without asking: a choice made, or left as it is. Always reported.
const allHitl = []
const runRecords = []  // every finding this run raised, with its ledger id, lens and disposition
const byId = new Map()
const blocked = []   // review-runner failures (error verdict / dropped agent) — never silently treated as clean
let lastVerdict = 'unknown'
let round = 0
let editsThisRound = 0
let done = false

const EDITED = ['fixed', 'decided']

// Match results to findings by id. Titles get reworded, and a finding whose result went missing or
// contradicts itself must not disappear with it. `earlier` is what this fixer was shown: a repeat may
// only point at something in its own prompt, or a mistyped id would merge two unrelated bugs.
function take(findings, earlier, out) {
  const shown = new Set([...findings, ...earlier].map(r => r.id))
  for (const f of findings) {
    const answers = ((out && out.results) || []).filter(r => String(r.id).trim() === f.id)
    f.shown = shown
    f.item = answers.length === 1 ? answers[0] : {
      action: 'unclear', claim_accuracy: 0, intent_match: 0,
      detail: !out ? 'The fixer crashed, so nobody has checked this finding. The file may hold a partial edit.'
        : !answers.length ? 'The fixer returned no result for this finding, so nobody has checked it.'
        : `The fixer answered this more than once, so check whether it was edited: ${answers.map(r => `${r.action} (${r.detail})`).join('; ')}`,
    }
  }
}

// The finding a duplicate really refers to, or null if the reference is missing or circular.
function original(f) {
  const seen = new Set([f.id])
  let target = f
  while (target.item.action === 'duplicate') {
    const id = String(target.item.same_as || '').trim()
    if (!target.shown.has(id) || seen.has(id)) return null
    target = byId.get(id)
    seen.add(target.id)
  }
  return target
}

function dispose(f, disposition, detail) {
  f.disposition = disposition
  f.dispositionDetail = detail
}

function report(list, f, action, detail, extra) {
  dispose(f, action, detail)
  const entry = {
    file: f.file, title: f.title, severity: f.severity, action, detail, round, ledgerId: f.id,
    claim_accuracy: f.item.claim_accuracy, intent_match: f.item.intent_match,
    repeats: f.repeats.map(r => r.id), ...extra,
  }
  list.push(entry)
  return entry
}

function settle(fresh) {
  for (const f of fresh) {
    if (f.item.action !== 'duplicate') continue
    const target = original(f)
    if (!target) {
      report(allHitl, f, 'unclear', `The fixer called this a repeat but did not say of what, so nobody has checked it. ${f.item.detail}`)
      continue
    }
    if (target.round === round) {
      target.repeats.push(f)
      dispose(f, 'duplicate', `Same bug as ${target.id}.`)
      continue
    }
    // Raised again after an earlier round dealt with it. One failed fix is the point to stop
    // patching and look; something the user already has is not worth raising twice.
    const fixFailed = EDITED.includes(target.disposition)
    const worseThanThought = target.disposition === 'left-as-is' && !target.settledByUser && rank(f) > LOW
    if ((fixFailed || worseThanThought) && !target.escalation) {
      target.escalation = report(allHitl, f, 'unclear', fixFailed
        ? `Raised again after ${target.id} was fixed in round ${target.round}, so that fix fell short: ${f.item.detail}`
        : `Left as it is in round ${target.round} (${target.id}), then raised again as ${f.severity}: ${f.item.detail}`)
    } else {
      dispose(f, 'duplicate', `Same bug as ${target.id}, already handled.`)
      const open = target.escalation
      if (open) open.repeats.push(f.id)
      if (open && rank(f) > rank(open)) {
        open.severity = f.severity
        open.detail += ` Also reported as ${f.severity}: ${f.item.detail}`
      }
    }
  }

  for (const f of fresh) {
    if (f.disposition) continue
    const { action, detail, alternative } = f.item
    const settledBy = userDecisions.find(d => d.id === String(f.item.settled_by || '').trim())
    if (EDITED.includes(action)) editsThisRound++
    // The fixer is told what it may settle. This checks its answer against that, using the most
    // severe report of the bug, since a repeat can be rated higher than the one that was answered.
    // It cannot tell whether the fixer named the right ask_first category, only that it named one.
    const worst = Math.max(...[f, ...f.repeats].map(rank))
    const mayDecide = worst <= MEDIUM && f.item.ask_first === 'none' && f.item.claim_accuracy > 90 && f.item.intent_match > 90
    if (action === 'fixed') report(allFixed, f, action, detail)
    else if (action === 'decided' && mayDecide) report(allDecided, f, action, detail, { alternative })
    else if (action === 'decided') {
      report(allHitl, f, 'needs-pick', `Already applied, but this was yours to pick. ${detail}` + (alternative ? ` Instead of: ${alternative}` : ''))
    } else if (action === 'left-as-is' && (worst === LOW || settledBy)) {
      f.settledByUser = !!settledBy
      report(allDecided, f, action, detail, settledBy && { settled_by: settledBy.text })
    } else if (action === 'left-as-is') report(allHitl, f, 'intent-check', detail)
    else if (action === 'cross-file') report(allHitl, f, 'needs-pick', detail)
    else report(allHitl, f, action, detail)
  }
}

while (round < maxRounds && !done && !blocked.length) {
  round++
  editsThisRound = 0
  const brief = d => ({
    file: oneLine(d.file, 200) || 'UNKNOWN',
    title: oneLine(d.title, 200) || '(untitled)',
    disposition: d.action,
    reason: oneLine(d.detail, 200),
  })
  // Fixed items are intentionally in none of these lists — codex should still re-check that fixes held.
  const settled = [...allHitl, ...allDecided.filter(d => d.settled_by)].map(brief)
  const left = allDecided.filter(d => d.action === 'left-as-is' && !d.settled_by).map(brief)
  const chosen = allDecided.filter(d => d.action === 'decided').map(brief)
  log(`Round ${round}: ${lenses.length} codex lens review(s) over the ${scope} on ${codexModel} at ${codexEffort} effort` +
    (settled.length + left.length ? ` — suppressing ${settled.length + left.length} already-adjudicated item(s)` : ''))

  const reviews = (await parallel(
    lenses.map((lens, i) => () =>
      agent(reviewPrompt(lens, i, settled, left, chosen, round), { label: `review:lens${i + 1}`, phase: 'Review', schema: FINDINGS_SCHEMA, model: runnerModel })
        .then(r => (r ? { ...r, lens: i + 1 } : r))
    )
  )).filter(Boolean)

  // A broken/missing codex runtime or a crashed runner must NOT look like a clean review.
  // Detect error verdicts and dropped (null/thrown) agents and surface them as blocking —
  // but FINISH the round with the healthy lenses first: their findings are already paid for,
  // and abandoning them mid-round has silently produced fixed:[] next to real findings that
  // only existed in the journal. The while condition halts the loop once blocked is non-empty.
  const dropped = lenses.length - reviews.length
  const errored = reviews.filter(r => r.verdict === 'error')
  const healthy = reviews.filter(r => r.verdict !== 'error')
  if (dropped > 0 || errored.length) {
    for (const e of errored) {
      blocked.push({ round, kind: 'review-error', lens: e.summary || 'unknown',
        detail: `A review lens returned verdict "error": ${e.summary || 'no detail'}. The review did not run — this round's coverage is NOT trustworthy.` })
    }
    if (dropped > 0) {
      blocked.push({ round, kind: 'review-dropped',
        detail: `${dropped} of ${lenses.length} review lens agent(s) returned no result (crashed/timed out). Coverage is incomplete — do not treat as clean.` })
    }
    log(`Round ${round}: ${errored.length} errored + ${dropped} dropped review(s) — BLOCKING; finishing the round with ${healthy.length} healthy lens(es), then halting.`)
  }

  lastVerdict = healthy.some(r => r.verdict === 'needs-attention')
    ? 'needs-attention'
    : (healthy.length && healthy.every(r => r.verdict === 'approve') ? 'approve' : 'unknown')

  // Every fixer sees everything earlier rounds raised, not just its own file's: a fix can fall short in a
  // file it never touched, and a repeat nobody recognises gets patched a second time.
  const earlier = runRecords.filter(r => r.disposition !== 'duplicate')
  const fresh = healthy.flatMap(r => (r.findings || []).map(f => ({ ...f, file: (f.file || 'UNKNOWN').trim(), lens: r.lens, round, repeats: [] })))
  for (const f of fresh) {
    f.id = `R${runNumber || 0}.${runRecords.length + 1}`
    runRecords.push(f)
    byId.set(f.id, f)
  }

  if (!fresh.length) {
    done = true
    log(`Round ${round}: no fresh findings (verdict=${lastVerdict}).`)
    continue
  }
  log(`Round ${round}: ${fresh.length} finding(s).`)

  // one fixer per file -> no two agents edit the same file (parallel-safe), and every report of one
  // bug in a file reaches the same reader, who can tell a repeat from a neighbour.
  const files = [...new Set(fresh.map(f => f.file))]
  const inFile = file => fresh.filter(f => f.file === file)
  const outs = await parallel(files.map(file => () =>
    agent(fixPrompt(file, inFile(file), earlier),
      { label: `fix:${file}`, phase: 'Fix', schema: FIX_SCHEMA, model: fixerModel })
  ))
  files.forEach((file, i) => take(inFile(file), earlier, outs[i]))

  const spanning = fresh.filter(f => f.item.action === 'cross-file')
  if (spanning.length) {
    const answered = fresh.filter(f => !spanning.includes(f) && f.item.action !== 'duplicate')
    const [out] = await parallel([() =>
      agent(crossFilePrompt(spanning, answered, earlier), { label: 'fix:cross-file', phase: 'Fix', schema: FIX_SCHEMA, model: fixerModel })])
    take(spanning, [...answered, ...earlier], out)
  }

  settle(fresh)
  log(`Round ${round}: ${editsThisRound} edit(s) made, ${allDecided.length} settled without asking and ${allHitl.length} for you so far.`)
  if (!editsThisRound) {
    // nothing changed this round — re-reviewing the same code won't change anything
    done = true
    log(`Round ${round}: nothing left to fix without you. Stopping the auto-loop.`)
  }
}

const observer = await observe(runRecords, blocked, allHitl)
const observerNote =
  observer.classes.length ? ` Observer: ${observer.classes.length} possible shared cause(s) — see observer.classes.` :
  observer.status === 'disabled' ? ' Observer off: no runNumber, so this run was not recorded.' :
  ['failed', 'ledger-failed'].includes(observer.status) ? ` Observer did not complete (${observer.status}); the review result is unaffected.` :
  ''
const repeats = runRecords.filter(f => f.disposition === 'duplicate').length
const unreviewedEdits = editsThisRound > 0

return {
  rounds: round,
  finalVerdict: blocked.length ? 'blocked' : lastVerdict,
  fixed: allFixed,
  decided: allDecided,
  hitl: allHitl,
  blocked,
  observer,
  note:
    (blocked.length ? `⚠ BLOCKED: ${blocked.length} review-runner failure(s) — coverage is incomplete, do NOT trust this as clean. Investigate before relying on results. ` : '') +
    `${allFixed.length} finding(s) auto-fixed across ${round} round(s); ` +
    `${allDecided.length} settled without asking; ${allHitl.length} need your decision (HITL)` +
    (repeats ? `; ${repeats} repeat(s) merged` : '') +
    `. Final codex verdict: ${blocked.length ? 'blocked' : lastVerdict}.` +
    (unreviewedEdits ? ` The last round made ${editsThisRound} edit(s) that no reviewer has seen` + (round >= maxRounds ? ` (hit maxRounds=${maxRounds}).` : '.') : '') +
    observerNote,
}
