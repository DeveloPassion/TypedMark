# Findings that help a repair

Status: tooling only, 2026-12-26. Extends the
[edits decision](040-edits-and-renames.md), the
[retype decision](064-retype-other-notes.md) and the
[unreadable-notes decision](056-unreadable-notes.md).

Someone who used a system for the first time made the mistakes that everyone makes, and
the tool did not help to repair them (#81, #82, #83).

- **Messages name the value.** A value that is not allowed is shown with the allowed
  values, up to twelve of them. A link that does not resolve is shown as it is written,
  with the types that its field admits. A link to a note of another type names that type.
  The codes, the rules and the fields stay the same, and a consumer never reads a message
  as an identifier (`CR-36`).
- **An edit reports what it makes worse.** The report of `edit` and `rename` has
  `findings`: the errors and warnings that the collection does not have before the change,
  in the preview too. They come from a validation of a copy, before and after the change.
  The copy holds the Markdown files, and an empty file for each other one, because a link
  needs only its name.
- **An edit still writes.** The findings do not stop it, and the exit code stays 0. A
  repair can need several edits, and a rename that comes before the new title is one of
  them. `retype` stops, because it changes what other notes mean.
- **A view names the notes without a type.** `untyped` in the presentation lists the notes
  that have no type and are stored below the folder of a type that the view shows. A note
  may have no type (`CM-72`), so the validation report says nothing about it. The query
  result does not change. A type without a storage folder adds no note to the list.

## Limits

- `findings` is absent when the copy cannot take the change. The write then says why it
  stops.
- Two validations take time. On a collection of 2,000 notes, an edit takes about as long
  as two runs of `validate`.
