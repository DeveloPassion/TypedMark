# Update a collection to a newer release of its system

Status: 2026-12-26.

## Decision

`bun src/cli.ts update <collection> --from <old-system> --to <new-system>
--schemas <dir> [--write]` implements the update flow of the specification
(`SCE-109` to `SCE-120`). A collection with several source systems also needs
`--source`, see [decision 061](061-update-several-sources.md). The command prints the
plan by default and writes only with `--write`, when nothing is unresolved.

Both releases are arguments. A collection records only the name and version of
its source, so the old release is the only way to tell a local change from a
source change (`SCE-73`, `SCE-112`). It must match `composition.sources`.

### Governed files

Each file under the metadata directory, each license file, and each key of
`typedmark.md` is compared in three states: old release, new release,
collection. Line endings alone are not a change, and neither is another
`specification_version`, see [decision 072](072-composition-0.2.md).

- Unchanged in the collection: the new release wins.
- Changed only in the collection: the collection wins.
- Changed on both sides: a conflict. `--keep <file>` or `--take <file>` settles
  it. Files replace each other whole (`SCE-57`), so there is no merge inside one.

`--replace <file>=<reviewed-file>` supplies the contents of a governed file. It
serves a merge by hand, and a local view or schema that the release breaks: such
a file cannot be fixed before the update, because the collection must conform
then too.

`name`, `description`, and the publishing fields stay the collection's own.
`validation_defaults`, `automation_defaults`, `vocabularies`, `extensions`, and the
lists of `typedmark.md` that sources share are compared entry by entry (`SCE-66`, `SCE-153`).

### History

The operations after the old version are replayed over the old release. They must
account for every structural difference from the new one: note types, fields,
definitions, schema blocks, templates, views, datasets, automations, and configuration
(`SCE-105`). Otherwise the update stops (`SCE-156`), so a rename is never guessed
from a removal and an addition (`SCE-117`). Labels, descriptions, icons,
guidance, and discovery metadata need no operation.

### Notes

- A renamed key keeps its place, its comments, and the bytes of its value.
- A new field gets its generated value, its default, or `null` (`ME-3`). When
  none is allowed, `--value <type>.<field>=<yaml>` supplies one.
- A removed field that holds a value needs `--drop <type>.<field>` (`ME-15`), also
  when a later operation uses its name again. The old value never becomes the
  value of the new field.
- A new default for `title` does not rename a note: its file name was the title,
  and is stored as such.
- A retyped value converts only under the shared conversion rules, and `--drop`
  is the way out when it cannot.
- Newly mandatory tags are appended. Changed storage moves notes through the edit
  planner, which rewrites links.
- Operations on a type whose schema the collection keeps do not touch its notes
  (`SCE-116`).
- A stored field that ends undeclared without an operation stops the update.

Bodies are never restructured. Starter notes that only the new release has are
listed and not created (`SCE-166`, `SCE-167`).

### Safety

The plan is built and validated on a snapshot. Applying checks that every file it
touches is still the one the plan read. It then writes the new contents, copies
of the old ones, and a journal to `.typedmark-update/`, replaces each file in one
step, and removes the journal, then the folder. A failed write puts everything back. After a killed
process the folder remains, the next update refuses to start, and
`update <collection> --recover` puts the old files back. Recovery never
overwrites a file that was edited since.

## Limits

The update stops with a reason on renamed note types, property set changes, operations on nested fields, and view or dataset changes in a
collection whose notes contain content expansions. It also stops when the release
excludes fewer paths, or changes only the case of a note's path, or gives two notes names that differ only
in case. On Windows, a swap of two such names also stops. A file that
`exclude_paths` hides stays behind when its note folder moves, and is not listed.
Removing a key removes the comment lines above it (`ER-4`). A field that notes inherit
from an abstract type is migrated only when the history of the new release declares
line 0.2, see [decision 072](072-composition-0.2.md).

## Verification

`tests/update.test.ts`, `tests/update-edge.test.ts`, and
`tests/update-line-02.test.ts` cover these rules. No golden vectors: writer behavior
is outside the vector contract, as in [decision 040](040-edits-and-renames.md).
