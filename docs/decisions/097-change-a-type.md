# Change a type of a collection, and migrate its notes

Status: proposed, 2027-01-01. Extends the [edits decision](040-edits-and-renames.md), the [inverse-link decision](062-inverse-links-on-edit.md), and the [decision about `delete` and `capture`](096-delete-and-capture.md). Refs #99.

A person adds, renames, or removes a field of a type, changes its kind, its storage, or its headings, and sees what happens to the notes before anything is written. Today only `update` changes notes after a change of a type, and only between two releases of a system. Who changes `.typedmark/schemas/task.md` by hand gets a finding in every note, or none where something stopped working.

No code exists yet. The numbers below come from a prototype on top of version 0.26.0.

## Decision

### The request

- **The request is the changed text of the artifacts, and the answers that a comparison cannot see.** One planner in the engine, `planTypeChange(reading, request)`, serves an editor, a form, and a terminal:

  ```ts
  interface TypeChangeRequest {
    /** The artifacts as the caller wrote them. Null takes one away. */
    artifacts?: Array<{ path: string; content: string | null }>;
    /** `type` is a note type or a property set. */
    renames?: Array<{ type: string; from: string; to: string }>;
    /** `type.field`: the stored values go away. */
    drop?: string[];
    /** `type.field`: the value for each note that needs one. */
    values?: Record<string, unknown>;
    /** The value for one note. It goes before `values`. */
    notes?: Array<{ path: string; set: Record<string, unknown> }>;
    /** `type.field`: read each old value as the text of the new kind. */
    read?: string[];
    /** The digest of the list of new problems that the caller saw. */
    accept?: string;
  }
  ```

- **An operation is a way to write that request, and no second planner.** `typeText(reading, operation)` turns "rename `due` of `task` to `deadline`" into the new text of the schema and the entry in `renames`. A form calls it for each of its buttons, and the command `change-type` for `--rename task.due=deadline`. `--file .typedmark/schemas/task.md=new.md` gives a whole text. `--drop`, `--value`, and `--accept` are as in `update` and `delete`. Without `--write`, nothing is written.
  One option for each change operation was the other candidate. It has no place for a new description, a comment, or the order of fields, and a person with an editor has to say again what the text says already.
- **The comparison gives the operations of `history.md`.** The planner compares the artifacts before and after, and names each difference with an operation of the specification (`SCE-108`). The migration runs on these operations, so a change of one's own and a release of a system mean the same.
- **A field that is gone beside a field that is new is never guessed to be a rename** (`SCE-117`). The plan stops and asks for `renames` or `drop`. Equal definitions make the message propose the rename.
- **The artifact keeps every byte that nobody changed.** The text of a caller is written as it came. Where the planner changes a name itself, it cuts at the place of the name in the YAML text, reads the result again, and compares it with the data that it wanted, as `upgrade` does for versions. `editFrontmatter` is not enough: a rename inside `frontmatter` moved the field to the end, and changed the form of the fields beside it.

### The operations

| Change | First version | Reason |
| --- | --- | --- |
| `add_field` | yes | A default value, a generated value, or null; else the plan asks for a value (`ME-3`, `MN-306`). A `computed` or `from_date` field is derived for each note. |
| `remove_field` | yes, with `drop` | Without `drop`, the plan stops and says how many notes have a value (`ME-15`). A field that no note stores needs no word. |
| `rename_field` | yes | The value, the comment, and the place in the note stay (`ME-5`). Two names can swap in one request. |
| `change_field` | yes | The notes are judged again (`ME-7`). |
| `retype_field` | yes | Exact, lossless, and conditional kinds by the table. An incompatible pair needs `read`, `values`, or `drop`. |
| `change_storage` | yes | The notes move, and links follow (`ME-9`). |
| `change_headings`, `change_relationships` | yes | The notes are judged again, and no body changes (`ME-11`). |
| `change_note_type` | yes | Mandatory tags are added and never removed (`ME-21`, `ME-22`). `extends` and property sets change through the fields that they bring. |
| `change_template` | yes | No note changes (`ME-10`). |
| `add_note_type` | yes | Refused when a mapping of today gives an existing note the new type by surprise: the preview names these notes, and `accept` takes them. |
| The same on a property set or an abstract type | yes, in its own slice | `ME-2` and `ME-50` to `ME-52` say which notes. A type that declares the field itself keeps it. |
| A nested field, such as `address.city` | later | The history can name it (`SCE-103`), and no function changes a nested key of a note in place. Refused, and the message says so. |
| `remove_note_type` | only without notes | See below. |
| `rename_note_type` | later, in its own slice | See below. |
| `rename_property_set`, and the removal of one | later | They touch no note, only the types that name them. The planner can add them without a new engine. |
| Views, datasets, automations, `typedmark.md` as the change itself | no | They are no types. They change here only to follow a name. |

