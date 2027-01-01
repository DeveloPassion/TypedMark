# Change a type of a collection, and migrate its notes

Status: accepted, 2027-01-01; not built yet. Extends the [edits decision](040-edits-and-renames.md), the [inverse-link decision](062-inverse-links-on-edit.md), and the [decision about `delete` and `capture`](096-delete-and-capture.md). Refs #99.

A person adds, renames, or removes a field of a type, changes its kind, its storage, or its headings, and sees what happens to the notes before anything is written. Today only `update` changes notes after a change of a type, and only between two releases of a system. Who changes `.typedmark/schemas/task.md` by hand gets a finding in every note, or none where something stopped working.

What is said about trials and times comes from two prototypes on top of version 0.26.0.

## Decision

- **One planner in the engine changes an artifact and its notes together.** It is `planSchemaChange`. An editor, a form, and a terminal use it. The command is `change-schema`, and the operation of the MCP server is `changeSchema`. `retype` stays what gives one note another type.
- **The first release renames a field.** That is the change that hurts most by hand. Add, remove, storage, and the rest come in the next ones. Each release promises only what its slices do.
- **Nothing is lost or changes its meaning without a yes to exactly that.** The yes is a digest of everything that the person saw.
- **An old error stops nothing, and what the tool cannot reach is said.**
- **All is written or nothing,** and `update` uses the same migration.

### The request

The request is the changed text of the artifacts, and the answers that a comparison cannot see:

```ts
interface SchemaChangeRequest {
  /** The state after the change, as the caller wrote it. Null takes the file away. `before` is the digest of the text that the caller started from. */
  artifacts?: Array<{ path: string; content: string | null; before?: string }>;
  renames?: Array<{ type: string; from: string; to: string }>;
  /** `type.field`: the values that have no place after the change go away. */
  drop?: string[];
  /** `type.field`: the value for each note that has none and needs one. */
  values?: Record<string, unknown>;
  /** `type.field`: after another default, `write` the old one into the notes without a value, or let it `change`. */
  defaults?: Record<string, "write" | "change">;
  /** Another name for one value of a field. */
  replace?: Array<{ type: string; field: string; from: unknown; to: unknown }>;
  /** `type.field`: read each old value as the text of the new kind. */
  read?: string[];
  /** Answers for one note. They go before the others. */
  notes?: Array<{ path: string; set?: Record<string, unknown>; drop?: string[]; leave?: true }>;
  /** Answers for an expansion in a note; without `id`, for all of the note that are open points. */
  expansions?: Array<{ path: string; id?: string; do: "refresh" | "eject" | "leave" }>;
  /** The digest of everything that the person agrees to. */
  accept?: string;
}
```

- **Every name has one time.** `from` and `drop`, also the `drop` of a note, are names before the change. `notes[].drop` names the keys that are in the file on the disk, also when the schema has the new name already. `to`, `values`, `defaults`, `replace`, `read`, and `set` are names after it. So `drop: ["task.due"]` is the old field, and `values: {"task.due": 3}` the new one, when `due` becomes `deadline` and another `due` comes.
- **All renames happen at once.** Two names can swap, and `a` to `b` with `b` to `c` is one step.
- **The text of a caller is the state after the change.** It is written as it came, and the planner changes no name in it. Names follow only in files that the request does not give. When the text says `inputs: [due]`, that is the new `due`.
- **A text from an older file is refused** (`ER-14`). A form that opened at 10:00 must not write over the schema that a sync program brought at 10:05. Each preview shows the digest for `before`.
- **A type is a note type, and a property set is `set:dated`,** in every part of the request. Both can have one name.
- **`typedmark.md` is in the request for three things only:** mappings and archive markers that read a renamed key, and what the new artifacts need in `extensions` and in `vocabularies`. Every other difference in it is refused.
- **An operation is a way to write a request, and no second planner.** `schemaText(reading, operation)` gives the new text of the schema and the entry in `renames`. A form calls it for its buttons, and the command for `--rename task.due=deadline`. An option for each change operation has no place for a comment, a description, or the order of fields.
- **A terminal can say all that an app can.** `--request file.json` takes the complete request. The usual parts have options: `--rename`, `--file <path=new-file>`, `--drop`, `--value`, `--default`, and `--accept`. Without `--write`, nothing is written.
- **The comparison gives operations of `history.md`** (`SCE-108`), and the migration runs on these. A field that is gone beside one that is new is never guessed to be a rename (`SCE-117`): the plan stops and asks for `renames` or `drop`.
- **An artifact keeps every byte that nobody changed.** Where the planner changes a name, it cuts at the place of the name in the YAML text, reads the result again, and compares it with the data that it wanted, as `upgrade` does. `editFrontmatter` moved a renamed field to the end, and changed the form of the fields beside it.
- **A schema that has the new name already is the normal case.** Obsidian is where people edit it. When the schema has `deadline` and no `due`, `--rename task.due=deadline` changes the notes and the references. The planner takes the names back in memory, in each file, and uses that as the state before. The old field gets the definition of the new one. So it also works when the hand-made schema has an error because its `inputs` still say `due`, and when some notes have `deadline` already.

