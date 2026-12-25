# Keep the inverse link in step when a note is edited

Status: implements #49, 2026-12-25. The matching rules for the specification are
proposed in DeveloPassion/TypedMarkSpecification#213 for 0.2.0.

## Decision

A field with `inverse` stores one relationship on two notes (`RHT-296`). An edit that
wrote one of them left the other wrong, and validation then reported
`inverse_mismatch` (`RHT-299`). `edit` now plans both sides as one change: all of it
is written, or nothing (`ER-14`). The specification does not require this yet, and it
does not forbid it: each other note gets an ordinary edit of one field.

- Only the links that the edit adds or removes have an effect. A link that stays in
  the field keeps its other side as it is, also when that side was already wrong.
  Validation reports it, and a person decides which side is right.
- A note that a link leaves loses its back-link. A list keeps its other items, their
  order, and their comments. A field with one link becomes `null`, so its place and
  its comments stay. An emptied list becomes `[]` for the same reason.
- A note that a link reaches gains a back-link at the end of its list. The link is a
  name when the name is enough, and otherwise a path from the root. It is a Markdown
  link when a wikilink cannot hold the name, such as `C#`.
- A field with one link gives up the note that it held, and that note loses its link
  too. When a meeting takes over an action of another meeting, three notes change.
- Deleted notes neither lose nor gain a link (`RHT-300`).
- A note whose storage reads the changed link moves, as after a direct edit
  (`ER-12`), and links in the new values follow every move of the plan.

## Refusals

The plan stops, and says why, when the other side cannot take the change: its field
needs a value (`MN-99`), a list or a relationship would leave its bounds (`FDR-187`,
`FDR-193`, `RHT-31`), dependencies would form a cycle (`RHT-294`), the value has the
wrong type, or the frontmatter cannot be edited. A finding that the note had before
the edit does not stop it, and neither does one that `validation_defaults` lowers.
An action that needs a meeting cannot be removed from the list of its meeting. The
edit that works is the one on the action.

## Interface

`src/inverse-links.ts` computes the changes, and `planEdit` applies them. `EditPlan`
gains `inverse`, with the note, the field, and the links that it gains and loses.
A note with frontmatter that cannot be read no longer stops an edit of another note.
An edit that the frontmatter editor refuses is now an unresolved issue of the plan,
not an exception.

## Limits

Only `edit` does this. `retype` and `update` change types and fields, and leave the
other side to validation. A computed field is never written.

## Verification

`tests/inverse-links.test.ts` moves actions between meetings of the meeting
management system, pinned in CI, and covers each point above with small fixtures.
Four series of random edits must each leave a collection without a finding. No golden
vectors: writer behavior is outside the vector contract, as in
[decision 040](040-edits-and-renames.md).
