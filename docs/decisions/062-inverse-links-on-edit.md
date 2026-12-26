# Keep the inverse link in step when a note is edited

Status: implements #49, 2026-12-25. The matching rules are `ER-19` to `ER-27` of
specification 0.2.0, for the notes of both lines. See the
[line 0.2 decision](071-line-0.2.md) for what changed with them.

## Decision

A field with `inverse` stores one relationship on two notes (`RHT-296`). An edit that
wrote one of them left the other wrong, and validation then reported
`inverse_mismatch` (`RHT-299`). `edit` now plans both sides as one change: all of it
is written, or nothing (`ER-14`). Each other note gets an ordinary edit of one field.

- Only the links that the edit adds or removes have an effect. A link that stays in
  the field keeps its other side as it is, also when that side was already wrong.
  Validation reports it, and a person decides which side is right.
- The other side is the field that names the edited one as its `inverse`, on a note
  that it can link to (`RHT-297`). A field with only the same name is not changed.
- A note that a link leaves loses its back-link. A list keeps its other items, their
  order, and their comments. A field with one link becomes `null`, so its place and
  the comment of its key stay. An emptied list becomes `[]` for the same reason.
- A note that a link reaches gains a back-link at the end of its list. The link is a
  name when the name is enough, and otherwise a path from the root. It is a Markdown
  link when a wikilink cannot hold the name, such as `C#`.
- A field with one link gives up the note that it held, and that note loses its link
  too. When a meeting takes over an action of another meeting, three notes change.
- Deleted notes neither lose nor gain a link (`RHT-300`). When an edit restores a
  note, all its links count as new. They fill empty places only: a restored project
  does not take back a task that has another project now.
- A note whose storage reads the changed link moves, as after a direct edit
  (`ER-12`), and links in the new values follow every move of the plan.

## Refusals

The plan stops when the new value is not a note link, or not the right number of
links, because the other side cannot follow it. In YAML, `[[Note]]` without quotes is
such a value. The plan also stops, and says why, when the other side cannot take the
change: its field
needs a value (`MN-99`), a list or a relationship would leave its bounds (`FDR-187`,
`FDR-193`, `RHT-31`), links would form a cycle (`RHT-294`, `RHT-304`), the value has the
wrong type, the place of the note needs the link (`NTS-130`), or the frontmatter
cannot be edited. A note that was out of its bounds before can still come closer to
them. Only an error stops an edit (`ER-26`): a finding that the collection reports as a
warning or a notice, or turns off, stops nothing. A validation of the planned files finds
what only it can know, such as a condition of the other note.
An action that needs a meeting cannot be removed from the list of its meeting. The
edit that works is the one on the action.

## Interface

`src/inverse-links.ts` computes the changes, and `planEdit` applies them. `EditPlan`
gains `inverse`, with the note, the field, and the links that it gains and loses.
An edit that the frontmatter editor refuses is now an unresolved issue of the plan,
not an exception. A note with frontmatter that cannot be read stops an edit only when
one of its links must change.

## Corrections to the planner

The independent review of this change also led to corrections for every edit and rename:

- A name in a field with `targets` follows the note that the field admits. A project
  and a task with one name no longer redirect each other's links.
- Since 0.4.1, storage placeholders, starter notes, tree views, and the link check
  of `add` resolve a stored name among those types too (`FDR-163`, #58). A default
  value resolves without them, as the relationship graph does.
- Since 0.4.1, a retype or an update that would send a stored link to another note,
  because its field admits other types, stops (`ER-10`).
- Links resolve with the `id` and the `aliases` that the edit assigns.
- Frontmatter links of notes without a type follow a rename too (`ER-7`).
- A relative link to a note beside a folder of the same name can be rewritten.
- The comment of a key stays on its line when a list changes, and the comment above the
  first item leaves with that item.

## Limits

Only `edit` does this. `retype` and `update` change types and fields, and leave the
other side to validation. A computed field is never written.

## Verification

`tests/inverse-links.test.ts` moves actions between meetings of the meeting
management system, pinned in CI, and covers each point above with small fixtures.
Four series of random edits must each leave a collection without a finding. No golden
vectors: writer behavior is outside the vector contract, as in
[decision 040](040-edits-and-renames.md).
