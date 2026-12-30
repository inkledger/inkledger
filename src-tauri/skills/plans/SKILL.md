---
name: plans
description: Save the plan of an issue in inkledger, pick up a colleague's, merge several plans into one, and record how the issue was resolved with its commits. Use it when a plan is approved, when plans are to be compared or merged, or when an issue is finished.
---

# Plans and resolutions in inkledger

Everything here is written in the user's name, in English. A plan of someone else is never changed.

## Save a plan

- `get_work_issue` first: it shows the plans there are, whose they are and where they stand.
- `save_plan` with the issue's key and the approved text. The same `sourceId` rewrites the user's own open plan; anything else is a new one.
- `classify_plan` says whether it is a new direction or a revision of another plan (`revisionOf`).
- Name files and commits. Don't paste long pieces of code: whoever sees the issue sees the plan, also without access to the repository.

## Merge several plans

1. Read them with `get_work_issue`, and compare what they agree on and what they don't. Ask the user where they differ.
2. Write the merged text in a new file, never over the file of one of the originals.
3. `save_plan` with `mergedFrom`, the ids of the plans it brings together (2 to 20, of the same issue). If the merged text is already saved as a plan of the user's, give that plan's id as `mergeInto` and leave out the text.

The originals stay as they are and count as done once the merged plan is resolved.

## Questions

`add_questions` in `update_work` asks what is still open, `answer_question` answers, `plan_answers` reads the answers before going on.

## Resolve

`save_resolution` after the commit, with the commits and short sections (problem, cause, changes, files, verification, risks). Give `planId` when more than one plan could be meant; if the answer lists several, ask the user which. Say only what was really verified.
