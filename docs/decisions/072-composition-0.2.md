# Compose, add, and update under line 0.2

Status: 2026-12-26.

## Decision

`compose`, `add`, and `update` follow the rules that edition 0.2.0 adds for
compositions and migrations. The version that decides is that of `typedmark.md` for a
composition, and that of the new release's `history.md` for a migration operation
(`FND-97`). Under line 0.1 the commands do what tool 0.7.0 did: they stop, and now
they also say that raising the version with `upgrade` is the way out.

### The template of a replaced schema

A source wrote `templates/<type>.md` for its own schema. When another source has a
different schema for that type and wins, that template is left out (`SCE-188`). The
report lists it in `left_out_templates` (`SCE-189`). A schema that names it, or a
starter note that names it in `from_template`, stops the composition when nothing else
brings a template at that path (`SCE-190`). A template of an unrelated source still stops
it (`SCE-195`).

Two schemas that differ only in `specification_version` count as the same schema,
because the template fits both.

Only the sources decide this. A schema of the collection itself does not count as the
winner, and `SCE-195` does not stop a collection that has its own schema. The text allows
that such a schema gets the template of a source. The tool does not do that without a word:
the template stays out, `left_out_templates` names it with `the collection` as
`replaced_by`, and `--take <template>` brings it. This also holds for a schema that the
user changed after it came from that source.

The commands that change a collection never remove a file that the user could miss:

- `add` cannot tell who wrote a template. When `--take` replaces the schema and the
  system brings no template, the plan asks: `--take <template>` leaves the old one
  out, and `--keep <template>` uses it with the new schema.
- `update` applies the rule to the old and the new state. A template that the new
  state leaves out goes with the schema that the update replaces, and the plan shows
  `remove`. When the user changed the template, it is a conflict. When the schema in
  the collection does not change, it is a question. When the collection keeps its own
  schema, its template stays too, and no template of another source arrives.
- A template that is left out in both states is a file of the collection. A collection
  that chose the schema of the updated source also follows the template of that source.

### Two lines in one collection

Artifacts of both lines can stand together (`FND-7`), so different versions no longer
stop a composition.

- A new collection gets the highest version of its sources. An existing collection
  keeps its version, also when a system of another line joins or a source moves
  (`SCE-67`). `update` warns when the release is ahead.
- A file that differs from the old release only in its versions is unchanged
  (`SCE-196`). This includes the version of an embedded query, in a view, a dataset, or
  a template. A file with a real local change is compared without its versions, and
  keeps its own.
- An update never lowers the version of a file (`SCE-197`), also when the file comes from
  another source after it, or when `--replace` gives an older version. When all files of a
  source were raised, its new files are raised too, because a view and its dataset need
  one version (`CM-521`). A template that arrives gets at least the version of its type
  (`RHT-247`). `add` does the same when the schema of the collection stays. When the
  template is the newer one, the plan stops and names `upgrade`.
- `add` leaves a template alone that differs from that of the system in the version of its
  queries only, when the schema stays. When the schema of the system arrives, its template
  comes with it. `--keep` still wins.
- The history needs no operation for a new version.
- `src/version-merge.ts` holds every version comparison of these commands.

Some combinations do not conform: a view and a dataset of two lines, or a note whose
embedded query has another version than its note type (`RHT-247`). The validation of
the result finds them, and the command then names the source or the collection to
raise first. An update does not edit the body of a note; `upgrade` does.

### Operations on abstract types

`add_field`, `remove_field`, `rename_field`, `retype_field`, and `change_field` on an
abstract type reach each note whose type takes the field from it (`ME-50`). The
history is replayed over the schemas of the collection, so each operation is decided
at its own moment (`ME-51`). A type, a nearer abstract type, or an opt-in property set
that declares the field itself is not affected. An operation on a schema that the
collection keeps reaches no note (`SCE-116`). A concrete schema that the collection
keeps still inherits, so its notes follow the abstract type.

A field that moves between an abstract type and a concrete one, down or up, keeps its
values without a question (`ME-52`). The order of the two operations makes no difference,
and the new definition must still take the value (`ME-17`). A field that is removed and
added again in one type is another field, and so is one that gets the name by a later
rename: then the plan asks for `--drop`.

`--drop` and `--value` accept the abstract type: `--drop dated.due` answers for every
type that takes `due` from `dated`. The name of the concrete type wins. Every name that a
plan advises is accepted, also that of a field that exists only between two operations.
A field that needs a value without an operation that adds it (`MN-98`) names `--value` too.

Changes of `storage`, `headings`, `relationships`, and `template` need no step of their
own: the plan compares the effective schemas before and after.

## Limits

- The history does not say what `change_note_type` changed. When it is recorded more
  than once for a type, the last one counts as the moment of a new `extends`.
- Canonical comparison does not write out defaults (`SCE-71`), so a schema that writes
  a default counts as different from one that omits it.
- A source with a `LICENSES` folder at its root that also carries the licenses of its own
  sources stops on every system, because the two folders differ only in case.

## Verification

`tests/compose-line-02.test.ts` and `tests/update-line-02.test.ts` cover the behavior under
line 0.2. `tests/version-merge.test.ts` covers the version
comparison. No golden vectors: writer behavior is outside the vector contract, as in
[decision 040](040-edits-and-renames.md).
