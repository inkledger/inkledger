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
