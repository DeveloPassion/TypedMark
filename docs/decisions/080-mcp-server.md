# A server for AI assistants

Status: 2026-12-28. Implements [#92](https://github.com/DeveloPassion/TypedMark/issues/92)
with the functions of the [read-commands decision](077-read-commands.md).

## Decision

- **One command of the CLI, two tools.** `mcp <collection> --schemas <directory>` serves one
  collection over the Model Context Protocol (MCP). `search` finds operations of the engine, and
  `execute` runs JavaScript that calls them. So a full report stays in the code, and only the lines
  that it returns reach the model. There is no second engine and no second package.
- **One list of operations.** `src/mcp/catalog.ts` has the name, parameters, types, and example
  of each one. `search`, the functions in the sandbox, and the table in [mcp.md](../mcp.md)
  come from it. A test runs each example, and compares each answer with the one of the CLI. The examples say
  that their names are samples, and that the names of the collection come from `describe`.
- **The schemas come from `--schemas`, as today.** So a caller needs a checkout of the specification, or a copy
  of its folder with the JSON Schemas. The server names no other source.
- **The person allows writes.** Without `--write` at the start, the planners give a preview without
  an id, and `apply` refuses. `search`, the preview, and the refusal say how to allow writes.
- **A write needs a plan.** `create`, `edit`, `rename`, and `retype` only plan, and answer with the
  data that the CLI prints. They also give a `diff`, the lines that change in each file, so that a caller sees
  what it writes. The server makes it from the plan and the files, and the planners stay as they were. A plan with nothing unresolved gets an id, and `apply(id)` writes it.
  The plan itself stays in the server, so no code can change it. The server keeps the last 20.
  An id works once, also when the write is refused. A refusal keeps its rule, and the caller
  makes the plan again. Plan and `apply` can be in one code. An `apply` makes each other plan useless, so
  several changes go one after the other.
- **What a diff cannot hold is left out as a whole.** Above 40,000 characters, the later files have only their
  numbers of lines. A cut part would look like all of the change.
- **One state for each `execute`.** `describe`, `read`, `validate`, `query`, and `effectiveSchema`
  share the model of `validatedModel`. It is the model that these commands have in the CLI, from the
  same stable copy of the files. A write drops it, and the next `execute` reads again, so an answer
  is never older than its call. `view`, `translations`, `suggestTypes`, and the planners take a
  folder and no model, so each of them reads by itself.
- **An interrupted write is a notice, and no refusal.** The files are readable, and a person can need the
  answer to understand what happened. So each answer says that it can mix two states, and names the command that
  puts the old files back. Only the person can run it.
- **The code runs in a process of its own.** It runs in QuickJS, compiled to WebAssembly, in a
  new context for each call. It has the operations and `console`, and no network, files, or timers.
  QuickJS looks at the time only between its instructions. One call such as `indexOf` on a huge
  object never ends, and it would hold the whole server. A worker of Bun did not stop for
  that either: `terminate` took more than 20 seconds. A process ends at once.
- **A write is never stopped in the middle.** The engine runs in the server and not in the sandbox.
  The code waits for each operation, and the server looks at the limits only between two of
  them. An answer about a limit or an error still has `written`, with what `apply` wrote before.
- **Two time limits.** The code has 10 seconds without the operations. The operations have 60
  seconds together, and then no further one starts. So a slow collection does not use up the time of
  the code, and a loop of operations still ends.
- **Too much is an error, and no cut text.** A result above 100,000 characters of JSON asks for less.
  An error that the code throws has the same limit, and then the answer has its first words. Only the log is cut,
  with a line that says so.
- **A lost promise comes back beside the result.** `notes.forEach(async ...)` waits for nothing, so a write in it
  could fail without a word. This build of QuickJS cannot say which promises failed. So `src/mcp/dropped-promises.ts`
  parses the code with `acorn`, and puts a function around each call whose value the code drops. No line moves. The
  answer has the first failure as `not_awaited`. It is not the error of the code, because the code can keep such a
  promise in another place and wait for it later.
- **An error is data that the code can catch.** It has `message`, `rule_id`, and `paths`, as in the CLI.
  A defect of the engine cannot be caught. It ends the code, the client gets an error, the stack goes
  to standard error, and the server goes on.
- **Values are JSON, and not YAML.** A JavaScript number above 2^53 is refused, because JavaScript can
  have rounded it before the server sees it. The caller gives a BigInt. The answers have the form of the
  CLI, with a text for such an integer and with `numbers_as_text`. An operation refuses `NaN`, `undefined`
  inside a value, a `Date`, a regular expression, a half character, and the name `__proto__`. An object such as
  `new String("a")` is the value in it. A result shows `NaN` as text.
- **No path leaves the collection.** The engine compares the path of a note with the notes that
  it read, and it checks each new place. Only `retype` looks at the file first, so the server refuses
  `..` there. The tests try absolute paths, `..`, links, and other drives in each operation.
- **A note is data.** The descriptions of the tools and the answers of `search` have no text from the
  collection.

## The protocol

- **No SDK.** The server needs few methods, in `src/mcp/protocol.ts`.
- **Both eras.** Since `2026-07-28`, a request names its version, and `initialize` is gone. Most
  clients still start with `initialize`, so the server also has `2025-11-25`, `2025-06-18`, and
  `2024-11-05`. It leaves `2025-03-26` out, because only that version demands batches. Such a client
  is offered `2025-11-25`.
- **One request after the other.** So no operation sees a half of another write. A cancelled
  request gets no answer. When it runs, it ends before its next operation. Only `ping` does not wait: the code runs
  in the other process, so the server can answer between two operations.
- **The end of the input ends the server.** The operation that runs comes to its end. No other operation and no
  waiting request starts, and no answer follows, because a client that closes the input kills the server some
  seconds later. A line without its line feed is no message.
- **The version counts before the method.** The specification demands the error for an unsupported version on each
  request, also on a method that this server does not know.
- **An error without an id has no `id`.** MCP has no `null` there, although JSON-RPC has.
- **Wrong arguments of a tool are a result with `isError`,** as MCP asks, because a model can correct
  them. An unknown tool and a malformed request are errors of the protocol.

## Limits

- Each `execute` that needs the collection reads all files, and parses only the notes that changed
  ([decision 081](081-open-collection.md)). On 2,000 notes, a read takes about 0.2 seconds on a Windows machine, and a plan
  of an edit about 0.6. `retype` took longer, because it validated a copy of the collection until [decision 088](088-planners-on-files.md). Code
  without an operation took less than 20 milliseconds.
- `apply` refuses after any change of the collection since the plan, as `--write` does
  ([decision 078](078-the-collection-as-planned.md)). While somebody works in the collection, a plan that waits
  long is refused. A plan and its `apply` in one code have the smallest risk of that.
- The JSON Schemas of TypedMark are read once, at the start. After a change of that folder, the server has to
  start again.
- A single operation has no time limit. A regular expression in a query can take very long, as in the
  CLI, and the server answers nothing in that time.
- An operation runs to its end also when the client gave up waiting. A client that lost an answer has
  to read the note before it writes again.
- When the server is killed, an idle sandbox ends with it. On Windows, one that runs code ends with it too. On Linux, a
  loop ends at its time limit, and an endless call such as `indexOf` on a huge object goes on until somebody ends
  the process. When the server ends by itself, it always ends the sandbox.
- A server that is killed in the middle of a `retype` can leave a copy of the notes in the temporary folder of the
  system, in `typedmark-retype-*`. Nothing removes it later.
  Corrected by [decision 088](088-planners-on-files.md): `retype` makes no copy any more.
- A promise with a name that the code never waits for, such as `const p = change()`, can still fail without a word.
  So can the one of `void change()`, and one that a callback which is not `async` returns to `forEach`.
- A query compares with the default of a field,
  and gives the value of the file, which is `null` then. `read` gives both.
- Code that fills its memory of 128 MB slowly can end with the time limit instead.
- A decimal in the code with more digits than a number keeps is rounded by JavaScript, and the server
  cannot see that.
- The body of a note cannot be changed. `instantiate`, `compose`, `add`, `update`, `upgrade`, and
  the write of `suggest-types` stay in the CLI.
- The plans are lost when the server ends.