### The answers

- **`drop` takes only values that have no place after the change:** those of a field that goes away, and those that the new definition does not take. It never takes the others. A value that broke the old definition in the same way is no reason for `drop`. A `drop` that could take nothing by this rule is refused, as for a field that only gets another name.
- **`values` goes only to notes without a value.** Where a stored value would be replaced, the plan also needs `drop` for the field, or `notes` for that note. So `--value task.pages=0` leaves "three" an open point.
- **A note with both names is an open point,** also when they differ only in case, because Obsidian shows one of two such keys. The answer is for this note alone: `notes: [{path, drop: ["due"]}]`, or `["deadline"]`, or a `set` with both dropped.
- **A changed default asks.** Each note that stores nothing would say "done" and not "open", without a finding. The plan gives both answers, to write the old value into these notes or to let it change, and chooses none.
- **A new field keeps what a note has under its name.** A stored value is judged like each other one. No default and no `values` replaces it.
- **`replace` gives one value of a list another name:** `active` becomes `doing` in the notes, and in each view, automation, condition, and default that compares the field with it. Without `replace`, the preview names each place that still has a value that left the list. An automation that waits for it never runs again, and no finding says so.
- **`read` takes a value only when its text comes back from the new value as it was.** `"3"` becomes 3. `"007"`, `"1.50"`, and `"three"` stay open, and the preview has the value that they would get.
- **An answer closes something.** An answer for a note or an expansion is taken only when this note or expansion has an open point or a new problem that it closes. Every other one is refused, and named. So `set` is no `edit` without its rules for inverse links and immutable values.
- **Each kind of open point names the key of the request that closes it.** A slice that can give an open point has its answer.

### One yes

- **`accept` is the digest of everything that the person has to agree to:**
  1. each stored value that goes or is replaced, with its note and its text,
  2. each effective value that becomes another one and is not in the request, such as another default, or an inherited field that comes out from behind a renamed one,
  3. each note that gets or loses a type, or that is archived or not any more,
  4. each marker of an expansion that is ejected, with its text,
  5. each new problem that may stay.

  Each line of the digest has the text of the entry as it stands in the file, with its comments, also for a problem. A problem without a field has its message. So a yes to a 7 over a limit of 5 is no yes to a 900, and a comment that goes with a value was seen.
  A plan with one of these is written only with its digest. `drop`, `values`, and the others are answers, and no yes. When a sync program brings 40 more notes with a `due` after the preview, the digest is another one.
- **A plan with none of these needs no yes.** That is a rename without a surprise.
- **On a terminal, `change-schema --write` shows the plan and asks.** A yes there stands for the digest of this plan, and the write starts from the same plan. Without a person at the terminal, `--accept` is needed. A refusal because a file changed names the file.

### What is compared

- **The findings cannot prove a change.** Of 33 references to a field, 9 gave no finding after a rename by hand. So the planner compares before and after:
  1. the type of each note, and whether it is archived. A rename alone may change neither.
  2. the effective value of every field of every note. Each difference that is not in the request is a line of the preview, by field, old value, and new value, and a part of `accept`.
  3. the rows of each view and dataset, with their values. Rows that come or go are listed for every operation. After a rename alone there may be none, so they stop it.
- **Rows stop a rename only when no answer explains them.** A row that differs because of an answer for its note, or in a view or dataset whose text the request gives, is a line of the preview. The same holds for a type or an archived state when the request gives `typedmark.md`, and then each such note is in `accept`.
- **Derived values are made again after all operations** (`FDR-233`, `FDR-298`), not only for a new field. Another `computed` expression changes every note, and each change is a line.