- **A type goes away only when it has no notes.** `ME-13` gives the operation no effect on a note. So each note would have a type that does not exist: an error in every one of them (`CM-114`), and nothing checks or files it any more. A person expects one of three things: the notes become another type, they stay as plain notes, or they go. Each is an operation that exists or is planned, and the person has to choose. The refusal counts the notes and names `retype`. What names the type stops the plan too.
- **A rename of a type is a change of more than its notes.** `ME-8` covers the stored `note_type`, the places, and the links. It is silent about `extends`, `targets`, `allowed_note_types`, mappings, views, automations, the template that has the name of the type, and expansions. A schema and notes that were renamed by hand gave an error in 11 of 15 trials. The template gave none: it just stops being the template of the type. `update` refuses the operation today. The rule for references below fits it without a change, so it is a slice of its own after the first version, and then `update` gets it too.

### What follows a name

Each place reads the field for a set of types. The list is from the JSON Schemas, and each line was tried with the field renamed in the schema and in the notes only.

| Place | After a rename by hand | `update` today | Planned |
| --- | --- | --- | --- |
| `inputs`, `conditions`, storage patterns, `archive`, affixes, `computed`, `from_date` of the type | error | comes with the release | follows |
| `inverse` in the other type | error | comes with the release | follows |
| `frontmatter_remove` in a type below | error | open point | follows |
| A type below that declares the field itself | **no finding** | keeps its own field | keeps it, and the preview says so |
| Keys and markers of its templates | error | open point for a local one | follows |
| `select`, `mapped_field` of a view or dataset | error | open point | follows |
| `where` of a view or dataset | **no finding, and the view is empty** | **the same** | follows |
| A view of two types, one with the change | **no finding, and a column is empty** | the same | open point |
| `changed`, `when`, `field`, `values` of an automation | error | open point | follows, or an open point for two types |
| `note_type_mappings` that read the key | **no finding, and the notes have no type any more** | the same | open point |
| `archive_markers` | error, in a wrong folder | open point | open point |
| `scaffold.notes[].values` | **no finding** | not of a collection | follows |
| An expansion in a note: `self_field`, `note_field`, `relationship`, `query` | error | **open point without a way out** | follows |
| A translation of a field without a label | **no finding** | the same | named |
| A vendor key (`x_`), a `.base` file, a query of a plugin | **no finding** | the same | named when the name occurs there |
| A kept block of a re-typed note | no finding | the same | stays: it tells what was |

- **A reference follows when every type that it reads has the change, and stays when none has it.** When some have it, the plan stops, and the caller gives the new text of that artifact in the same request. A column keeps its name (`as`), so the presentation, the order, and what a program reads stay as they are.
- **A mapping reads a key before the note has a type** (`CM-103`), so no rule can say whose key it is. The plan asks for the text of `typedmark.md`, which the request takes for this purpose only.
- **The findings are not enough to prove a rename.** Nine of the 33 references that were tried give no finding. So the planner also compares, before and after: the type of each note, whether it is archived, and the rows of each view and dataset that reads a changed type. Two managed notes of three lost their type in one trial without a word. A difference that no operation explains stops the plan.
- **The marker of an expansion follows too,** and nothing else in the body of a note. An `auto` region gets its new text (`ER-47`), and a `manual` one that gets another text is an open point (`ME-35`).

### Notes that are not valid

