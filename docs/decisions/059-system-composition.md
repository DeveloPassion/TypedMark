# Compose several systems into one collection

Status: 2026-12-23.

## Decision

`bun src/cli.ts compose <target> --name <name> --description <text>
--source <system> --source <system>... --schemas <dir>` creates a new collection
from two or more systems (`SCE-50` to `SCE-73`). The order of the sources is the
merge order. The collection is staged beside its target, validated under strict
diagnostics, and published whole or not at all, as `instantiate` does.

### Merge

- A file under the metadata directory replaces an earlier file at the same path
  whole (`SCE-57`). `history.md` is left out (`SCE-69`).
- Configuration follows `SCE-59`, `SCE-65`, `SCE-66`, `SCE-143`, and `SCE-153`.
  When one source declares `exclude_paths` or `note_type_mappings` and another
  relies on the default, the default takes part in the merge as if it were
  written. `exclude_paths` is a list, so its merge by key is a union.
- A setting without a merge rule, such as `timezone`, applies when all sources
  that declare it agree. The report lists it when some sources do not declare it.
- Default property sets stay with the types of their source, through
  `exclude_property_sets` (`SCE-60`, `SCE-61`).
- Starter notes are created from the composed schemas, templates, and mandatory
  tags. A later starter note at the same path replaces the earlier one.

The report names the sources, every collision with its sources and winner
(`SCE-68`), every exclusion (`SCE-63`), and the settings that only some sources
declare.

### Licenses

Each source keeps its license files in `<metadata directory>/licenses/<source>/`,
because two `LICENSE` files collide. `source.md` in that folder records the name,
version, publisher, and license of the source, which the collection does not
inherit (`SCE-67`, `SCE-152`). The specification has no rule for the place yet
(DeveloPassion/TypedMarkSpecification#208).

### When it stops

Nothing is written, and every reason found at that step is listed, when:

- the metadata directories differ (`SCE-58`), or two sources require different
  versions of one extension (`SCE-154`);
- a source is named twice, or has the name of the new collection;
- two sources give different values to a setting without a merge rule;
- a type or a starter note would use a template that only another source wrote
  (DeveloPassion/TypedMarkSpecification#207). A source that brings an identical
  schema counts as an author of it;
- two paths differ only in case, because the result would depend on the disk;
- a governed file uses an explicit tag, which has no canonical form;
- the result does not conform.

### Canonical output

`src/canonical.ts` writes governed files and `typedmark.md` as `SCE-74` to
`SCE-89` and `SCE-138` to `SCE-140` define. The rules leave some cases open, and
the writer settles them this way: an empty list or mapping is `[]` or `{}`, a
string is quoted whenever plain style would not read back as the same string,
and defaults are not written out. Other files keep their bytes.

## Limits

Generated values in starter notes, such as a UUID or the current time, differ
between two runs. Governed files do not. The command creates a collection and
does not change one: updating a collection with several sources is #52, and
adding a system to a collection is #53.

## Verification

`tests/compose.test.ts` combines the meeting management system with
TypedMarkExample, both pinned in CI, and covers collisions and refusals with
small fixtures. `tests/canonical.test.ts` checks the writer, also over every
artifact of the specification fixtures. No golden vectors: writer behavior is
outside the vector contract, as in [decision 040](040-edits-and-renames.md).
