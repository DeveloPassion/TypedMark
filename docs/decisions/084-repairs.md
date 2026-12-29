# Repairs, and one item of a list

Status: 2026-12-29. Implements [#97](https://github.com/DeveloPassion/TypedMark/issues/97) and
extends [031](031-validation-fixes.md).

## Decision

- **An item is a change of the list, and not a new list.** `edit` and `rename` take
  `--add <field=item>` and `--remove <field=item>`. The plan makes the new list from the note
  as it reads it, so an item that another writer added in the meantime is not lost. The text is
  read with the `items` definition of the field: `--add tags=2026` gives a text, and
  `--add attendees=[[Ana]]` needs no quotes. In the MCP server, `edit` has `add` and
  `remove`, with a list of items for each field.
- **The rules are those of an automation action** (`MN-166` to `MN-169`, `MN-311` to `MN-317`).
  An absent list starts from its default, and null is an empty list. A new item goes to the
  end, once. A removal takes each equal item. Items are compared as values of the field: `2.50`
  is `2.5`, and an accent can have two forms. The other items keep their text and comments.
- **Two links to one place are one item** (`ER-27`). `[[Ana]]` and `[[People/Ana|her]]` are the
  same. `[[Ana#Work]]` is another item, because it reaches another place in the note.
- **An item that changes nothing is in the plan as `noEffect`.** It is no error, because a script
  can run twice. The plan refuses a field that is no list, a mandatory tag that would go
  (`MN-168`), a null item (`MN-312`), and one field or one item with two actions (`MN-317`).
  A value that breaks another constraint is written and shown in `findings`, as with `--set`.
- **The report has a fix when only one answer is right** (`CR-110` to `CR-112`). New are the move of
  a note with a free name, which keeps its name part (`NTS-183`, `NTS-191`), a stale value of
  `computed` or `from_date`, a missing one that the field needs, a constant, a mandatory tag for null
  `tags`, and a stored null `id`. There is no fix for a value that a writer must not replace
  (`FDR-98`), for a nested field, and for a value that JSON does not carry exactly.
- **`repair` applies the fixes, all in one change.** It reads the collection once, makes its own
  report, and gives the fixes to the writer of `edit`. So one repair has one plan, one check
  that nothing changed (`ER-14`), and one journal. Without `--write`, it is a preview.
- **A fix says what is wrong, and the writer finds the new state.** The path in a `move_note`
  comes from the notes as they are, and in a repair other notes move too. So the writer places
  each note after all repairs, and gives derived fields their values from the repaired ones.
  `repairs` shows the path and the value of the plan, which can differ from the report.
- **A place that is not free stops one move, not the repair.** Two notes that would get one path
  both stay. So does a note whose place another note keeps, and then a note that needs the
  path of that one. `skipped` has each with its reason. So have the fixes of a field with `inverse`,
  because other notes change with it, and those of a note without a frontmatter block. The
  other fixes of such a note are done.
- **A repair never brings an error.** After the plan, the complete collection is checked. A new
  error on any note, a value that must not change, and a repaired note that would get another type
  (`CM-76`) are in `unresolved` with the path, and nothing is written. `--skip` leaves a note
  out, and `--rule` limits the repair to a kind of finding.
- **`left` is what still has a fix after the plan**, in the notes that `--note`, `--type`, and
  `--skip` leave in. A finding without a fix is not there: it needs a person.

## What changed for a caller

- A report has more members `fix`. A comparison of conformance reports ignores them.
- For a fixed name with an optional folder of the note, the fix keeps that folder, as `edit` does.
- On a disk that ignores case, a plan that would put notes in two new folders whose names differ only
  in their case is refused (`ER-14`). The disk made one folder of them, so some notes got a wrong path.
  This is in the shared plan, so it also stops `edit`, `rename`, and `retype`.

## Limits

- `repair` does not convert a value, complete the other side of a link, remove an unknown field, add
  a heading, or choose a value. More than one answer can be right there.
- One moved note can make an ambiguous name clear. When a link then reaches a note that breaks a
  rule, that is a new error, and the repair stops. Correct that link first, or use `--rule`.
- A second repair can do more when `skipped` had a move. On a disk that ignores case, a note cannot
  move to `Projects/` before the last note left the folder with the name `projects`. A note whose
  place depends on its own place stays, and so does a note that is stored beside it.
- A list on one line is written with one item on each line when it changes, as with `--set`, unless
  it has a comment.

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Validation Reports](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/conformance-and-roadmap.md#validation-reports).
