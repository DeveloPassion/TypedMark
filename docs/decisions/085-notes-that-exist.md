# A folder of notes that exists

Status: 2026-12-29. Implements [#95](https://github.com/DeveloPassion/TypedMark/issues/95),
[#119](https://github.com/DeveloPassion/TypedMark/issues/119), and
[#120](https://github.com/DeveloPassion/TypedMark/issues/120).

## The folder becomes a collection

- **`adopt` is a command of its own, beside `instantiate` and `add`.** `instantiate` makes a new folder,
  and `add` compares a system with a collection that exists. A folder without a `typedmark.md` has nothing to
  compare, so the options of `add` for a conflict would mean nothing there.
- **It changes no note.** It writes `typedmark.md` and the files of the metadata directory, and
  nothing else (`SCE-45`, `SCE-49`). So what the notes do not meet yet does not stop it: `findings` has the
  numbers, and `notes` says how many notes have a type already. `add` and `update` still need a collection
  that conforms.
- **The collection is the one that `compose` makes**, also for one system. It is made and checked in a
  temporary folder, and its files then go beside the notes. The licenses are thus in
  `<metadata directory>/licenses/<system>/`, where they cannot meet a `LICENSE` of the folder
  (`SCE-191`), and a later `update` finds the state that the sources give.
- **The folder is never copied.** The preview reads the notes where they are, with the new files in
  memory. Only paths count for other files, so a folder with many attachments is no problem.
- **Starter notes come with `--starters`.** One whose path is taken stays out, and one that would take
  a link of a note stops the plan (`ER-10`).
- **A metadata directory without its `typedmark.md` stops the plan.** Nobody knows what its files are, and
  they would become a part of the collection.
- A folder inside another collection gives a warning, because that collection loses sight of its notes
  (`CM-546`).

## A note gets its first type

- **`retype` takes a note without a type, and a note that has the type already.** Both are the same
  question: what does this note lack for the type? `RT-1` to `RT-20` are about the way from one type to
  another, so they do not cover this, and nothing goes into a preservation block.
- **Nothing leaves the note.** A field that the type does not declare is in `undeclared` and stays
  (`MN-307`), and so does each section. The findings say what the type does not permit.
- **The plan adds what has one answer:** `note_type`, the mandatory tags, the missing required headings at
  the place of `ER-41`, an H1 when the type needs one, constant and derived values, and the place, with
  the links to the note. Headings go above a preservation block, which is the end of a note.
- **A default is not written.** It counts without that, and `ER-6` asks an edit not to store it. A required
  value without a default is asked for, and `--set` gives it. `--map old=new` gives a field of the note
  the name that the type has.
- **The note conforms after it, or nothing is written**, as for a re-typing (`RT-11`). An error on another
  note stops the plan until `--accept`.
- **Its links count as new when it had no type.** The other side of each field with `inverse` follows, and
  a note that links to it already gets its link back (`ER-30`, `ER-31`).
- **A type that a folder or a tag gives is not stored**, unless the note would lose it at its new place.
- **A note that lacks nothing is no change.** No file is written, and `updated_at` stays (`MN-304`).
- `retype` now also refuses a note that would not have the new type, because the mappings of the collection
  give it another one, or none. It wrote such a note before.

## Suggested types

`suggest-types --write` puts `note_type` into the text of each note and leaves the rest as it is. All notes are
checked together and written at once. A note that would have an error stays as it is. When a type gives another
note an error, a half of the notes at a time finds the one that brings it. `skipped` has each such note with the
reason. The command still moves nothing: `retype` does that, for one note at a time.

## A note that follows another one

`MN-303` refreshes `updated_at` for "a rename or move of the note included", and names two exceptions: a
link that only keeps its target, and a refreshed expansion. A note that moves because its place reads another
note (`ER-13`, `ER-16`) is moved, and is no exception. So it gets the time of the write, in
`edit`, `rename`, `retype`, and `repair`. When its frontmatter cannot be edited, the note still moves, and
`notCompleted` names the time that stays old. The moves of `update` keep the times, as before: a
new release of a system changes the places, and nobody changed the notes.

## Files that stay behind

`retype` has `leftBehind`, as `edit` and `rename` have (`ER-18`). Whether a folder was the note's own is a
question for the type that the note had, so a re-typing to a type without `note_folder` names the files too.

## Limits

- `adopt` cannot leave out a part of a system. `add` can, with `--keep`, in a collection that exists.
- `retype` takes one note. For many notes, a program of the MCP server can call it for each.
- An empty folder of `scaffold.folders` is not created.

Sources: [Systems, Composition, and Evolution](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/systems-composition-evolution.md),
[Note Re-typing](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/note-retyping.md),
[Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md).
