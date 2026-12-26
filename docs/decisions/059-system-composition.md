# Compose several systems into one collection

Status: 2026-12-26.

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
  written (`SCE-162`). `exclude_paths` is a list, so it merges as a union (`SCE-161`).
- A setting without a merge rule, such as `timezone`, applies when all sources
  that declare it agree.
- Default property sets stay with the types of their source, through
  `exclude_property_sets` (`SCE-60`, `SCE-61`).
- Starter notes are created from the composed schemas, templates, and mandatory
  tags. A later starter note at the same path replaces the earlier one.

The report names the sources, every collision with its sources and winner
(`SCE-68`), and every exclusion (`SCE-63`). It also lists each setting, and each
entry of a merged list, that only some sources declare: an excluded path or a
mapping of one source now applies to the notes of all. A collision names the
vendor keys that only the replaced file had, and a changed order of default
property sets counts as one.

### Licenses

Each source keeps its license files in `<metadata directory>/licenses/<source>/`,
because two `LICENSE` files collide. `source.md` in that folder records the name,
version, publisher, and license of the source, which the collection does not
inherit (`SCE-67`, `SCE-152`), and keeps the body of its `typedmark.md`. Licenses
that a source got from its own sources stay below its folder, in `licenses/`. Edition
0.2.0 describes this place (`SCE-191` to `SCE-194`). The composition stops when two
different files of one source would get the same path.

### When it stops

Nothing is written, and every reason found at that step is listed, when:

- the metadata directories differ (`SCE-58`), or two sources require different
  versions of one extension (`SCE-154`);
- a source is named twice, or has the name of the new collection;
- two sources give different values to a setting without a merge rule;
- a type or a starter note would use a template that only another source wrote
  (`SCE-195`). A source that brings an identical schema counts as an author of it.
  Under line 0.2, the template of a replaced schema is left out instead, see
  [decision 072](072-composition-0.2.md);
- two paths differ only in case, because the result would depend on the disk;
- two sources give one vendor key different values, in `typedmark.md` or in the
  same governed file (`EXT-28`);
- a governed file has no safe canonical form: an explicit tag, a number that would
  lose precision, or text that trimming turns into frontmatter;
- the result does not conform.

### Canonical output

`src/canonical.ts` writes governed files and `typedmark.md` as `SCE-74` to
`SCE-89` and `SCE-138` to `SCE-140` define. The rules leave some cases open, and
the writer settles them this way: an empty list or mapping is `[]` or `{}`, a
string is quoted whenever plain style would not read back as the same string,
and defaults are not written out. Other files keep their bytes.

## Limits

Generated values in starter notes, such as a UUID or the current time, differ
between two runs. Governed files do not. Source names become folder names, so a name that
Windows reserves, such as `nul`, fails there. The command creates a collection and
does not change one: updating a collection with several sources is [decision 061](061-update-several-sources.md), and
adding a system to a collection is [decision 060](060-add-a-system.md).

## Verification

`tests/compose-line-02.test.ts` covers line 0.2. `tests/compose.test.ts` combines the meeting management system with
TypedMarkExample, both pinned in CI, and covers collisions and refusals with
small fixtures. `tests/canonical.test.ts` checks the writer, also over every
artifact of the specification fixtures. No golden vectors: writer behavior is
outside the vector contract, as in [decision 040](040-edits-and-renames.md).
