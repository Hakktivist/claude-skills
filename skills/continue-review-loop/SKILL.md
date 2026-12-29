---
name: continue-review-loop
description: Manual-invoke only — do NOT auto-trigger. Use after a /build-and-codex-review run, when the user has answered the loop's HITL questions (needs-pick / intent-check / unclear) and their decisions need to be built and the handoff updated. Use ONLY when the user runs /continue-review-loop or names it.
---

# Continue Review Loop

Companion to [[build-and-codex-review]] — run it after the user has adjudicated that loop's HITL items.

If the handoff path isn't in context, find it by branch. A ticket can have several stacked PRs, each with its own handoff, so never just take the newest:

```sh
grep -lxF -- "- Branch: $(git branch --show-current)" ~/.cache/claude-skills/<TICKET-ID>/loop.*/HANDOFF.md
```

If that finds several, use the most recent. If it finds none, ask the user. After a compaction, read the handoff, the newest `results-run-*.md` beside it (it says what each number in the user's answer refers to) and `brief.md` one level up before you build.

Build out anything that the user asked you to in response to your questions, including any item the loop settled for them that they want reversed. After building it out, edit your hand-off: document all decisions and changes made, including all autofixes, everything the loop settled itself, all fixes from the user, and all items that were brought up and accepted. Record what the user decided in section 4 as `User:` lines, which the loop won't ask about again. If they said nothing about an item the loop settled, it stays the loop's decision, not a `User:` line.

If the user ruled on an observer class, record it so the observer doesn't raise it again:

```sh
sh ~/.claude/skills/build-and-codex-review/observer-ledger.sh decide "$(dirname "<handoff path>")" adopted|smaller-fix|accepted "<the class summary>" "<their reasoning>"
```

- **adopted / smaller-fix** — build it, then update the handoff's sections 1 and 3. The concern map has usually changed, so re-derive the lenses.
- **accepted** — add it to the handoff's section 4 as an accepted bug class. That is what stops codex reporting further instances.

Then ALWAYS re-run the review loop — do not stop after building and editing the handoff; the re-run is the point of this skill. Take a new snapshot per [[build-and-codex-review]] step 3.6, using the prior run's handoff directory, then invoke the codex-review-loop Workflow exactly as its step 4 describes, passing the run number it printed as `args.runNumber`, every `User:` line in section 4 as `args.userDecisions`, the build-and-codex-review skill's directory as `args.skillDir` (`~/.claude/skills/build-and-codex-review`, expanded to an absolute path), and the updated handoff's path as `args.handoffPath` — edit the prior run's `HANDOFF.md` in place so the path stays valid, and never inline the text (reuse the prior run's lenses unless the handoff's concern map changed — then re-derive ≤3), and present the results per its step 5.

`mktemp -d` a **fresh** `PROGRESS_DIR` for the re-run and arm its progress Monitor per [[build-and-codex-review]] step 3.5 before invoking the Workflow — reusing the previous run's dir would replay its finished reviews instead of running new ones. TaskStop the Monitor when the Workflow returns.
