# Brief: <TICKET-ID> — <title>

- Status: scoping | ready to build
- Repo and branch: <path>, <branch>
- Updated: <date>
- Links: <ticket>, <parent>, <PRD>

## Ticket
The full text, verbatim, plus any comment that changes it.

## PRD
Quote the sections that govern this ticket. List where the ticket disagrees (the PRD wins), or write "No PRD".

## What we're building
Sections 1–3 of the scoping reply: what it achieves, how it fits, where to look on localhost before and after.

## Decisions
Start a line with `User:` only if the user actually said it. The review loop treats those as settled and
won't ask again. Everything else you settled yourself is `Assumed:`.
- User: <decision> — <why>
- Assumed: <decision> — <why>

## Open questions
- <question> — recommended: <answer>

## Files to touch
- `<path>` — <why>

## Not in this ticket
- <what> — <where it goes instead>