### References

- **Each place has its own set of types:** that of the nearest `note_types`, of the created type, or of every type whose effective schema has this block. Of these types, those that declare the field count.
- **A reference follows when all of them have the change, and stays when none has it.** Otherwise it is an open point, and the caller gives the new text of that file. So it is when another type of the place has the new name already, because the view would begin to read it. A column keeps its name (`as`).
- **An `inverse` has one name for all its targets.** When only one of two targets has the change, no new text helps. The open point asks for the same rename in the other type.
- **A mapping or an archive marker reads a key before the note has a type** (`CM-103`), so nobody can say whose key it is. The plan asks for the text of `typedmark.md`.
- **In a note, the marker of an expansion follows,** and nothing else of the body. The exception is `note_field`: `ER-49` lets a writer change only the link of such a marker. Until the specification says more, it is an open point with two answers. `eject` keeps the text and takes the marker away (`RHT-108`), and `leave` keeps an expansion with an error, which is a part of `accept`. Without `id`, the answer is for the expansions of this note that are open points, and for no other. Edition 0.6.0 is planned to change this rule, and then the field follows as in the other markers.
- **A `manual` expansion whose text would change** because of another view or dataset needs `refresh`, `eject`, or `leave` (`ME-35`, `ME-46`). One that was only moved can stay as it is (`ER-47`).

### Notes that are not valid

- **An old error never stops the change.** `update` refuses as soon as one note of the collection has an error. Here only what the change adds counts. The comparison gives an old finding the new name of its field first, or `deadline: soon` would be a new error.
- **A note that the planner cannot read is an open point.** That is a note with broken frontmatter whose text has the type or the old name, and each note of a type with an error that the change reaches through `extends` or a property set. An artifact with an error that names the field is one too. A person repairs it, or leaves it with `leave`. Otherwise it would keep the old name in silence, and its value would be an unknown field after the repair.
- **A type with an error can be changed,** since this is how it gets well. Only its text is written then. `renames`, `drop`, and `values` for it are refused until it is valid, except when the rename itself is what makes it valid.
- **A new problem is one of three kinds.**
  1. *It needs an answer:* a value that is missing, that cannot be converted, or that breaks the new definition after a conversion (`MN-306`, `ME-18`, `ME-39`, `ME-41`). The items of a list count here too. No `accept` passes it.
  2. *It may stay:* a value that was not converted, a heading, or a relationship that breaks a new rule (`ME-7`, `ME-11`). It is changed, or is in `accept`.
  3. *It stops:* an artifact with a new error, two notes with one path, a link that would reach another file, an immutable value that would change, another type or archived state that nothing in the request explains. Only another request helps.
- **Warnings never stop.** They are counted by kind. A new `inverse` gives one for each link without its other side, and the preview names `repair`.
- **Only a note that was in its place moves.** One that a person put elsewhere stays there, and the preview names it. Each note without a place afterwards is named, and not only the first.

### Types that come and go

- **A new type is allowed.** When a mapping gives it an existing note, that note is a part of `accept`.
- **A type goes away only when it has no notes,** archived and deleted ones included. `ME-13` gives the operation no effect on a note, so each would have a type that does not exist (`CM-114`). The refusal counts them, and names `retype`, which takes one note at a time.
- **A rename of a type comes later.** `ME-8` covers the stored type, the places, and the links, and says nothing about `extends`, `targets`, `allowed_note_types`, mappings, views, automations, the template with the name of the type, kept blocks, and expansions. By hand, 11 of 15 trials gave an error. The rule for references fits, and `update` gets it with the same slice.

### A type that came from a system

- **The change is a local override, and nothing records it** (`SCE-73`). A person keeps it, and loses the easy updates of that one file: the next release that changes the type asks for `--keep`, `--take`, or `--replace`. No value goes without `--drop`. The preview says this in one line with the name and the version of the source. A merge of one artifact by its keys would take most of these questions away, and is a change of `update`.

### History and version

- **A collection without a `version` records nothing.** There is no release to record (`SCE-97`, `SCE-100`), and its `history.md` is that of its source.
- **One with a `version` gets its lines, also when it has sources.** `history` of the plan has the operations as they stand in `history.md`, with `change_view`, `change_template`, `change_automation`, and the others for the files that follow (`SCE-105`). Without them, the next `update` stops. A warning says from the first release on that the history is behind, because `validate` does not (`SCE-107`).
- **`--record 0.7.0` writes the lines and the version in the same operation.** It takes only a version above the one in `typedmark.md`, or the same one when that is a pre-release. Everybody who has a published version would never get an operation that comes into it later. `0.7.0-dev.1` in both files is valid today, and is the place for changes that are not published.