- **An old error never stops the change.** `update` refuses as soon as one note of the collection has an error, also of another type. Here only what the change adds counts.
- **An old error goes with its field.** `due: soon` is no date, and so is `deadline: soon`. The planner gives the old findings the new name before it compares, or each of them would be new. A note that could not be filed before keeps its place, and the preview names it.
- **Each new problem is one of three kinds.**
  1. *A value is missing or cannot be converted*: an answer is needed, for all notes, for one, or `drop` (`ME-3`, `ME-41`). No `accept` passes it.
  2. *A stored value, a heading, or a relationship breaks the new rule*: the text says that it is reported (`ME-7`, `ME-11`). The caller changes the value, or accepts the list. `accept` is a digest of the whole list, as for `delete`, so a problem that came later is not accepted.
  3. *An artifact gets a new error, two notes would have one path, a link would reach another file, or an immutable value would change*: the plan stops. Only another request helps.
- **Warnings never stop.** They are counted by kind. A new `inverse` gives one for each link without its other side, and the preview names `repair` for them.
- **A note that has the new name already is an open point.** Two keys with one name make the whole frontmatter unreadable. The person gives the value for the note, or drops one of the two.
- **Nothing of a note goes without `drop`.** A value that a caller replaces through `values` counts as dropped, and is in the preview with its old text.
- **A type with an error can be changed,** since this is how it gets well. Its notes have no known fields then. So the plan only writes the artifacts and lists the findings, and refuses `renames`, `drop`, and `values` until the type is valid.

### A type that came from a system

- **The change is a local override, and nothing records it.** `composition.sources` stays. `SCE-73` finds the difference by a comparison.
- **What the next update does** was tried with `action-management` 0.3.0 to 0.5.0, and with five releases made for it. In the collection, `due` of `task` was `deadline`, in the type, the template, two views, and seven notes.

| The release changes | Result |
| --- | --- |
| only versions (0.4.0 to 0.5.0) | The update goes through and keeps the four changed files. |
| the storage of each type (0.3.0 to 0.4.0) | One conflict, for the type. `--keep` keeps the old storage of `task`. `--take` wants to delete `deadline` in each note, and then the kept template and views stop the plan. |
| one more field in `task` | A conflict. `--keep` leaves the new field out without a word about it. `--replace` with a text that has both works, and adds the field to the seven notes. |
| only the description of `task` | A conflict. |
| `due` to `deadline` as well | No conflict. A note that still has `due` is migrated. |
| `due` to another name | Four conflicts. |
| a type that the collection removed | A conflict, and `--keep` leaves it away. |

- **So a person keeps the change, and loses the easy updates of that one file.** No value is lost without `--drop`. The preview says it in one line: this type comes from `name@version`, and an update that changes it will ask. A merge of one artifact by its keys would take most conflicts away. It is a change of `update`, and a slice of its own.

### History and version

- **A collection that is no system records nothing.** Without `version` there is no release to record (`SCE-97`, `SCE-100`), and nobody replays the changes. A collection that came from a system has the `history.md` of that system, and a line there would be a conflict in the next update.
- **A system gets its lines, and decides when.** When `typedmark.md` has a `version`, the plan has `history`: the operations as they stand in `history.md`. `--record 0.6.0` writes them and the version in the same operation: into the last entry when it has that version, and else into a new one. Without the option nothing of this is written, and a warning shows the lines, because `validate` does not notice a history that is behind (`SCE-107`).
- **A pre-release version is the place for changes that are not published.** `0.6.0-dev.1` in both files is valid today.

### The preview

The plan has these parts, and a command prints them in this order:

1. The operations, each with its number of notes.
2. The artifacts that change, as a diff, and why: written by the caller, or follows a name.
3. The notes by kind of change, such as "`due` is `deadline` now", "gets `effort: 1`", "moves", "only links change": the number and three examples. A dropped or replaced value has its text in the examples.
4. The open points, grouped by kind and field, with the number of notes, three examples, and the answer that closes them.
5. The findings before and after, by code, and the list that `accept` stands for.
6. What does not follow: translations, bases, other programs.
7. What a next update of its source will ask, and the lines for `history.md`.

With 2,000 notes of a type, a terminal prints about 40 lines. `--json` has every note, and `--list` prints every path. An app gets the plan as data: groups that open, and the diff of one note from `diffOf` when a person asks for it. An answer of the MCP server has the groups and the digest, and the notes page by page.

### The write

