# Findings that help a repair

Status: tooling only, 2026-12-26. Extends the
[edits decision](040-edits-and-renames.md), the
[retype decision](064-retype-other-notes.md) and the
[unreadable-notes decision](056-unreadable-notes.md).

Someone who used a system for the first time made the mistakes that everyone makes, and
the tool did not help to repair them (#81, #82, #83).

- **Messages name the value.** A value that is not allowed is shown with the allowed
  values, up to twelve of them. A link that does not resolve is shown as it is written
  (a long one without its middle), with the types that its field admits. A link to a note of another type names that type.
  The codes, the rules and the fields stay the same, and a consumer never reads a message
  as an identifier (`CR-36`).
- **An edit reports what it makes worse.** The report of `edit` and `rename` has
  `findings`: the errors and warnings that the collection does not have before the change,
  in the preview too. A finding that stays on a field that the edit sets is in the list as
  well, because a repair that is still wrong is not done. The plan has the findings from
  before. For a preview, the validator reads the planned files from memory; after a write,
  it reads the collection. No copy is made, and the write does not wait for the findings.
- **An edit still writes.** The findings do not stop it, and the exit code stays 0. A
  repair can need several edits, and a rename that comes before the new title is one of
  them. `retype` stops, because it changes what other notes mean.
- **A view names the notes without a type.** `untyped` in the presentation lists the notes
  that have no type and are stored below the folder or the archive folder of a type that
  the view shows. A note may have no type (`CM-72`), so the validation report says nothing
  about it. The query result does not change. A type without a folder of its own adds no
  note to the list, and neither do the other files in the folder of a note.

## Limits

- `findings` is absent when the plan is not complete, or when the collection cannot be read
  after the change. That never stops a write.
- An edit reads the collection once more. On 2,000 notes, that adds less than a second.