### The preview

The plan has these parts, and a command prints them in this order:

1. The operations, each with its number of notes.
2. The artifacts that change, as a diff, and why: written by the caller, or follows a name.
3. The notes by kind of change, such as "`due` is `deadline` now" or "moves": the number and three examples. A value that goes has its text there.
4. The open points, by kind and field, with the number of notes, three examples, and the answer that closes them.
5. What `accept` stands for: values, types, and problems, by kind and field, and the digest.
6. Rows that come and go, and the findings before and after by code.
7. What does not follow: translations, bases, other programs, notes that stay where they are, kept values that will not come back, and places that still have the old value or the old heading.
8. What the next update of the source will ask, and the lines for `history.md`.

With 2,000 notes of a type, a terminal prints about 40 lines. `--json` has every note, and `--list` every path. An app gets the plan as data, and the diff of one note from `diffOf` when a person asks for it. An answer of the MCP server has the groups and the digest, and the notes page by page.

### The write

- **The writers that exist write one change** (`ER-14`): `applyEdit`, `changeOf`, and `VaultWriter`. An interrupted write comes back with `update --recover`, or with the recovery of the vault.
- **What is true today when another program writes too.** A file that changed before the write is seen, and nothing is written. During the write, each file is compared once more before it is replaced, and then the old files go back. That fails when a note that is written already was changed again. In a trial with 60 notes, 50 then had the new name and 10 the old one, and the work folder stopped every later write until a person moved that note away and recovered. A plugin that sets times, or a sync program, can do this in a long write.
- **So three things come with slice 2.** The collection is compared once more directly before the first note is replaced. This second comparison is an option of the change, and only `change-schema` sets it, because it reads everything. The time and the bytes of every other command stay. From 1,000 files on, the preview says how long the write can take, and asks to stop other programs. After the write, the collection is read again, and each note that came or changed during it and has an old name is in the result.
- **A recovery that takes such a state apart is a ticket of its own, #149:** the old text goes back, and the newer one stays beside it. It has to be done before a release that writes thousands of notes.
- **There is no write in parts.** Half of a renamed field is the state that this record wants to prevent.

### One engine

- **About 400 of the 1,497 lines of `src/update.ts` are a migration:** `migrateNote`, `refile`, `reachedTypes`, `propertySetFields`, `inheritedFrom`, `withMandatoryTags`, `valueOption`, and the comparison of two inventories. They move to `src/migration.ts`, in the engine and without Node. The merge of three states, `--keep`, `--take`, `--replace`, the sources, and the replay of the history stay in `update`.

  ```ts
  migrate(reading, { artifacts, operations, answers, inherits, known }): {
    contents; moves; counts; open; before; after;
  }
  ```

  `update` gives the operations of the history, and `planSchemaChange` those of its comparison. `known` are the findings before the change. `update` still refuses a collection with an old error before it calls this.
- **Commits that change no behavior:**
  1. A `CollectionFiles` that answers with planned files over the ones of a disk. `planned` of `modelOf` is for notes only: a schema there is read as a second file with the same path (`CM-622`).
  2. `migrateNote` takes and gives a text, and not a path in a stage.
  3. `refile` takes a `Reading`, and gives a plan and does not write it.
  4. `propertySetFields` takes the model, and not the disk.
  5. An open point is data: `{ kind, rule, type, field, path }`. `update` makes its texts from it, with its own options in them.
  6. These functions and the comparison of inventories move to `src/migration.ts`, and `scripts/check-engine.ts` holds them to the rules of the engine.
  7. The cuts at places of a YAML text move from `upgrade.ts` to a file of their own, for keys as well as values, and several at once.
- **Three commits that do change something:**
  1. The migration asks only about a field that an operation reaches, or whose definition in the type of the note is another one, or is gone, after the change. A field with the same definition before and after is not asked about. Today `migrateNote` goes through all fields of a note, and an old null in another one gives `MN-99`. `update` does not notice, as it refuses such a collection before. It still asks about a value whose field went away without an operation, as after `--take` and `--replace` (`ME-15`).
  2. `refile` collects every note without a place, and not only the first.
  3. Derived values are written. `update` then takes a release with a new `computed` or `from_date` field, which it refuses today.

