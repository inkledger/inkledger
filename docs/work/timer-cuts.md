# Status: cuts in a timer (holes made before logging)

## Goal and done criteria
Asked by the user on 2026-12-22: "I leave a timer going and take a break meanwhile. I must be able to mark it, so
at the stop N logs are made, cutting the single strip at the holes." It is about a timer that was never paused:
"cut holes in a single log and settle them only when I finally log it, like a video editor's cutter". And: "the
strip of the log in progress must be clickable, to choose between opening the issue and managing the timer".

- On a timer not logged yet (running or stopped), the user cuts holes from-to; each can be changed or removed until the log.
- The strip shows the holes; the counted time leaves them out.
- Log time makes one worklog per piece. Only then are the cuts settled; a log that fails leaves timer and cuts as they were.
- Clicking the running strip opens one panel: open the issue, the timer's controls, cut a hole, the holes made.

## Decisions
User (2026-12-22):
- One panel, not a two-item menu.
- One comment, copied on every piece.
- A hole is time to fill (a clickable gap of the day), not the day's break.
- Pause and Resume stay as they are: a cut is its own thing.
Technical:
- Stored as a list on the timer's row (`timers.cuts`, JSON, default empty), not a table: it goes, moves and comes back
  (a failed log's undo restores the row) with the timer, and GDPR and backups have it already.
- Nothing else of the timer changes when a cut is made (startedAt, accumulatedSeconds, timer_runs): removing it gives the time back.
- Applied when read, as time the timer did not run: its runs minus its cuts, for a lone timer and beside others alike.
  Beside others, the cut is this timer's alone; the time there is the others'.
- `timers.list` answers the time without the cuts as elapsedSeconds, so every counter is right with no change; the cuts and the pieces come beside it (additive).
- Cuts: whole minutes, at least 1, in the past, inside the time the timer covers; overlapping or touching ones merge; at most 19 (20 pieces). At least a minute must be left.
- `timers.setCuts` takes the whole list, not cut/uncut: changing a hole is one call, never a state without it. The epoch the page
  saw is required, running or stopped, so a page behind can't drop a hole made on another device. Any device may cut, as for the note.
- A hole keeps the seconds the timer ran in it, so the time left is worked out from the row alone. At the log the holes it covers are taken out
  of the runs; a failed log puts them back, and one refused halfway keeps what was logged and brings back the rest with its holes.
- Log time: untouched, one worklog per piece; an End time ends the pieces there and the rest keeps its own holes; a start or a
  duration typed is one block as typed, and the dialog says the holes are ignored.
- Moved, the holes go with the timer; merged, both keep theirs where the time still ran; trimmed, those past the new end go; discarded, all go.
- On the strip only a timer's last piece is widened to a 24 px tap: a short piece widened would cover the hole after it.

## Batches and progress
- [x] 1. Pure logic and tests (contracts), column and migration, server procedures
- [x] 2. Log: pieces of a lone timer, limits, claim and undo, keep the rest, end typed earlier
- [x] 3. Strip: holes shown, clickable, the panel
- [x] 4. Other readers: day review, placement, gaps, list_worklogs, demo
- [x] 5. Browser tests, texts, changelog (the full check runs once, on everything merged)

## Checks
| Command | Scope | Result |
| ------- | ----- | ------ |
| `pnpm check` | all | clean |
| `vitest run` timerCuts, timerSplit, timers-cuts, authz-idor, timerHoles, demo/overlay | the test files written or changed | 762 passed |
| `node --test e2e/timer-cuts.test.mjs` | every look, desktop and phone | 5 passed |
| `check-migrations`, `check-design`, `check-test-waits` | all | clean |
| the debug app over MCP, a real server, the cards answered in the page (Italian) | edit_worklog, delete_worklog, holes, Switch from between two holes | ok; writes to a tracker not exercised (read-only server) |
