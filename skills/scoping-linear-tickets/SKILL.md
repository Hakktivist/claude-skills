---
name: scoping-linear-tickets
description: Manual-invoke only — do NOT auto-trigger. Scopes a Linear ticket (link, ID or pasted text) into a structured brief, using the linked PRD as the source of truth — what it achieves, how it fits the epic, localhost before/after, grill questions or files-to-touch — and saves it to a file the build reads. Use ONLY when the user explicitly runs /scoping-linear-tickets or names the skill.
---

# Scoping Linear Tickets

## Overview

Turn a Linear ticket into a tight scoping brief. The brief answers: what is this trying to achieve, how does it fit the bigger picture, where do I look on localhost for before/after, and — depending on how clear the ticket is — either grilling questions OR a concise files-to-touch plan.

**This skill ends at a plan. Never write code or edit the repo while scoping.** The only file you write is the brief, which lives outside the repo.

## Workflow

### 1. Gather the sources

If `~/.cache/claude-skills/<TICKET-ID>/brief.md` already exists, read it and continue from it instead of scoping again.

The user usually gives a link or an ID. Fetch these with the Linear MCP without asking:

- **The ticket**, with its comments and attachments. If the user pasted the ticket text, use that and fetch only what's missing around it.
- **The parent epic and project**, if it has them. Read the parent in full. For sibling tickets, titles and status are enough, except any that block this one.
- **The PRD.** Look in the ticket, its comments and attachments, the parent, and the project's documents.

**The PRD is the source of truth.** Read the parts that govern this ticket, not just the summary:

- Where the ticket and the PRD disagree, follow the PRD and list each conflict in one line.
- If a later comment deliberately changes the PRD, ask which one holds.
- What the user tells you in this conversation beats both.
- If a PRD is linked but you can't open it, say so and ask for the text. Don't scope from the ticket as though the PRD agreed.
- If there is no PRD, say that in one line and work from the ticket.

### 2. Explore the codebase

- Find the surfaces and files the ticket touches.
- When you delegate the reading to subagents (e.g. Explore agents fanning out over files), launch them with `model: "opus"` — the alias always resolves to the latest Opus.
- **Verify the ticket's claims.** Tables, services, routes, and "foundation from the blocking ticket" it references may not exist yet, or may be named differently. Check, don't trust.

### 3. Size check

**One ticket, one PR is the default, and most tickets pass. If this one does, don't mention size.**

Suggest a split only when at least two of these are true:

- It changes something customers use today **and** adds something new that stays off or unused until later.
- It adds two or more new pieces that each need their own storage, outside API or job, and tests.
- It mixes something hard to undo (a migration with a backfill, sending messages, a launch step) with work that could ship without it.
- It touches roughly 30+ files, not counting tests and generated code.

A ticket that is already a slice of a split ("3/5") has been sized once. Leave it alone unless the codebase shows it is far bigger than its siblings.

When it does trip, make one recommendation and ask once, before any other question, because the answer changes them:

- Prefer 2–3 stacked PRs under the same ticket. Suggest separate tickets only when each piece is useful on its own.
- One line per piece: what's in it, and what it waits for. Each must leave `main` working.
- If the user says no, drop it. Never create tickets or branches from here.

### 4. Decide: clear or unclear?

- **Unclear** — ambiguous scope, undecided design choices, conflicting ticket text the PRD doesn't settle, or a dependency that hasn't landed → **Grill mode** (4a).
- **Clear** — you could hand this to someone and they'd build the right thing → **Files-to-touch mode** (4b).

### 5. Save the brief, and keep it current

The conversation can be compacted at any point, so the brief has to live in a file. Its path comes from the ticket ID, so any session can find it again:

```sh
mkdir -p "$HOME/.cache/claude-skills/<TICKET-ID>"   # brief.md goes in here
```

Fill in `brief-template.md` (in this skill's directory) and write it as `brief.md`.

- **Write it with your first reply,** even in grill mode, with the open questions listed.
- **Update it every time the user answers,** before you ask the next question.
- **Set `Status: ready to build`** when the user green-lights it. `/build-and-codex-review` starts from this file.
- **After a compaction, read it before you carry on.** It is more reliable than the summary.

End your reply with the brief's path.

## Output format

Always produce sections 1–3, then either 4a or 4b — not both. Keep it scannable, not an essay.

**1. What this ticket achieves** — 2–4 plain sentences. List any ticket/PRD conflicts here.

**2. How it fits the bigger picture** — If it's a sub-ticket, name the parent/epic and where this slice sits in the sequence (e.g. "2b of 6: foundation → **writes** → bell UI"). If standalone, say so in one line.

**3. Where to look on localhost** — Concrete route(s) like `localhost:3000/client/...`, the file that renders them, and the exact before/after to look for. Backend-only ticket with no UI → say so, and give the DB row / log / endpoint to check instead.

**4a. Grill mode (if unclear)** — STOP. Ask questions **one at a time**, each with your recommended answer. If a question can be answered by reading the PRD or the codebase, read it instead of asking. Do not produce a files-to-touch list until the ambiguity is resolved. (The `grill-me` skill is the same posture if you want to go deeper.)

**4b. Files to touch (if clear)** — Bullet list, `path` — one-line why. Keep the why tight. Call out blockers and unlanded dependencies explicitly.

## Common mistakes

| Mistake | Fix |
| --- | --- |
| Scoping from the ticket alone when a PRD exists | The PRD is the source of truth. Read it, and list where the ticket disagrees |
| Asking before fetching the parent or PRD | Fetch them. Ask only when you can't open one |
| Suggesting a split because the ticket feels big | Two signals from step 3, or say nothing about size |
| Leaving the brief in the conversation only | Compaction loses it. Write the file with your first reply, then update it after each answer |
| Writing the brief into the repo | It goes in `~/.cache/claude-skills/<TICKET-ID>/`. In the repo, the review loop would review it as part of the change |
| Trusting the ticket's codebase claims | Verify tables/services/routes exist before listing them |
| Dumping every question at once | One at a time, each with a recommendation |
| Grilling _and_ listing files in one shot | Pick one — if unclear, grill first |
| Verbose files list with paragraphs | `path` — short why. Scannable. |
| Drifting into implementation | Stop at the plan. No code, no repo edits |