## Tables

### The operations

| Change | In | What happens |
| --- | --- | --- |
| `rename_field` of a concrete type | slice 2 | The value, the comment, and the place in the note stay (`ME-5`). |
| `add_field` | slice 3 | A default, a generated or derived value, or null; else the plan asks (`ME-3`, `MN-306`). |
| `remove_field` | slice 3 | Needs `drop` when a note has a value (`ME-15`). |
| `change_field` | slice 3 | The notes are judged again (`ME-7`). A changed default asks. Another name for one value is `replace`. |
| `change_storage` | slice 4 | The notes move, and links follow (`ME-9`). |
| `change_headings`, `change_relationships` | slice 4 | The notes are judged again, and no body changes (`ME-11`). A required heading with another name gives an error in every note, and nothing renames the heading. |
| `change_note_type` | slice 4 | Mandatory tags are added and never removed (`ME-21`, `ME-22`). |
| `change_template` | slice 4 | No note changes (`ME-10`). |
| `add_note_type` | slice 4 | See above. |
| `retype_field` | slice 6 | Exact, lossless, and conditional kinds by the table of conversions. An incompatible pair needs `read`, `notes`, or `drop`. |
| The same on a property set or an abstract type, and another `extends` | slice 7 | `ME-2` and `ME-50` to `ME-52` say which notes. |
| `rename_note_type`, `remove_note_type`, `rename_property_set`, `remove_property_set` | slice 9 | Refused before. |
| A nested field, such as `address.city` | later | The history can name it (`SCE-103`), and no function changes a nested key of a note in place. |
| Views, datasets, automations as the change itself | no | They change here only to follow a name. |

### What follows a name

From the JSON Schemas. "By hand" is a rename in the schema and the notes only.

| Place | Types that it reads | By hand | `update` today | Planned |
| --- | --- | --- | --- | --- |
| `inputs`, `conditions`, storage, `archive`, affixes of a type | the type, or all below an abstract one | error | with the release; an open point for a local type | follows |
| `computed`, `from_date` of a type or a property set | every type with this field | error | the same | follows |
| `inverse` | its `targets` | error | with the release | follows |
| `frontmatter_remove` of a type below | that type | error | open point | follows |
| A type below that declares the field itself | itself | **no finding** | keeps it | keeps it, and is named |
| An inherited field behind the renamed one | the type | **no finding, and its default is there** | the same | a line of `accept` |
| Keys and markers of a template | its type | error | open point | follows |
| `select`, `mapped_field` of a view or dataset | nearest `note_types` | error | open point | follows |
| `where` of a view or dataset | nearest `note_types` | **no finding, and the view is empty** | **the same** | follows |
| `where` inside a relationship | the `note_types` *there* | **no finding, and the view is empty** | **the same** | follows |
| Any of these for two types, one with the change | both | **no finding, and a column is empty** | the same | open point |
| `changed`, `when`, `field` of an automation | `scope` | error | open point | follows |
| `values` of `create_note` | the created type | error | open point | follows |
| `note_type_mappings` | none yet | **no finding, and the notes have no type** | **the same** | open point |
| `archive_markers` | none yet | error, in a wrong folder | **moves the archived notes out, without a word** | open point |
| `scaffold.notes[].values` | the type of the entry | **no finding** | not of a collection | follows |
| `self_field`, `relationship`, `query` in a note | the type of the note, or the nearest `note_types` | error | **open point without a way out** | follows |
| `note_field` in a note | the type of the linked note | error | **the same** | open point, see above |
| A translation of a field without a label | | **no finding** | the same | named |
| A vendor key (`x_`), a `.base` file | | **no finding** | the same | named when the name occurs there |
| A kept block of a re-typed note | its `from` | **no finding, and its value does not come back** | the same | stays, and the preview has the number of notes |

A property set has no `inputs`, `conditions`, or storage (`CM-149`, `CM-159`). Its `frontmatter` is all that can read a field.

### The next update of the source

Tried with `action-management` 0.3.0 to 0.5.0, and with five releases made for it. In the collection, `due` of `task` was `deadline`, in the type, the template, two views, and seven notes.

