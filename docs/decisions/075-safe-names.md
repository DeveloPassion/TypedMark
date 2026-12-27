# Safe names and line 0.4

Status: 2026-12-27. Implements specification line `0.4`
(DeveloPassion/TypedMarkSpecification#223). Extends the
[line 0.2 decision](071-line-0.2.md).

## Decision

- **One function gives the name.** `safeName` in `src/storage.ts` follows the steps of the
  safe-name table (`NTS-200`) in their order. The validator, the writers and the
  automation check all resolve a path through it, so they agree.
- **The line of the type decides.** `{title:safe}` in a type of an older line stays an
  unknown format (`NTS-127`). The other rules of `0.4` that a validator reads are those of
  `0.3`.
- **The title stays.** An edit of the title moves the note to its new safe name and
  rewrites the links to it. Nothing writes the safe name into the title.
- **The writer rules are not all here.** Creation, hard deletion, and text under a heading
  (`ER-28` to `ER-46`) come with the commands that do them, first with #94.
