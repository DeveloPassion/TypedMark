# The MCP server

`bun src/cli.ts mcp <collection> --schemas <directory> [--write]` serves one collection over the Model
Context Protocol, on standard input and output. The [README](../README.md#mcp-server) says how to add it to
a client, and the [server decision](decisions/080-mcp-server.md) gives the reasons.

## Tools

- `search` takes a `query`, what you want to do in a few words, and a `limit`. It gives the operations with
  their signatures, types, and examples. An empty `query` gives all of them.
- `execute` takes `code`, the body of an async JavaScript function. It gives `result`, what the code
  returned, `logs`, the lines of `console.log`, and `written`, what `apply` wrote.

```js
const { rows } = typedmark.query({
  specification_version: "0.4.0",
  note_types: ["task"],
  select: [{ kind: "path", as: "path" }, { kind: "field", field: "status", as: "status" }],
}, "0.1.0");
return Object.entries(Object.groupBy(rows, ({ status }) => status)).map(([status, tasks]) => [status, tasks.length]);
```

An operation answers directly, without `await`. One that fails throws an `Error` with `message`, `rule_id`,
and `paths`.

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
| `typedmark.edit(path: string, options?: { set?: Record<string, Value>; unset?: string[]; onlyNote?: boolean }): EditPlan` | yes | Plans new values for the frontmatter of one note, with the move, the links, and the other notes that follow from them. It writes nothing before apply(plan). It does not change the body. |
| `typedmark.rename(path: string, to: string, options?: { onlyNote?: boolean }): EditPlan` | yes | Plans a new path for one note, and rewrites the links of the other notes to it. It writes nothing before apply(plan). |
| `typedmark.retype(path: string, to: string, options?: { map?: Record<string, string>; values?: Record<string, Value>; accept?: string[] }): RetypePlan` | yes | Plans another type for one note. Values and sections that the new type does not have stay in the note, in a block. It writes nothing before apply(plan). |
| `typedmark.apply(plan: string): Applied` | yes | Writes a plan of create, edit, rename, or retype, completely or not at all. It refuses when anything in the collection changed since the plan. Then make the plan again. Look at the plan before you apply it. |

<!-- /operations -->

## Writes

`create`, `edit`, `rename`, and `retype` never write. Without `--write`, they are previews. With it, a plan
with nothing in `unresolved` has an id in `plan`, and `typedmark.apply(id)` writes it, completely or not
at all. An id works once. When anything in the collection changed since the plan, `apply` refuses, and the plan has to be made again.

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
| Result | 100,000 characters of JSON |
| Log | 100 lines, 10,000 characters |
| Plans that wait for `apply` | 20 |
