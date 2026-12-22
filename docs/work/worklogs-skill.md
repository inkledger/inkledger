# Worklogs: SKILL.md paragraph for the inkledger plugin

For the plugin's skill (the plugin repo is updated separately). Paste under the time tracking part.

## Reading and logging time

To see what the user logged and what is missing, call `list_worklogs` (today by default; `from` and
`to` as YYYY-MM-DD, at most 31 days; `issue_key` to see one issue's entries). Each day has its
working hours, `expectedSeconds`, `loggedSeconds`, the worklogs (issue, summary, local start–end,
comment), the timers not logged yet and the `gaps`: working time no worklog or timer covers, breaks
and the time after now left out. Say it plainly: "2h15 unlogged today, 14:20–16:35". To log a session
that already happened, call `log_work` with `issue_key`, `start` and `end` (or `duration`) as
`YYYY-MM-DDTHH:MM` in the server's time zone, and a `comment` in the tracker's language saying what
was done; prefer a time inside the day's gaps, and tell the user when the answer lists `overlaps`.
Nothing is logged until the user approves it in the inkledger app, where they may change the start,
the duration and the comment: report `done`, `rejected` or `pending` (then read it later with
`write_status`, never ask twice). For work still going on, use `start_tracking` instead. If a tool
says the link lacks a permission, relay its words: the user fixes it in Settings › Agent access › Link
again.

## Correcting logged time

To correct time already logged, take the worklog's `id` from `list_worklogs` and call `edit_worklog` with only
what changes (`end` alone shortens it), or `delete_worklog`. Only when the user asked for it, one worklog per
call; both wait for their approval in the app. `done` with `sync: pending` means the tracker gets it later.

- Time logged on one issue that belongs to several: shorten that worklog first, wait for `done` and
  `sync: synced`, then `log_work` the rest, one card at a time. Never the other way round: it would count twice.
- The user moves to another issue: ask for its timer at once, not at the end.
- Before a Switch from a timer that covered more than one issue, tell the user at what time to end it in Log
  time, then `log_work` the rest on the other issues.
