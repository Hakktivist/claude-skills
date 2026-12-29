---
name: build-and-codex-review
description: Manual-invoke only — do NOT auto-trigger. Use when a scoping brief is green-lit and the user is ready to implement and then run the automated codex review loop. Builds the change, writes a handoff, derives concern lenses, and runs a Workflow that loops codex adversarial reviews into code-reading fixers until reviews come back clean. Use ONLY when the user runs /build-and-codex-review or names it.
---

# Build and Codex Review

## Overview

The post-green-light pipeline: **build → handoff → codex-review-loop**. You (main thread) stay the *lean orchestrator* — you build, write a handoff, derive ≤3 concern lenses, then hand the deterministic review loop to a Workflow. Confident findings and low-stakes choices get fixed and reported; anything high-stakes or uncertain comes back to the user.

**Precondition:** the user has already run `/scoping-linear-tickets` and green-lit the brief. If they haven't, send them there first — don't scope here.

**Start from the brief file.** Scoping saves it to `~/.cache/claude-skills/<TICKET-ID>/brief.md`. Read it before you build, even if you remember the scoping conversation, because a compaction may have dropped details. After any compaction during this skill, read it and the handoff again before you carry on. If there is no file, write one first from the green-lit plan, using `brief-template.md` in the scoping-linear-tickets skill.

**Setup precondition (check once):** the codex plugin must be installed. If `find "$HOME/.claude/plugins" -name codex-companion.mjs` is empty, tell the user to run `/plugin install codex@openai-codex` then `/codex:setup`, and stop.

## Workflow

### 1. Build
Implement the green-lit brief. When you dispatch build subagents, launch them with `model: "opus"` — the alias always resolves to the latest Opus. Do **not** commit — the loop reviews the working tree.