| The release changes | Result |
| --- | --- |
| only versions (0.4.0 to 0.5.0) | It goes through and keeps the four changed files. |
| the storage of each type (0.3.0 to 0.4.0) | One conflict. `--keep` keeps the old storage of `task`. `--take` wants to delete `deadline` in each note, and then the kept template and views stop the plan. |
| one more field in `task` | A conflict. `--keep` leaves the new field out without a word. `--replace` with a text that has both works, and adds the field to the notes. |
| only the description of `task` | A conflict. |
| `due` to `deadline` as well | No conflict. A note that still has `due` is migrated. |
| `due` to another name | Four conflicts. |
| a type that the collection removed | A conflict, and `--keep` leaves it away. |

## The slices

Each one can be merged alone, in this order. Slices 1 and 2 are two pull requests each.

| Release | Slices | Promise |
| --- | --- | --- |
| first | 1, 2 | Rename a field, and its notes and references follow. |
| second | 3, 4 | Change a type. |
| third | 5 | A maker of systems cuts a release from these changes. |
| later | 6 to 10 | Other kinds of values, property sets, apps, and names of types. |

1. **The refactoring.** The seven commits, and then the three. Test: `update` gives the same plans and bytes as 0.26.0 on the released systems and on the cases of its tests, except for what the three commits name.
2. **Rename a field of a concrete type.** `planSchemaChange` with `renames`, `notes`, `expansions`, `accept`, and `artifacts` with `before` for the files that an open point asks for; `change-schema` with `--rename`, `--request`, `--accept`, and `--write`; a schema that has the new name already; the comparison of types, effective values, and rows; the three things about the write; the warning about a history that is behind. Every other difference is refused with its operation. Tests: each line of the table of references; names that swap; a note with both names; notes that cannot be read; a digest after another note or another value came; rows with and without an answer that explains them; answers that close nothing; an `eject` beside a marker that is not concerned.
3. **Add, remove, and change fields**, with `artifacts` in full, `drop`, `values`, `defaults`, `replace`, and `refresh`, as a view can change here. Tests: each kind of default, generated, and derived value; the three kinds of problems; a type with an error; a field that notes have already.
4. **Storage, headings, relationships, tags, templates, and a new type.** Tests: moves with links, two notes for one path, a note beside another one, a note folder, a back-link that is missing.
5. **`--record` for systems.** Before the next two, because a maker needs it for everything that came before. Test: a release that was cut this way, and an `update` to it, give the same notes as the change itself.
6. **Other kinds of values**, with `read`. Tests: each pair of the table of conversions, and texts that do not come back as they were.
7. **Property sets and abstract types.** Tests: `ME-50` to `ME-52`, with a type below that declares, removes, or takes the field from two places.
8. **The server and the vault:** `changeSchema`, the groups page by page, and the progress of `VaultWriter`. First, 20,000 notes are measured in a window of Obsidian.
9. **Rename a type**, and remove one. `update` takes both, and the operations of property sets.
10. **Other changes that were made by hand already.** The caller gives the old text with `--before old.md`, from a backup or a version control.

## Where the text does not decide

The careful reading is planned, and each one is easy to change. None of them stops slices 1 to 7.

1. Migration Effects speaks of a release of a system. It does not say that it holds for a change that a person makes in their own collection. The plan follows it, under the version that the changed artifact declares.
2. `SCE-119` asks for a collection that conforms after a migration, and `ME-7` and `ME-11` for a report. For a release both hold, because `update` stops. Here an old error stays, and a new one of the second kind can be accepted.
3. No rule says what happens to a view, an automation, a template, or a marker that names a renamed field. `ME-32` and `ME-47` say it for a view and a dataset that go away.
4. `MN-303` and `FDR-69` ask for a new time at each semantic change, which no rule defines, and Migration Effects says nothing. `update` refreshes none. Planned: a note that gets another effective value or moves is refreshed. A renamed key, or a field that is added with its default or null, is not. A lost time does not come back.
5. No rule says when an incompatible value may be read as text of the new kind. `ME-17` asks for an explicit resolution, and `read` is one.
6. No rule says what a note does that has a value under the new name already, or what a tool does with a note that it cannot read. Both are open points.
7. `remove_note_type` has no effect on notes (`ME-13`), which leaves each of them with an error. It is refused while notes exist.
8. A history has no place for changes that have no version yet. Nothing is recorded without `--record`.
9. `CM-449` asks that every field path of a view stays valid. The validator checks those of `select`, and not those of `where`. The plan compares the rows.
10. `ER-49` lets a writer change only the link of a `note_field` marker. It is read as strictly as it stands, so the field does not follow.
11. Another default changes the meaning of notes without a value, and `ME-7` speaks of stored values only. The plan asks.