- **All of it or nothing** (`ER-14`), with the writers that exist. The artifacts, the notes, the moves, and the links are one `PlannedWrite` for `applyEdit`, `changeOf`, and `VaultWriter`. An interrupted write comes back with `update --recover`, or with the recovery of the vault.
- **Another program stops the write.** The plan depends on every note, so a difference in any file before the start refuses it. During the write, each file is compared once more before it is replaced, and everything goes back when one changed. In a folder that a sync program watches, a long write can lose this race and has to start again.
- **The size sets the limit, and not the plan.** A folder takes 9 ms for each note: 18 seconds for 2,000, and three minutes for 20,000. The preview says how long the write can take from 1,000 files, and a caller gets the progress. There is no write in parts. Half of a renamed field is the state that this record wants to prevent.

### One engine

- **About 400 of the 1,497 lines of `src/update.ts` are a migration.** `migrateNote`, `refile`, `reachedTypes`, `inheritedFrom`, `withMandatoryTags`, `valueOption`, and the comparison of two inventories serve both. The rest stays in `update`: the merge of three states, `--keep`, `--take`, `--replace`, the sources, and the replay of `history.md`.
- **The shape:** `src/migration.ts` in the engine, without Node.

  ```ts
  migrate(reading, { artifacts, operations, answers, inherits }): {
    contents; moves; counts; unresolved; before; after;
  }
  ```

  `update` gives the operations from the history, and `planTypeChange` those from its comparison. What is an open point is the same in both. Whether an old error stops is the choice of the caller.
- **Commits that change no behavior, before the first slice:**
  1. A `CollectionFiles` that answers with planned files over the ones of a disk. `planned` of `modelOf` is for notes only: a schema there is read as a second file with the same path (`CM-622`).
  2. `migrateNote` takes and gives a text, and not a path in a stage.
  3. `refile` takes a `Reading`, and gives a plan and does not write it.
  4. The comparison of inventories and the functions above move to `src/migration.ts`, and `scripts/check-engine.ts` holds them to the rules of the engine.
  5. The cuts at places of a YAML text move from `upgrade.ts` to a file of their own, with keys as well as values.

  After each of them, `update` gives the same plans and bytes as 0.26.0 on the released systems and on the cases of its tests.

## The slices

Each one can be merged alone, in this order.

1. **The five commits above.** Test: the same plans as 0.26.0.
2. **Rename a field of a concrete type**, with everything that follows a name, in the engine and as `change-type --rename`. It is what hurts most by hand. Any other difference is refused with its operation. Tests: one case for each line of the table of references; old errors; a name that exists already; a swap; two types in one view; the comparison of types, archived notes, and rows.
3. **Add, remove, and change fields**, with `--file`, `--drop`, `--value`, and `accept`. Tests: each kind of default, generated, and derived value; the three kinds of problems; a list that changed after it was accepted; a type with an error.
4. **Storage, headings, relationships, tags, templates, and a new type.** Tests: moves with links, two notes for one path, a note beside another one, a note folder, a back-link that is missing.
5. **Other kinds of values.** Tests: each pair of the table of conversions, `read` for text to number and back, a value that cannot be read.
6. **Property sets and abstract types.** Tests: `ME-50` to `ME-52`, with a type below that declares, removes, or takes the field from two places.
7. **`--record` for systems.** Test: a release that was cut this way, and an `update` of a collection to it, give the same notes as the change itself.
8. **The server, and the vault.** The operation `changeType` of the MCP server, the groups page by page, and the progress of `VaultWriter`.
9. **Rename a type**, and remove one. `update` takes both, and the operations of property sets.
10. **A change that was made by hand already.** The old text is gone, and the caller gives it: `--before old.md`, from a backup or a version control. The notes are then changed from that state to the one on the disk.

Slices 2 to 4 are the first version for people. 5 to 7 do not depend on each other.

## Where the text does not decide

The careful reading is planned, and each one is easy to change. Nothing here stops the slices 1 to 6.

