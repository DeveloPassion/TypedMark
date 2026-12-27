# Refresh expansions, and create one note

Status: implements #103 and #94, 2026-12-27. The rules are `ER-28` to `ER-34` and `ER-47`
of specification 0.4.0, for the notes of every line. Extends the
[edits decision](040-edits-and-renames.md) and the
[inverse-link decision](062-inverse-links-on-edit.md).

## A write refreshes the expansions that it makes stale

- **The planner does it.** When `edit`, `rename`, or `retype` has a complete plan, the
  planner reads the collection with the planned files, and gives each `auto` expansion that
  the change made stale its current text (`ER-47`). The preview shows it, and the journal
  writes it with the rest. `src/expansion-refresh.ts` has the logic.
- **One evaluator.** The validator says what each expansion must show, also when the
  finding is turned off. The planner has no evaluation of its own.
- **Until nothing changes.** The text of one expansion can change what another one shows,
  so the collection is read again after each round. An expansion that needs more than eight
  rounds reads its own text. It gets back the text that it had, and the plan reports it.
- **What stays.** An expansion that was stale before the change stays, and stays a finding.
  A `manual` or `once` expansion is never refreshed. A note that is written only for a
  refresh keeps its `updated_at` (`MN-303`).
- **Every note counts.** `ER-47` has no exception for a logically deleted note, or for a
  note without a type, so their expansions are refreshed too.
- **A text that breaks the note is not written.** A value can hold a code fence or a marker.
  When the markers of the note would be read in another way, the expansion stays as it was.
- **The cost.** A collection without an `auto` expansion is not read again.

The plan has `refreshed`, with the expansions per note, and `notEvaluated`, with a reason
for each expansion that has no new text. `notEvaluated` stays quiet when the change does
not matter:

- An expansion that breaks a rule has its own finding. It is named only when this change
  broke it.
- An expansion that needs a contract which this tool does not evaluate is named when its
  source can read what the change writes: its own note for `self_field` and `file`, the
  linked note for `note_field`, and any note for the other sources.
- An expansion that does not settle, or whose text would break its note, is always named.
