# The MCP server

`typedmark mcp <collection> [--write]` serves one collection over the Model Context Protocol, on standard input and output.
The [server decision](decisions/080-mcp-server.md) gives the reasons.

## Start the server

An MCP client starts the server itself. With the [installed command](../README.md#install), most clients take this configuration,
with the absolute path of the collection:

```json
{
  "mcpServers": {
    "typedmark": {
      "command": "typedmark",
      "args": ["mcp", "/path/to/collection"]
    }
  }
}
```

Add `"--write"` to `args` to allow writes.

On Windows, npm makes `typedmark.cmd`, and a client that starts programs without a shell does not find it. Some apps also have another `PATH` than a
terminal. Then name Node and the file. `npm root -g` prints the folder that stands for `/path/to/node_modules`:

```json
{
  "mcpServers": {
    "typedmark": {
      "command": "node",
      "args": ["/path/to/node_modules/typedmark/lib/cli.js", "mcp", "/path/to/collection"]
    }
  }
}
```

From a clone, Bun runs the server:

```json
{
  "mcpServers": {
    "typedmark": {
      "command": "bun",
      "args": ["--cwd", "/path/to/TypedMark", "src/cli.ts", "mcp", "/path/to/collection"]
    }
  }
}
```

Keep `--cwd` in front of the script. Without it, `bun` reads the `bunfig.toml` of the folder where the client
starts the server, and runs the code that this file names. That folder can be a collection of somebody else. Node reads no such file.

## Tools

- `search` takes a `query`, what you want to do in a few words, and a `limit`. It gives the operations with
  their signatures, types, and examples. An empty `query` gives all of them. `notice` says what no operation does,
  such as to undo a write.
- `execute` takes `code`, the body of an async JavaScript function. It gives `result`, what the code
  returned, `logs`, the lines of `console.log`, and `written`, what `apply` wrote. `notice` says when another
  write runs or was interrupted, so that the answer can mix two states of the collection. Then the person has to
  wait, or to run the command in the notice. It also names another device that writes in a synced folder.

```js
const { rows } = typedmark.query({
  specification_version: "0.5.0",
  note_types: ["task"],
  select: [{ kind: "path", as: "path" }, { kind: "field", field: "status", as: "status" }],
}, "0.1.0");
return Object.entries(Object.groupBy(rows, ({ status }) => status)).map(([status, tasks]) => [status, tasks.length]);
```

The count of `null` has the tasks without a `status` in the file. A query compares with the default of a field,
and gives the value of the file. `typedmark.read(note)` has the default in `effective`.

An integer above 2^53 is a text with all of its digits in an answer, because a JSON number would round it.
`numbers_as_text` then names the field in `read`, and the column in `query` and `view`. In a `where`, give such an integer
as a `BigInt`, such as `9007199254740993n`.

An operation answers directly, without `await`. One that fails throws an `Error` with `message`, `rule_id`,
and `paths`. When a promise fails at a place where the code does not wait for it, as in `notes.forEach(async ...)`,
the answer has its error as `not_awaited`, beside the result. One that has a name, as in `const p = change()`, or that a
function returns to `forEach` with `return`, is not found: put `await` before each call.

A value of a note is JSON or a `BigInt`. `NaN`, an infinite number, a `Date`, and a regular expression are refused in a
value. Give a date as text, such as `"2027-01-31"`. In a result, `NaN` and an infinite number are text.

## Operations

This table comes from `src/mcp/catalog.ts`. A test compares them, and shows the new table when they differ.

<!-- operations -->

| Call | Writes | What it does |
| --- | --- | --- |
| `typedmark.capabilities(): Capabilities` | no | Says which versions of the specification, extensions, and contracts this tool has. It does not read the collection. |
| `typedmark.describe(options?: { language?: string }): Description` | no | Says what the collection holds: its types with their folders and inputs, its saved views, and its numbers of notes and findings. Start here. |
| `typedmark.effectiveSchema(type: string): EffectiveSchema` | no | Gives the complete schema of one note type: each field with its definition and its origin, the storage, the headings, and the mandatory tags. |
| `typedmark.read(note: string): Note` | no | Reads one note: its frontmatter, its effective values, its body, its links in both directions, and its findings. |
| `typedmark.validate(options?: { note?: string; summary?: boolean }): Report \| NoteFindings \| Summary` | no | Checks the collection against its schemas and gives the findings: all of them, those of one note, or their numbers for each problem. |
| `typedmark.query(query: Query, version: string): QueryResult` | no | Finds notes by their values, folder, or relationships, and gives the chosen fields as rows. It can sort, group, and limit. |
| `typedmark.view(view: string, options?: { language?: string }): Presentation` | no | Evaluates one saved view and gives its rows, groups, board, tree, calendar, or timeline. describe() lists the views. |
| `typedmark.translations(language: string): TranslationReport` | no | Says which texts of the collection a language does not translate yet, and which entries of its translation files match no text. |
| `typedmark.suggestTypes(): Suggestion[]` | no | Suggests a note type for each note without one, with a score and the reasons. It is advice only, and it writes nothing. |
| `typedmark.create(type: string, options?: { values?: Record<string, Value>; name?: string }): CreatePlan` | yes | Plans one new note of a type, with its path, its text, and the changes to other notes. It writes nothing before apply(plan). needs says what to give next. |
| `typedmark.edit(path: string, options?: { set?: Record<string, Value>; unset?: string[]; add?: Record<string, Value[]>; remove?: Record<string, Value[]>; onlyNote?: boolean }): EditPlan` | yes | Plans new values, or items to add to lists and to remove from them, for the frontmatter of one note, with the move, the links, and the other notes that follow from them. It writes nothing before apply(plan). It does not change the body. |
| `typedmark.setItem(path: string, digest: string, line: number, options?: { checked?: boolean; status?: string }): EditPlan` | yes | Plans another status for one checklist item in the text of a note: the character between its brackets. The path, the digest, and the line come from a row of view(), or from read() and the lines of the file. It writes nothing before apply(plan). When the note has another text by now, or no item on the line, unresolved has the rule ITM-22: read it again. An item that has the status already gives no plan. |
| `typedmark.move(view: string, path: string, digest: string, move: Move): EditPlan` | yes | Plans the move of one row in a view with moves: a card to another column or place, a row under another one, a date to another day, or a span. It is an edit of the fields that the view shows. The path and the digest come from a row of view(). It writes nothing before apply(plan). When the view is out of date, unresolved has the rule CM-421: call view() again. A move to the place that the row has already gives no plan. |
| `typedmark.capture(path: string, text: string, options?: { heading?: string; addHeading?: boolean; digest?: string }): EditPlan` | yes | Plans new text in the body of one note, at the end of what stands directly under a heading. Without heading, it goes under the one that the type of the note names with capture_h2. A heading that the type declares is added at its place when the note has none. Every other line of the body stays, and a text that would change how one is read is refused. It writes nothing before apply(plan). |
| `typedmark.delete(path: string, options?: { digest?: string; accept?: string }): DeletionPlan` | yes | Plans to remove the file of one note for good. Its links leave the fields with an inverse in other notes. Each other link to it stays as it is, and so does each other file in its own folder: left.links and leftBehind name them, and notRewritten names each canvas, base, template, and view with the note, and each note whose link only a program such as Obsidian opens. unresolved has the rule ER-38 until accept gives back left.accept. Show this list to the person first. When the list or the text of the note changed since then, it is refused. When nothing stays behind, give back digest instead, so that only the text of this plan goes. It writes nothing before apply(plan). To only mark a note as deleted, use edit with deleted: true. |
| `typedmark.rename(path: string, to: string, options?: { onlyNote?: boolean }): EditPlan` | yes | Plans a new path for one note, and rewrites the links of the other notes to it. It writes nothing before apply(plan). |
| `typedmark.retype(path: string, to: string, options?: { map?: Record<string, string>; values?: Record<string, Value>; accept?: string[] }): RetypePlan` | yes | Plans another type for one note. Values and sections that the new type does not have stay in the note, in a block. A note without a type gets its first one, and a note that has the type already gets the headings, tags, and place that it lacks. It writes nothing before apply(plan). |
| `typedmark.repair(options?: { note?: string; type?: string; rules?: string[]; field?: string; tag?: string; skip?: string[] }): RepairPlan` | yes | Plans the fixes that validate() shows in fix, for all notes or for a part of them, as one change: missing tags, constant and derived values, a null that must go, and notes in a wrong place. A fix that would bring a new error or that has no free place is in skipped with the reason, and the other ones are done. It writes nothing before apply(plan). A finding without a fix needs a person, or edit, and an outdated expansion (RHT-164) needs refresh. |
| `typedmark.refresh(options?: { note?: string; expansion?: string }): EditPlan` | yes | Plans the current text of expansions, the copied values and lists between typedmark:expansion markers: one, all of a note, or all of the collection. It is the way to end a finding expansion_drift (RHT-164). What a person wrote between the markers is lost, so look at the diff first. A file with lines and no parts there is too long to show: plan the refresh of that note alone, or of one expansion. When there are still no parts, ask the person before you apply it. An expansion with the mode once or once_and_eject stays, and one that has no new text is in notEvaluated with the reason. It writes nothing before apply(plan). |
| `typedmark.renameMetadata(to: string): MetadataPlan` | yes | Plans another name for the metadata directory, which holds the types and the views: the folder with everything in it, and metadata_directory in typedmark.md. A name with a dot at its start is hidden in many programs. No link is rewritten: notRewritten has the files that name the directory by its old path. It writes nothing before apply(plan). |
| `typedmark.apply(plan: string): Applied` | yes | Writes a plan of create, edit, setItem, capture, move, rename, delete, retype, repair, refresh, or renameMetadata, completely or not at all. It refuses when anything in the collection changed since the plan, and your own apply is such a change too: it makes each other plan useless. So for several changes, plan and apply one, and then plan and apply the next one. Look at the diff of a plan before you apply it. |

<!-- /operations -->

## Writes

`create`, `edit`, `setItem`, `capture`, `move`, `rename`, `delete`, `retype`, `repair`, `refresh`, and `renameMetadata` never write. Without `--write`, they are previews. With it, a plan
with nothing in `unresolved` has an id in `plan`, and `typedmark.apply(id)` writes it, completely or not
at all. `diff` has the lines that change in each file, with the old and the new text, and `content` has the text of a new
note. When all parts of the diff have more than 40,000 characters, the later files only have their numbers of lines.

An id works once. When anything in the collection changed since the plan, `apply` refuses, and the plan has to be made
again. An `apply` is such a change too, so it makes every other plan useless. For several changes, plan one and
apply it, and then plan the next one:

```js
for (const path of ["Tasks/A.md", "Tasks/B.md"]) {
  const { plan, unresolved } = typedmark.edit(path, { set: { status: "done" } });
  if (!plan) throw new Error(`${path}: ${unresolved[0].message}`);
  typedmark.apply(plan);
}
```

`edit` with `add` and `remove` changes items of a list, so the other items do not have to be read and given again.
`move` moves a row of a view that has `moves`. The digest comes from the row:

```js
const { lanes } = typedmark.view("tasks-by-status");
const { path, digest } = lanes[0].columns[0].rows[0];
const { plan, unresolved } = typedmark.move("tasks-by-status", path, digest, { to: "column", value: "done" });
```

`capture` adds text under a heading, and does not change another line of the body. Without `heading`, the type of the note says where:

```js
const { plan, unresolved } = typedmark.capture("Tasks/A.md", "- [ ] Call Ana", { heading: "Next" });
```

`digest` in the answer says which text of the note the plan read. `capture` and `delete` take it back in their option `digest`, and refuse the note when it has another text by then.

`delete` removes the file of one note. Links to it that stay, the other files of its folder, and the canvases, bases,
templates, and views that name it are a list that the person has to see. So are the notes whose link only a program such as Obsidian opens, such as `[[call ana]]`.
`left.accept` names that list and the text of the note, and the next plan gives the name back. When one of them changed since then, the
name is another one, and the plan is refused. When nothing stays behind, give back `digest` for the same. The links in `left.links` say what each one reaches after the deletion:

```js
const { digest, left, leftBehind, notRewritten, unresolved } = typedmark.delete("Tasks/A.md");
return { digest, left, leftBehind, notRewritten, unresolved };
// The person agrees, and then:
const { plan } = typedmark.delete("Tasks/A.md", { accept: "9f0c6b2d41e7a835" });
typedmark.apply(plan);
```

`repair` plans all fixes that `validate` shows in `fix` as one change, so many notes need one plan and one `apply`.
A fix that cannot be done does not stop the other ones: it is in `skipped`, with the reason. A note in `skip` is not
repaired itself, and can still move with a note that it depends on:

```js
const { repairs, skipped, unresolved, plan } = typedmark.repair({ type: "task" });
if (!plan) return { repairs, skipped, unresolved };
return typedmark.apply(plan);
```

`--write` lets the assistant write without another question of this server. An MCP client can ask before
each call.

## Limits

| What | Limit |
| --- | --- |
| Length of the code | 100,000 characters |
| Time of the code, without the operations | 10 seconds |
| Time of the operations of one code, after which no further one starts | 60 seconds |
| Memory of the code | 128 MB |
| Values for one operation | 1,000,000 characters of JSON |
| Answer of one operation | 10,000,000 characters of JSON |
| Result, and error | 100,000 characters of JSON |
| Log | 100 lines, 10,000 characters |
| Plans that wait for `apply` | 20 |

When the client closes standard input, an operation that runs comes to its end, so that no write stops in the middle.
Nothing else starts, no answer follows, and the server ends. So a client has to wait for its answers before it
closes the input.