1. Migration Effects speaks of a release of a system. It does not say that it holds for a change that a person makes in their own collection. The plan follows it.
2. `SCE-119` asks for a collection that conforms after a migration, and `ME-7` and `ME-11` for a report. For a release, both hold together, because `update` stops. Here, an accepted problem can stay, and an old error too.
3. No rule says what happens to a view, an automation, a template, or a marker that names a renamed field. `ME-32` and `ME-47` say it for a view and a dataset that go away.
4. `MN-303` asks for a new `updated_at` at each semantic change, and Migration Effects says nothing. `update` refreshes none. Planned: a note that gets another effective value or moves is refreshed. A renamed key, or an added default or null, is not.
5. No rule says when an incompatible value may be read as text of the new kind. `ME-17` asks for an explicit resolution, and `read` is one. `"3"` becomes 3, and `"three"` stays an open point.
6. No rule says what a note does that has a value under the new name already. It is an open point.
7. `remove_note_type` has no effect on notes (`ME-13`), which leaves each of them with an error. It is refused while notes exist.
8. A history has no place for changes that have no version yet. Nothing is recorded without `--record`.
9. `CM-449` asks that every field path of a view stays valid. The validator checks those of `select`, and not those of `where`. Whether that is a defect or an open point of the text, the plan compares the rows.

## Limits

- A change of the meaning of a field, such as another unit, is no change of its type. Nothing sees it.
- Views in other programs, scripts, and published addresses are not found. A name in a `.base` file or a vendor key is named and never changed.
- A field that takes its new value from two old ones needs a script, or `edit` for each note.
- A note that the collection excludes keeps the old name.
- There is no way back in one step. Before the write, the diff is complete; after it, a backup or a version control has the old state. A rename can be renamed back.
- 20,000 notes took up to 2 GB of memory in the prototype, where nothing is released between the models.

## Measurements

One run each, in milliseconds, on Windows 11 with Bun 1.4.2, in memory with notes of about 200 bytes that link to each other. Other programs ran.

| Plan of the prototype | 2,000 notes | 20,000 notes |
| --- | --- | --- |
| rename a field that the storage, the inputs, and a view read | 2,713 | 21,229 |
| a new field with a value | 2,997 | 31,257 |
| another storage: each note moves, and one link in each is rewritten | 3,318 | 36,660 |
| of these, one reading of the model | 720 to 1,413 | 7,913 to 10,617 |

| Write into a folder | Time |
| --- | --- |
| 2,000 notes changed | 18,432 |
| 2,000 notes changed and moved | 18,240 |
| 20,000 notes changed | 185,030 |

A vault was not measured. By the [earlier count](089-vault-writer.md) of about 9 calls for each text, 20,000 notes are about 180,000 calls.

## Verification

What was run for this record, against version 0.26.0, with small collections in memory and scratch copies of released systems:

- 33 references to a field and 15 to a type, each with the name changed in the schema and the notes only. Nine of the 33 give no finding.
- The prototype renamed a field that the storage, the inputs, a condition, a derived value, a template, a view, and an automation read, and two more that a computed value and an inverse field read. No new finding came, the view had the same rows, and only the lines with the name changed, with their comments and quotes.
- 16 plans of `update` between real releases, or from a real one to a release made for the trial, and 6 between small systems with a local view, an automation, an expansion, or a derived field. In the table of references, the lines for a local view, an automation, and `self_field` were run with `update`. The others follow from its code, which stops at each new error.
- A history without a version, before a version, behind the schema, and with a pre-release.
- Not run: an interrupted write of this size, a vault, a collection of real notes, and every slice, because none is built.

What each slice has to show:

- Random collections, with random types, references, and old errors: after each plan that is written, a reader that shares no code with the planner finds the old name nowhere but where the plan says so, every value of every note is there or in `drop`, and every view has the same rows after a rename.
- A rename and its way back give the same bytes.
- `planTypeChange`, and `update` to a release with the same change, give the same notes.
- A folder and a vault that stop at each step of the write.
- Copies of 2,000 real notes, with the time of each plan.

Two defects of the released `update` came up, and are not a part of this record. It takes a release that renames a field which a local view only filters on, and the view is empty afterwards. And it refuses each release that adds a `computed` or `from_date` field to a type with notes, since it never derives the value (`FDR-233`, `FDR-298`).

Sources: [Migration Effects](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/migration-effects.md), [Change History](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/systems-composition-evolution.md#change-history), [Field Conversions](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/field-conversions.md).