### 2. Write the handoff
Copy `handoff-template.md` (in this skill's directory) and fill it in for what you just built. The concern map (section 3) is the important part — it's where review lenses come from. Copy the brief's `User:` decisions into section 4 as they are, and pass the same lines as `args.userDecisions` in step 4: the loop treats those as settled and won't ask about them again. The template's first line tells every downstream agent: **this is context, not ground truth — verify against the code.** Keep it honest about soft spots; that's where review pays off.

**Never write the handoff into the repo.** The loop reviews the working tree *including untracked files*, so a `HANDOFF.md` at repo root would pollute the very review it feeds (and dirty git). It goes in a new directory beside the brief, so a later session can still find it after a compaction or a restart:
```sh
TICKET_DIR="$HOME/.cache/claude-skills/<TICKET-ID>"; mkdir -p "$TICKET_DIR"
HANDOFF_DIR=$(mktemp -d "$TICKET_DIR/loop.XXXXXX")
PROGRESS_DIR=$(mktemp -d "${TMPDIR:-/tmp}/bcr-progress.XXXXXX")
# write the filled-in template to "$HANDOFF_DIR/HANDOFF.md"
echo "$HANDOFF_DIR/HANDOFF.md"
echo "$PROGRESS_DIR"
```
No ticket? Use the branch name with slashes turned into dashes. Note both printed paths. The handoff path IS the review spec: pass it as `args.handoffPath` in step 4. `PROGRESS_DIR` holds this run's Codex output: pass it as `args.progressDir` and watch it in step 3.5. Never inline the handoff *text* into args: `codex-review.mjs` and the fixers read the file themselves, so the text never sits in a runner's context.

### 3. Derive concern lenses
From the handoff's concern map, write **≤3 distinct lenses** — one focused review angle each (e.g. `"the auth-token refresh path and its race conditions"`, `"the data migration's backfill correctness"`). More passes ≠ better; 3 is the max for a reason. One concern → one lens.

### 3.5 Arm the progress watch

The Workflow prints nothing while Codex thinks, so arm **one** Monitor *before* invoking it, with `persistent: true` and a description like `codex review progress`:

```sh
node "<this skill's directory>/codex-review.mjs" watch "<PROGRESS_DIR>"
```

It prints a line when a lens says what it's checking (`[lens2-r1] » …`), when one finishes with its verdict, and when one fails.

### 3.6 Snapshot the run
Record the tree this run is about to review, and capture the run number it prints:
```sh
sh "<this skill's directory>/observer-ledger.sh" snapshot "$HANDOFF_DIR"
```
Pass that number as `args.runNumber` in step 4. It hashes the working tree through a throwaway index, so your real index, HEAD, refs, and stash are untouched. The tree is uncommitted, so without this nothing records what changed between runs.

### 4. Run the loop (Workflow)
Invoke the **Workflow** tool with `scriptPath` set to this skill's `codex-review-loop.workflow.js`, passing `args`:
```
{ lenses: [...],            // step 3
  handoffPath: "<absolute path to HANDOFF.md from step 2>",  // the PATH, never the text
  progressDir: "<PROGRESS_DIR from step 2>",                 // required; what step 3.5 is watching
  userDecisions: [...],     // the `User:` lines from the handoff's section 4, one per entry; [] if none
  runNumber: <from step 3.6>,  // without it the run is neither recorded nor observed
  scope: "working-tree",    // staged + unstaged + untracked
  base: undefined,          // or a ref for branch review
  maxRounds: 3,
  skillDir: "<this skill's base directory>",  // required; fixers find address-review-comments beside it
  codexModel: "gpt-6.3-astra",  // what Codex reviews with; omit to keep the default
  codexEffort: "high",      // its reasoning effort; omit to keep the default
  runnerModel: "sonnet",    // review RUNNERS only; omit to keep the default
  fixerModel: "opus" }      // FIXERS; omit to keep the default (also opus)
```
The Workflow runs each lens as a codex adversarial review, dispatches one code-reading fixer per file (applying [[address-review-comments]]'s two-dimensional matrix), hands fixes that span files to one more fixer, and loops until codex stops raising fresh findings or nothing is left to fix without the user. This is an explicit, skill-directed Workflow invocation — that's the opt-in; just call it.

**`lenses`, `handoffPath`, `progressDir` and `skillDir` are required.** `skillDir` is the "Base directory" the Skill tool printed when this skill loaded; the script can't find it itself. The script parses stringified-args deliveries itself and throws `lenses/handoffPath missing` if the review spec still isn't there — it will never fall back to a generic single-lens review. If it throws, relaunch with `args` as a real JSON object; do not hardcode a temp copy of the script. The path must be plain (letters, digits, `._/ -`); it is interpolated into a shell command, so the script rejects anything shell-active.

**What the loop settles without asking.** The user takes the recommendation nearly every time, so for a low or medium finding with several reasonable fixes, the fixer makes the one it would have recommended. A low finding may also be left as it is. Both are listed in `decided[]`. The fixer still asks, whatever the severity, when the choice would decide what the product does, what happens to data, anything about auth or money, or something hard to take back once live. High and critical findings with more than one reasonable fix always come to the user. A finding with one clear fix is fixed at any severity. The fixer has to name which of those a choice touches, and the script checks that answer, the severity and both scores: anything outside the rules moves to `hitl[]`. What the script can't check is whether the fixer named the right category, which is why every settled item is reported.

**Repeats are judged, not matched.** Reviewers word the same bug differently, and findings on the same lines are often different bugs, so neither titles nor line numbers can tell them apart. Every finding in a file goes to the same fixer, along with everything earlier rounds raised, and it says which ones are the same bug. A bug raised again after its fix goes to the user once, instead of being patched again.

**Settled items are fed back to codex each round,** so it doesn't spend credits re-raising them. For a choice the loop made, codex is told not to argue for the other option, only to check the new code. Fixes are *not* suppressed — codex still re-checks that they held.

**From run 2, an observer looks across runs.** Nobody else can: reviewers start cold, each fixer sees one file, and you stay out of the code, so the loop can't notice a repeating class on its own. A cheap agent writes each run's findings to `observer/ledger/` beside the handoff, and from run 2 a cold opus agent reads them all, following `observer-brief.md`. It only runs when that run had findings and no lens was blocked. It never reaches the fixers and can't fail the review.

**Confidence is counted, not stated.** The script derives it from what the observer returns. A class needs 2+ distinct bugs across 2+ runs to be shown at all. **High** also needs 3+ bugs, a sibling confirmed at a `file:line`, a change that eliminates most members, and 2+ lenses, because one lens can manufacture a pattern out of its own theme. Everything else shown is **medium**. Expect some false positives.

**Both agent tiers are pinned; neither inherits the session model.** Review runners use `runnerModel` (default `sonnet`) — they do no code reasoning, just invoke codex and transcribe its JSON, so a strong model is pure waste. Fixers use `fixerModel` (default `opus`, an alias that always resolves to the latest Opus) — they read real code, score claim-accuracy against intent, and make the edits, so they need the judgment. Pinning rather than inheriting matters in both directions: inheriting meant a fable session silently paid fable rates for every fixer on every round, and anything below opus misapplies the two-dimensional matrix — where the expensive failure mode is a confident wrong fix, not a missed one.

**Codex's model and effort are pinned.** `codex-review.mjs` calls `codex exec` with both, so a review never depends on what `~/.codex/config.toml` says that day. It uses the codex plugin's own adversarial prompt, diff collection and output schema. It starts Codex detached and waits up to 8 minutes per call; a slower review prints `BCR_PENDING` and the runner repeats the same command to re-attach. Its header comment says why.

### 5. Present results
When the Workflow returns, **TaskStop the progress Monitor from step 3.5** (it is persistent and will otherwise run until the session ends).

**If the loop edited anything, typecheck once yourself, now.** That includes the choices it settled, not only `fixed[]`. Fixers are forbidden from typechecking: they run in parallel against a tree other fixers are mid-edit on, and in Paraform `typecheck:auto` reinstalls dependencies and regenerates the Prisma client underneath the running dev app. In Paraform a `PreToolUse` hook (`~/.claude/hooks/block-paraform-subagent-typecheck.sh`) hard-denies typecheck from any subagent, so this main-thread run is the only one that happens. Never delegate it to a subagent. Report failures alongside the results — do not silently re-enter the loop to fix them.

**Save the results before you show them.** Write what you're about to present to `results-run-<runNumber>.md` beside the handoff: every numbered item with its options, your recommendation and any `alternative`. The user may answer "reverse 2" after a compaction, and the numbers have to still mean something. Number the whole reply in one sequence, so no two items share a number.

Then relay the Workflow's `note`, then:
- **Blocked** (`blocked[]`) — surface FIRST and loudly. These are review-runner failures (codex errored or an agent crashed), so the review did **not** actually run that round — the result is NOT a clean bill of health. Tell the user what failed and that coverage is incomplete; do not present the run as passing.
- **Possible shared cause** (`observer.classes[]`) — one short block each, framed as an alert: these N decisions may be one problem. Give the `summary`, `confidence`, `change` labelled **unverified**, `newRisk`, the `recommendation`, and `observer.reportPath`. Ask the user to adopt it, take a smaller fix, or accept the class. Leave the report unread unless they ask: it is the context you are staying out of.
- **Auto-fixed** (`fixed[]`) — one line each: `file — what changed`. Tell the user to review the diff.
- **Settled for you** (`decided[]`) — one line each. For `decided`: what was chosen, and the `alternative` passed over. For `left-as-is`: what was left and why. Tell the user they can reverse any by number. Never fold these into the auto-fixed list: they are judgment calls the user hasn't seen.
- **Needs your decision** (`hitl[]`) — surface each per [[address-review-comments]]'s output format: needs-pick (options + your rec), intent-check (codex is right but maybe intentional — confirm/override), or unclear (what couldn't be verified). List items with a `classId` under their class, because the class decision may settle them. If several items come down to one choice, ask it once. Do **not** auto-fix these.

If `observer.status` is `failed` or `ledger-failed`, say so in one line. A skipped observer is not a clean result either way, so never describe one as "no shared cause found".

Then stop. Do not commit or push unless the user says so.

## Common mistakes

| Mistake | Fix |
| --- | --- |
| Scoping the ticket here | Precondition — the user runs `/scoping-linear-tickets` first |
| Committing before review | Loop reviews the working tree; leave it uncommitted |
| Writing `HANDOFF.md` into the repo | It's an untracked file the working-tree review would flag; it goes beside the brief in `~/.cache/claude-skills/` |
| Passing handoff text instead of its path | `args.handoffPath` only — inlining the text bloats every runner's context and Write output |
| Writing >3 lenses to "be thorough" | 3 max; more passes just add noise. One concern → one lens |
| Handoff written as ground truth | It's the builder's belief; the template says verify against code, and fixers do |
| Letting the orchestrator (you) review code | You stay lean — codex reviews, fixers read code. You derive lenses and aggregate |
| Auto-fixing HITL items | needs-pick / intent-check / unclear go to the user, never silent fixes |
| Leaving `decided[]` out of the report | The loop asks less because it reports what it settled. Without the list, those are silent decisions |
| Writing your own reasoning as `User:` in the handoff | The loop won't ask about `User:` lines again. Use it only for what the user said |
| Re-running a clean loop "to be sure" | If it returned clean + a verdict, trust it; re-run only after the user resolves HITL |
| Skipping the step 3.5 Monitor | The user gets a silent workflow and can't tell slow from hung |
| Leaving the Monitor armed after the run | It's `persistent: true` — TaskStop it in step 5 |
| Reusing one `PROGRESS_DIR` across runs | The new run re-attaches to the old one's finished reviews and replays their findings without running codex; `mktemp -d` a fresh one each time |
| Letting fixers (or any subagent) typecheck | Parallel typechecks on a half-edited tree are noise, and in Paraform they break the running app. Main thread typechecks once in step 5 |
| Skipping the step 3.6 snapshot | No `runNumber` means the run is never recorded, so later observers lose it. The review still runs and its `note` says the observer was off |
| Building an observer class's change without asking | It is an unverified alert. The user adopts it, takes a smaller fix, or accepts the class |
| Reading the observer report to summarise it | `observer.classes[]` already has what the user needs. The report is for them, or for when they ask |
| Presenting a class's change as the fix | In testing it found the right bugs far more often than the right fix, so label it unverified |