## Limits

- A change of the meaning of a field, such as another unit, is no change of its type. Nothing sees it.
- Views of other programs, scripts, and published addresses are not found.
- A field that takes its new value from two old ones needs a script, or an answer for each note.
- A note that the collection excludes keeps the old name.
- A folder that changes only its case, such as `Tasks` to `tasks`, is refused, as in `update`.
- An old error hides a new one when rule, field, and note are the same.
- There is no way back in one step. Before the write, the diff is complete; after it, a backup or a version control has the old state. A rename can be renamed back, and then the files have the same bytes.
- In a collection that other programs change all the time, a long plan is refused again and again.
- 20,000 notes took up to 2 GB of memory in the prototype. The first model has to go before the third one is made.

## Measurements

One run each, in milliseconds, on Windows 11 with Bun 1.4.2, in memory with notes of about 200 bytes that link to each other. Other programs ran. This is the first prototype, without the comparison of effective values and rows.

| Plan | 2,000 notes | 20,000 notes |
| --- | --- | --- |
| rename a field that the storage, the inputs, and a view read | 2,713 | 21,229 |
| a new field with a value | 2,997 | 31,257 |
| another storage: each note moves, and one link in each is rewritten | 3,318 | 36,660 |
| of these, one reading of the model | 720 to 1,413 | 7,913 to 10,617 |

| Write into a folder | Time |
| --- | --- |
| 2,000 notes changed | 18,432, and about 9,000 in another run |
| 2,000 notes changed and moved | 18,240 |
| 20,000 notes changed | 185,030 |

A vault was not measured. By the [earlier count](089-vault-writer.md) of about 9 calls for each text, 20,000 notes are about 180,000 calls.

## Verification

What was run for this record, against version 0.26.0, with small collections in memory and scratch copies of released systems:

- 33 references to a field and 15 to a type, each with the name changed in the schema and the notes only.
- 16 plans of `update` between real releases, or from a real one to a release made for the trial, and 15 between small systems with a local file that names the field, or with a derived field. The other lines of the column "`update` today" follow from its code, which stops at each new error and looks at nothing else.
- The rules of the request in the second prototype, in 22 tests: names before and after, a swap and a chain, a new field under an old name, an answer for one note, `values` only for notes without one, both answers for a default, a digest that another note or another value makes invalid, an inherited field that comes out, a schema that has the new name already, a `where` inside a relationship both ways, `create_note`, an abstract type that reads a field of the type below, notes that cannot be read or are in another place, both answers for `note_field`, CRLF with a byte-order mark, and the same bytes after the way back.
- A write into a folder that another program disturbs in three ways.
- A history without a version, before a version, behind the schema, and with a pre-release.
- Not run: the rules about rows that an answer explains, answers that close nothing, the text of a problem in the digest, and `eject` beside another marker; `replace`, `read`, `refresh`, `--record`, property sets as the change itself, an interrupted write of this size, a vault, real notes, and every slice, because none is built.

What each slice has to show:

- Random collections, with random types, references, and old errors: after each plan that is written, a reader that shares no code with the planner finds the old name only where the plan says so. Every value of every note is there or in `accept`, and every view has the same rows after a rename.
- A rename and its way back give the same bytes, also with CRLF, a byte-order mark, comments, and an alias in the schema.
- `planSchemaChange`, and `update` to a release with the same change, give the same notes.
- A folder and a vault that stop at each step of the write, and another program that writes during it.
- Copies of 2,000 real notes, with the time of each plan.

Four defects of the released `update` came up. Their ticket is #148:

1. A local view that only filters on a renamed field is empty afterwards, without a word.
2. A local mapping that reads a renamed field gives its notes no type any more, without a word.
3. Local archive markers that read a renamed field move archived notes out of their folder, without a word.
4. A release that adds a `computed` or `from_date` field to a type with notes is refused. Slice 1 closes this one.

Sources: [Migration Effects](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/migration-effects.md), [Change History](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/systems-composition-evolution.md#change-history), [Field Conversions](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/field-conversions.md), [Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md).
