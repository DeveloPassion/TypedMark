# Update a collection that has several source systems

Status: 2026-12-25.

## Decision

`bun src/cli.ts update <collection> --from <old-system> --to <new-system>
--source <other-system>... --schemas <dir> [--write]` moves one source system of
a collection to a newer release. `--source` names the folder of each other source,
at the version that `composition.sources` records. The plan stops when one is
missing. The rest of the flow is that of [`update`](058-collection-updates.md).

The other releases are necessary. The collection does not record which source
brought a file, so a type that two systems share looks like a type of the
updated one, and the update would change or remove it. With all releases, the
command composes the sources twice in memory, with the old and with the new
release (`SCE-111`). The difference between the first result and the collection is
the local contribution (`SCE-73`). [`add`](060-add-a-system.md) needs no old
release, because it only adds.

### Files

- The later source wins, as in [`compose`](059-system-composition.md), and the
  collection wins over both (`SCE-57`). When the collection holds the version of
  the updated source although a later source has one, that choice of the user stays,
  and the file follows the updated source.
- Unchanged means one of the forms that `instantiate`, `compose`, and `add` write:
  the bytes of the release, or its canonical form. A comment that the user added is
  a local change.
- The source from which the collection was instantiated keeps its license files at
  the root, its `history.md`, and its publishing fields. Every other source has
  `licenses/<source>/`, and no history in the collection. That folder tells the two
  apart, so a system that joined a collection with `add` also updates correctly.
- A file that would come from another source than before is a question, because no
  history connects the two (`SCE-156`). So is a vendor key to which two sources
  begin to give different values (`EXT-28`). When that key belongs to a version that has
  no effect, the plan names it (`EXT-27`).

History operations reach only the notes of types whose schema comes from the updated
source (`SCE-116`).

### Configuration

- `mandatory_tags`, `note_type_mappings`, `exclude_paths`, and
  `default_property_sets` merge entry by entry, also with one source. An entry that
  another source brings stays. A new entry goes beside its neighbor in the release.
  When the collection changed the list, `--keep` and `--take` decide for the whole list.
  The choice is required when the release changes the order, when both sides
  replaced an entry, or when both have a mapping rule for the same notes. An item that
  stays keeps its comments.
- The defaults of `note_type_mappings` and `exclude_paths` belong to a collection that no
  source created, so a release does not remove them.
- Entries of keyed settings follow the last source that declares them (`SCE-66`).
- A setting without a merge rule, such as `timezone`, is a question when the new
  value differs from that of another source.
- Two versions of one required extension stop the plan (`SCE-154`).

### Default property sets

The scoping of `SCE-61` is merged apart from the rest of a schema. A set that the
user gave to a type, or kept away from it, stays so, and does not count as a change
to the schema. A default that the release adds stays away from the types of the other
sources and of the collection, and the plan lists each exclusion (`SCE-63`). A default
that the collection declares itself still applies to every type (`SCE-62`). When two
sources bring the same schema, the defaults of both apply to it. When a set is no
longer a default, its exclusions go, because an exclusion must name a default
(`CM-166`).

## Limits

One source moves at a time. A list entry that the collection had before a source brought
the same one goes when the source drops it, because nothing records who had it first. The limits of `update` apply, such as changes to property
sets and renamed note types. An old release that is no longer available makes the
update impossible, so a system needs a tag for each release.

## Verification

`tests/update-sources.test.ts` updates a collection of the meeting management system
and TypedMarkExample, both pinned in CI, and covers shared types, choices, lists,
settings, and default property sets with small fixtures. No golden vectors: writer
behavior is outside the vector contract, as in
[decision 040](040-edits-and-renames.md).
