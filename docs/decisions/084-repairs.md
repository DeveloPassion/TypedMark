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
  is `2.5`, and an accent can have two forms. The other items keep their values and comments. The notation
  of an item can change: `+1` becomes `1`, and `1e3` becomes `1e+3`.
- **Two links to one place are one item** (`ER-27`). `[[Ana]]` and `[[People/Ana|her]]` are the
  same. `[[Ana#Work]]` is another item, because it reaches another place in the note.
- **An item that changes nothing is in the plan as `noEffect`.** So is one that is given twice in one
  call, in the same or another spelling. It is no error, because a script can run twice. The plan
  refuses a field that is no list, a mandatory tag that would go (`MN-168`), a null item (`MN-312`), and
  one field or one item with two actions (`MN-317`). A value that breaks another constraint is written
  and shown in `findings`, as with `--set`.
- **The report has a fix when only one answer is right** (`CR-110` to `CR-112`). New are the move of
  a note with a free name, which keeps its name part (`NTS-183`, `NTS-191`), a stale value of
  `computed` or `from_date`, a missing one that the field needs, a constant, a mandatory tag for null
  `tags`, and a stored null `id`. There is no fix for a value that a writer must not replace
  (`FDR-98`), for a nested field, and for a value that JSON does not carry exactly. A constant has a
  fix only when it stays as it is: not when a nested default is added to it, and not for `tags` without
  a mandatory tag. A move has none while another fix of the note changes what its place reads, because
  the shown path would be wrong. `repair` still files that note, by its new values. A note whose place reads
  its own place has a move only when it is right there.
- **`repair` applies the fixes, all in one change.** It reads the collection once, makes its own
  report, and gives the fixes to the writer of `edit`. So one repair has one plan, one check
  that nothing changed (`ER-14`), and one journal. Without `--write`, it is a preview.
- **A fix says what is wrong, and the writer finds the new state.** The path in a `move_note`
  comes from the notes as they are, and in a repair other notes move too. So the writer places
  each note after all repairs, and gives derived fields their values from the repaired ones.
  `repairs` shows the path and the value of the plan, which can differ from the report.
- **A repair that causes a problem is left out, and the other ones are done.** `skipped` has each of
  its fixes with the reason. A note whose place is not free stays, and so does each note that needs the
  path of that one. When a value of the note asks for that place, the note gets nothing. When a note that only
  follows has no free place, the repaired note that it follows stays. The fixes of a field with
  `inverse` are left out too, because other notes change with it, and so is a note that cannot be
  written (`ER-1`, `ER-5`).
- **A repair never brings an error.** After the plan, the complete collection is checked. A new
  error on any note, a value that must not change, a link that cannot keep its note, and a repaired
  note that would get another type (`CM-76`) are such problems. Another reason for the wrong place of a note
  is no new error.
- **The plan knows the cause of a problem.** Each reason against a plan carries the repaired notes that
  bring it, so the message is not read. When the plan does not know them, the repairs are divided: a part
  without a problem is done together with the parts before it, and another part is divided again, until each
  repair with a problem is alone. After 40 such plans, a part is tried as it is and not divided any more. The
  reason in `skipped` then says that the search ended, and that `--note` repairs such a note alone or gives its
  own reason. Only a problem that no repair causes, such as an interrupted write, is in `unresolved`, and
  then nothing is written.
- **A reason is judged again when another note is left out too.** A place can be free then. Such a note gets
  one more try, with the notes that stay. A note whose place reads the place of a blocked note is judged
  only when that one stays.
- **Notes that need the same unique value are all left out**, and so is a note that needs the value that one
  of them keeps. Nothing says which note must have it. Give one of them another value, or leave one out with
  `--skip`.
- **`--skip` and `--rule` limit a repair.** A note in `--skip` is not repaired itself, and can still move
  with a note that it depends on. A rule that has no fix, or that does not exist, gives an empty repair.
- **`--field` and `--tag` choose one finding** (2026-12-30). Its note, its rule, its field, and the tag of its fix name it, as `left` compares them too.
  So a button beside a finding can fix that one only. A field or a tag without a finding gives an empty repair.
- **`left` is what still has a fix after the plan**, in the notes that `--note`, `--type`, and
  `--skip` leave in. A finding without a fix is not there: it needs a person.

## What changed for a caller

- `leftBehind` also names the files in a folder for one note that has another name than the note. With
  `note_folder`, `Areas/House/Home.md` goes to `Areas/Home/Home.md`, and the other files stay in
  `House`. This also holds for `edit` and `rename`. The files of a general folder, such as `Inbox`, are not named.
- A Markdown link whose path has parentheses, balanced or escaped, can be rewritten. A move of
  `Launch (Project).md` stopped with `ER-10` before, when such a link reached it. So did a new name with a
  space, `é`, or a bracket for a link in `<…>`. Its path is now encoded as a URI needs it (`NL-6`). This also
  holds for `edit`, `rename`, and `retype`.
- A report has more members `fix`. A comparison of conformance reports ignores them.
- For a fixed name with an optional folder of the note, the fix keeps that folder, as `edit` does.
- On a disk that ignores case, a plan that would put notes in two new folders whose names differ only
  in their case is refused (`ER-14`). The disk made one folder of them, so some notes got a wrong path.
  This is in the shared plan, so it also stops `edit`, `rename`, and `retype`.

## Limits

- `repair` does not convert a value, complete the other side of a link, remove an unknown field, add
  a heading, or choose a value. More than one answer can be right there.
- One moved note can make a dead link or an ambiguous name reach a note. When that note breaks a rule of
  the link, the move is left out. When a place reads the link, a second repair can file that note.
- A note gets nothing when one of its new values causes a problem, also when its other fixes could be done
  alone. `--rule` does the other ones. Only a move is left out alone, when the values of the note do not ask for it.
- A second repair can do more when `skipped` had a move. On a disk that ignores case, a note cannot
  move to `Projects/` before the last note left the folder with the name `projects`. A note whose
  place depends on its own place stays, and so does a note that is stored beside it.
- A chain of notes in which each place needs the next one takes one more plan for each level when the last
  place is not free: 200 levels take about 20 seconds.
- A list on one line is written with one item on each line when it changes, as with `--set`, unless
  it has a comment.

Sources: [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md),
[Validation Reports](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/conformance-and-roadmap.md#validation-reports).
