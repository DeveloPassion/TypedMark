# Values that a write completes

Status: 2026-12-26. Corrects `edit`, `rename` and `retype` (#93). Extends the
[edits decision](040-edits-and-renames.md) and the
[retype decision](064-retype-other-notes.md).

## Decision

The planner wrote the values that the caller gave and nothing else. Some rules ask for
more, and one asks for less.

- **Derived fields follow.** A write that changes a value of a note also stores each
  `computed` and `from_date` value that is not up to date (`FDR-233`, `FDR-298`). The
  validator and the writers use one function for the value. An assignment of another value
  to a derived field stops the plan.
- **The order.** A written note gets its times first, then its date parts, then its
  expressions, because each of them can read the one before (`FDR-231`). Notes on the
  other side of a relationship get the same. A title that comes from the name can change a
  derived value, and that value can change the place, so the plan repeats the two until they
  settle, and judges assigned values after that.
- **The time of the write.** The same write refreshes a stored `updated_at` and each
  declared `now_on_write` field, and adds a declared one that is absent (`MN-303`,
  `FDR-69`). An explicit null stays (`MN-305`), a value from the caller is written as it
  is, and a write that changes nothing refreshes nothing (`MN-304`). A value that is
  assigned again without a change counts as no assignment. A time inside an object changes
  only its own text.
- **Immutable values stay.** A plan stops when it would change or remove a value of an
  `immutable` field, also inside an object, an `id`, or a `created_at` (`FDR-98`,
  `FDR-102`, `MN-302`). This also holds for the other side of a relationship.
- **A note moves only for a reason.** An edit files its note again when a value that the
  storage reads changes, or when the edit archives or restores it (`ER-12`). A note that
  is in a wrong place already stays there when the edit has nothing to do with its place.
  An archive marker that reads the changed value also archives or restores the note
  (`ARC-9`).
- **A re-typing loses no value.** A value that the new type derives goes to the
  preservation block, unless the derived value is the same (`RT-4`).

The plan lists these fields in `completed`, so a preview shows them.

## Where the text leaves room

- `ER-6` forbids an edit to add keys that it does not assign, and `FDR-69` and `FDR-233`
  ask for these keys. The tool follows the two rules about the fields, because they name
  the case (DeveloPassion/TypedMarkSpecification#224).
- The renamed note is written at the time of the rename, so its `updated_at` changes. A
  note that only gets a new spelling of a link keeps its `updated_at`: the link reaches
  the same note as before. The same is true for a note that follows another one, except when
  a derived value reads its new name. Then the note is written, and completed as each other.
- A date part of a source that is no valid date stays as it is. `FDR-297` asks for null only
  when the source has no value, and the finding about the source comes first.
- A generated value that would break its own field is not written (`FDR-65`).
- An item of a list has no name, so the check of immutable values does not look inside
  lists of objects, and a time in such an item, or a missing one in an object, stays.
- A time behind an alias or in a block stays old, and the plan names it in `notCompleted`.
- An immutable value stays as a whole, also when it is an object with a time inside.
- The moves of `update` change no value, so they refresh nothing.

## Canvases and bases

A `.canvas` or `.base` file can name a note by its path or with a link. The specification
has no rule for these files, and the tool does not change them. The plan lists the ones
that still name the old place in `notRewritten`: a path, a link that reaches another place
or nothing, and in a base also the old name between quotes. It does not find a folder name
in a filter such as `file.inFolder("Projects")`.

## Verification

`tests/writer-values.test.ts`. No golden vectors, because a writer is outside of
validation reports.
