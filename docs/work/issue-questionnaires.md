# Questionnaires on issues

A form imported from a JSON file, attached to an issue and filled in on its own page (`/questionnaires/<id>`),
by several people at once if need be. For checks to run by hand, acceptance lists, reviews.

## Decisions (2026-12-28)
- **The link is the access**: anyone signed in who has it reads and answers. No list of people, no team rule. The
  reader is given the issue's key and nothing else of it; the issue opens only if they hold it too.
- **One per issue**, put there by whoever holds the issue in their catalogue. It shows on the issue's page.
- **Its author** imports a new version or deletes it. If their account is erased, whoever holds the issue does.
- **A new version keeps the answers.** It is refused whole, naming the questions, when an answered one is gone, has
  another type, or lost the option chosen. Words, order, new questions and unanswered ones change freely.
- **Only the last answer** is kept, with who gave it and when. No history, no signature: not a legal record.
- Saved field by field. An answer given over one the page hadn't shown is refused: text offers both to choose from,
  the other kinds show the other person's. Pages read others' answers every 15 seconds and when they come to the front.

Not here: tables, participants, sending the outcome to the tracker, editing the form in the app, agents' tools.

## The file
At most 256 KB, 300 questions. An unknown key is refused, with its place in the file.

```json
{
  "format": "questionnaire/1",
  "language": "en",
  "title": "Bike check",
  "description": "Before the spring sale.",
  "sections": [
    {
      "id": "brakes",
      "title": "Brakes",
      "text": "Pull **both** levers.\n\n- on a dry road\n- on a wet one",
      "groups": [
        {
          "title": "What you need",
          "fields": [{ "id": "pads", "type": "checkbox", "label": "New pads fitted" }]
        },
        {
          "fields": [
            {
              "id": "stops", "type": "choice", "label": "It stops in time", "counts": true,
              "options": [{ "value": "ok", "label": "OK" }, { "value": "ko", "label": "KO", "problem": true }]
            },
            { "id": "day", "type": "date", "label": "Tried on" },
            { "id": "notes", "type": "text", "label": "Notes", "help": "What you heard, if anything." }
          ]
        }
      ]
    }
  ]
}
```

- `id`: letters, digits, `-` and `_`; unique in the form. Answers are tied to it: keep it between versions.
- `text` of a section is Markdown. Nothing is ever drawn as HTML.
- `counts` marks a choice as one of the outcomes the progress counts; with none, every question counts.
- `problem` marks the options that mean something is wrong.

## Where it is
`contracts/questionnaire.ts` (types, progress, what a new version would lose), `api/questionnaires/` (the file's
check, the store), `api/routers/questionnaires.ts`, `src/components/questionnaire/`, `src/pages/QuestionnairePage.tsx`,
print rules at the end of `src/index.css` (`data-printable`). Tables: `questionnaires`, `questionnaire_answers`.
