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
  come from it. A test runs each example, and compares each answer with the one of the CLI.
- **The schemas come from `--schemas`, as today.** So a caller needs a checkout of the specification, or a copy
  of its folder with the JSON Schemas. The server names no other source.
- **The person allows writes.** Without `--write` at the start, the planners give a preview without
  an id, and `apply` refuses. `search`, the preview, and the refusal say how to allow writes.
- **A write needs a plan.** `create`, `edit`, `rename`, and `retype` only plan, and answer with the
  data that the CLI prints. A plan with nothing unresolved gets an id, and `apply(id)` writes it.
  The plan itself stays in the server, so no code can change it. The server keeps the last 20.
  An id works once, also when the write is refused. A refusal keeps its rule, and the caller
  makes the plan again. Plan and `apply` can be in one code.
- **One state for each `execute`.** `describe`, `read`, `validate`, `query`, and `effectiveSchema`
  share the model of `validatedModel`. It is the model that these commands have in the CLI, from the
  same stable copy of the files. A write drops it, and the next `execute` reads again, so an answer
  is never older than its call. `view`, `translations`, `suggestTypes`, and the planners take a
  folder and no model, so each of them reads by itself.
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
  Only the log is cut, with a line that says so.
- **An error is data that the code can catch.** It has `message`, `rule_id`, and `paths`, as in the CLI.
  A defect of the engine cannot be caught. It ends the code, the client gets an error, the stack goes
  to standard error, and the server goes on.
- **Values are JSON, and not YAML.** A JavaScript number above 2^53 is refused, because JavaScript can
  have rounded it before the server sees it. The caller gives a BigInt. The answers have the form of the
  CLI, with a text for such an integer and with `numbers_as_text`. `NaN`, `undefined`, a half
  character, and the name `__proto__` are refused too.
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
  request gets no answer. When it runs, it ends before its next operation.
- **An error without an id has no `id`.** MCP has no `null` there, although JSON-RPC has.
- **Wrong arguments of a tool are a result with `isError`,** as MCP asks, because a model can correct
  them. An unknown tool and a malformed request are errors of the protocol.

## Limits

- Each `execute` that needs the collection reads all of it. On 2,000 notes, a read or a plan took about 2
  seconds on a Windows machine, and code without an operation less than 10 milliseconds. #98 can keep the
  collection between calls.
- `apply` refuses after any change of the collection since the plan, as `--write` does
  ([decision 078](078-the-collection-as-planned.md)). While somebody works in the collection, a plan that waits
  long is refused. A plan and its `apply` in one code have the smallest risk of that.
- The JSON Schemas of TypedMark are read once, at the start. After a change of that folder, the server has to
  start again. The planners, `view`, `translations`, and `suggestTypes` read them each time.
- A single operation has no time limit. A regular expression in a query can take very long, as in the
  CLI, and the server answers nothing in that time.
- An operation runs to its end also when the client gave up waiting. A client that lost an answer has
  to read the note before it writes again.
- When the server is killed while such an endless call runs in the sandbox, the process of the
  sandbox stays. In each other case it ends with the server, or at its time limit.
- Code that fills its memory of 128 MB slowly can end with the time limit instead.
- A decimal in the code with more digits than a number keeps is rounded by JavaScript, and the server
  cannot see that.
- The body of a note cannot be changed. `instantiate`, `compose`, `add`, `update`, `upgrade`, and
  the write of `suggest-types` stay in the CLI.
- The plans are lost when the server ends.
