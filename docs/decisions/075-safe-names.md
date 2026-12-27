# Safe names and line 0.4

Status: 2026-12-27. Implements specification line `0.4`
(DeveloPassion/TypedMarkSpecification#223). Extends the
[line 0.2 decision](071-line-0.2.md).

## Decision

- **One function gives the name.** `safeName` in `src/storage.ts` follows the steps of the
  safe-name table (`NTS-200`) in their order. The validator and the writers
  resolve a path through it, so they agree. The automation check asks only if a path can
  fit a pattern, so it accepts any name in the place of a safe one.
- **The line of the type decides.** `{title:safe}` in a type of an older line stays an
  unknown format (`NTS-127`). An edit does not move a note of such a type.
- **The title stays.** An edit of the title moves the note to its new safe name and
  rewrites the links to it. Nothing writes the safe name into the title.
- **A date part without a valid source has no result of its own.** The finding is on the
  source (`FDR-299`). The rule is a clarification, so it holds for every line.
- **The writer rules are not all here.** Creation, hard deletion, and text under a heading
  (`ER-28` to `ER-46`) come with the commands that do them, first with #94. The refresh of
  `auto` expansions (`ER-47`) is open for the writers that exist: a preview names the
  stale expansion and leaves it.
