# Add a system to a collection that exists

Status: 2026-12-25.

## Decision

`bun src/cli.ts add <collection> --system <system> --schemas <dir> [--write]`
adds a system to a collection that already has notes. The system becomes the last
entry of `composition.sources` (`SCE-52`, `SCE-55`). The command prints the plan by
default and writes only with `--write`, when nothing is unresolved. It writes with
the journal of [`update`](058-collection-updates.md), so `update <collection>
--recover` puts the files back after an interruption.

The old releases of the other sources are not needed. The files of the collection
keep their form, comments included, and count as the collection's own. Its local
artifacts win over every source (`SCE-57`), and a user cannot see which of them
are unchanged copies, so a difference is always a question.

### Files

Each file that the system brings gets its place as in [`compose`](059-system-composition.md):
governed files in canonical form, licenses and attribution in
`<metadata directory>/licenses/<source>/`, and no `history.md`.

- A path that the collection does not have is added.
- The same content under canonical comparison (`SCE-71`) changes nothing.
- Different content stops the plan. `--keep <path>` keeps the version of the
  collection, `--take <path>` takes that of the system, and
  `--replace <path>=<reviewed-file>` supplies a merge by hand.

`--keep` also leaves out a part that only the system has, except its licenses and
attribution (`SCE-152`). The plan names each vendor key whose value is lost
(`EXT-27`).

### Configuration

- `mandatory_tags`, `note_type_mappings`, `exclude_paths`, and
  `default_property_sets` grow at the end, so the mapping rules of the collection
  are evaluated first. The defaults of absent keys take part.
- An entry of `validation_defaults`, `automation_defaults`, or `vocabularies`, and
  any other key, is added when the collection does not have it. Another value
  is a question, as for files.
- Required extensions are combined; two versions of one extension stop the plan
  (`SCE-154`).

Paths such as `typedmark.md#mandatory_tags` name these parts for `--keep` and
`--take`. The plan shows each added value, because it applies to every note.

### Default property sets

The defaults of the system stay away from the types of the collection, through
`exclude_property_sets` (`SCE-60`, `SCE-61`). In the other direction, a collection
with sources does not record which defaults came from them (`SCE-60`) and which
are its own (`SCE-62`). The plan stops and asks: `--apply-set <set>` gives a default
to the new types, `--exclude-set <set>` keeps it away. Without sources, every
default is the collection's own and applies. One order serves all types (`SCE-59`), so
the plan warns when the system has another one.

### Notes

- No note changes type or loses its type, and no file becomes excluded. The plan
  stops.
- A link of an existing note keeps its target. A new identifier or a new note can
  win over the old one, and then the plan stops (`ER-10`).
- The plan lists each field whose effective value changes without an edit, for
  example through another default, with the number of notes.
- A note without a type that the new mapping rules match is listed as managed. It
  must conform.
- Existing notes get the newly mandatory tags at the end of `tags` (`SCE-144`), and
  the plan lists them.
- A taken schema must fit the notes as they are. There is no history between
  the types of two systems, so nothing is migrated (`SCE-156`). A stored field, at any
  depth, that the new schema does not declare stops the plan.
- Starter notes are listed and not created, because they are samples. `--starters`
  creates them, except where the disk has a file. A path that the collection
  excludes, or that leads through a link or into another collection, stops the plan.

The plan also stops on a finding of error severity in the result, and when a
type or a starter note would use a template that the other side wrote
(DeveloPassion/TypedMarkSpecification#207).

## Editing frontmatter

A review of this command showed that the frontmatter editor, which `edit`,
`rename`, `retype`, and `update` share, did not recognize a key such as `dc:creator` or
`C#`. It took the line as part of the entry above, so an edit of that entry
deleted it. The YAML parser now finds the keys. A list that grows, or a mapping
that changes, keeps its comments. After each edit, the editor reads the result again and
refuses it when another key changed (`ER-1`). `add` and `update` name the file
that they cannot edit safely, such as one in flow style.

## Limits

`update` supports one source system, so a collection with two cannot be updated
until #52. The plan warns about it. Starter folders without notes are not created.
A replaced view or dataset stops the plan when notes contain content expansions,
which this tool does not refresh. A new tag or note that makes generated content
stale stops it too.

## Verification

`tests/add-system.test.ts` adds TypedMarkExample to a collection of the meeting
management system, both pinned in CI, and covers choices and refusals with small
fixtures. No golden vectors: writer behavior is outside the vector contract, as in
[decision 040](040-edits-and-renames.md).
