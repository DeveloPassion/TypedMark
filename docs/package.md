# TypedMark

The command `typedmark` reads, checks, and changes collections of Markdown notes that follow the open
[TypedMark specification](https://github.com/DeveloPassion/TypedMarkSpecification). It needs Node 22.11 or newer, and nothing else.

```sh
npm install -g typedmark
```

```sh
# All commands, and what one of them takes
typedmark --help
typedmark validate --help

# Check a collection
typedmark validate my-notes

# Say what it holds, and show one note
typedmark describe my-notes
typedmark read my-notes "Call Ana"

# Plan another value for a note; add --write to apply
typedmark edit my-notes "Tasks/Call Ana.md" --set status=done
```

A command that takes `--write` changes no file without it, and prints what it would do. Exit code 0 is a success, 1 a finding or a reason
that stops the command, and 2 a wrong argument.

The JSON Schemas of the specification come with the command, so it needs no network. `--schemas <directory>` takes the
ones of another folder.

`typedmark mcp my-notes` serves a collection to an AI assistant over the Model Context Protocol. An MCP client
starts it, with the absolute path of the collection:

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

The [repository](https://github.com/DeveloPassion/TypedMark) has the documentation of each command and of the
[server](https://github.com/DeveloPassion/TypedMark/blob/main/docs/mcp.md#start-the-server), also for a client that does not find the command.

The license is MIT.
