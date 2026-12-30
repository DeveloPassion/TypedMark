# A collection that stays open

Status: 2026-12-28. Implements [#98](https://github.com/DeveloPassion/TypedMark/issues/98).
Extends the [server decision](080-mcp-server.md) and the
[planned-state decision](078-the-collection-as-planned.md).

## Decision

- **The model reads its files through one interface.** `src/collection-files.ts` has four questions:
  what exists at a path, what kind it is, what a folder holds, and the bytes of a file.
  `diskFiles` answers from a folder, and `MemoryFiles` from data. `readCollectionModel` and everything that it
  calls for a collection use only this interface. The list of a folder is in order of its names, so
  no answer depends on the order of a disk.
- **A stable reading is in memory.** `validate`, `describe`, `read`, `query`, and `effective-schema`
  read the files two times, compare both, and build the model from the first one. They wrote a copy to the temporary
  folder before, which took most of their time. They read only Markdown files. Of an attachment only
  the path counts, so one that another program locks no longer stops them. The import of a system still makes a copy.
- **Two names that a folder lists are two files,** also on a disk that ignores case. Windows keeps `ß.md` and `ẞ.md`
  apart, although both have one lowercase form. `MemoryFiles` ignores case only to find a name that is not there as it is.
- **A backslash in a name stays, where a disk allows it.** On Linux, `Tasks/a\b.md` stopped each command before. It is now a note
  with that path, and a pattern such as `Tasks/**` does not reach `Tasks\b.md`.
- **The work on one note is kept with everything that it was made from** (`src/note-cache.ts`).
  The parse of a note belongs to the digest of its bytes. The check of the note by itself belongs to that parse
  and to a key of the configuration and of the effective schema of its type. The links and regions of a body belong to that
  body. When a part of this changes, the work is done again. So nothing has to know which notes a change
  reaches, and an answer from the cache is the one of a fresh reading.
- **The rules about several notes run each time, on all notes.** These are links, relationships, unique
  values, numbers of notes, views, and expansions. Which notes depend on a change is hard to know: a new
  note can take the name that a link of any other note uses. These rules use parsed data, so they are the
  small part of the time.
- **`OpenCollection` is the entry for a program that stays open** (`src/open-collection.ts`). `load` takes
  the files of a folder and keeps the model when nothing changed. `set` and `delete` take one file from a
  program that hears of each change, such as an editor. One collection takes either a folder or single files: `load`
  leaves out what is excluded at that moment, and a later change of the configuration could need it. `model` gives the model of the files as they are then.
- **The MCP server has one open collection.** Each `execute` still reads the files, so an answer is never older than its
  call. Only the notes that changed are parsed again.
- **A planner still reads the folder itself.** It takes the state of the collection first, reads the files, and the write compares, as
  before. It gets only the kept work and the compiled schemas (`reuse`). So decision 078 stays
  true: no plan depends on a file that it did not read.
- **Models share objects.** A note that did not change is the same object in the next model. Nobody may change a
  model. The tests freeze the models and run the planners on them.

## Cost

One Windows machine, synthetic notes of 2 KB with links in both directions:

| | 2,000 notes before | 2,000 notes now | 20,000 notes now |
| --- | --- | --- | --- |
| The first model | 2.5 s | 0.9 to 1.2 s | 12 s |
| The next model of an unchanged folder | 2.5 s | 0.2 s | 2.7 s |
| The model after a change of one note, with `set` | 2.5 s | 0.1 s | 1.6 s |
| A plan of an edit with its findings | 3.6 s | 0.6 s | |

## Limits

- The planners, `view`, `translations`, and `suggestTypes` still need a folder on a disk. The writes need one too. A
  plugin on a phone needs a layer for them, and #45 decides that.
- A program that uses `set` gives all files, also excluded ones, and the paths as the disk lists them. A note that
  changes the case of its name is a `delete` and a `set`.
- `MemoryFiles` has no links. A caller leaves them out, as the model does.
- Corrected by [decision 088](088-planners-on-files.md): the planners and `suggestTypes` take files, and `MemoryFiles` has links.
- `set` takes the bytes of a file. A caller that hears of no change, or too late, gets an old model. `load`
  compares the bytes of each Markdown file, and not its time or its size.
- The cache holds each note of the last reading in its parsed form.
- The server compiles the JSON Schemas one time for all operations. After a change of that folder, it has to start again.

## Verification

`tests/open-collection.test.ts` makes random changes of notes, schemas, the configuration, views, attachments, and
nested collections. After each one, the model from `set`, the one from `load`, and the one of the disk with kept work are
equal to a fresh one, with the order of their parts. It also compares each planner with and without kept work, and changes the
collection after a plan. No golden vectors: the results do not change.

Sources: [Collection Model](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/collection-model.md),
[Edits and Renames](https://github.com/DeveloPassion/TypedMarkSpecification/blob/main/edits-and-renames.md).
