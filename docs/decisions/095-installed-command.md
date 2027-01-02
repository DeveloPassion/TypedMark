# A command that a person can install

Status: 2027-01-01. Extends the [server decision](080-mcp-server.md) and the [options decision](079-options-and-rare-inputs.md). It replaces their sentences about where the schemas come from.

To check a collection, a person needed a clone of this repository, Bun, a clone of the specification, and its folder with the JSON Schemas in each call. Now one package for Node brings the command `typedmark`, and `typedmark validate my-notes` is
the complete call.

## Decision

- **The schemas come with the program.** `schemas/` is an exact copy of `schema/json-schema` in the specification. `bun run schemas` makes it again, and a test compares both byte for byte, with the edition that CI pins. One set serves every line, because the version of each artifact
  selects its rules. The specification stays the source.
- **`--schemas` is optional in each command.** With it, the command reads the given folder, as before. The table of the syntax in `src/cli-options.ts` does not repeat it. `capabilities` reads no schema, so it still refuses the option.
- **The command and the MCP server run on Node and on Bun.** They use only what both have. The sandbox is still a process of its own: started without a shell, in the folder of the program, without a window on Windows, and ended at its limits. Both programs take
  `--expose-gc`, so the memory of each code goes away as before.
- **The package is made, and not written.** `bun run package` puts two bundles of esbuild, the schemas, and a short README into `dist/package/`, and `npm pack` makes one file of it. Its `package.json` is made from the one of the repository: the version is the same, and each dependency that a bundle
  imports is in it with the exact version. The dependencies stay outside of the bundles, so each comes from npm with its license.
- **The package is on npm as `typedmark`, since 0.26.2, with the license MIT.** The file of `bun run package` goes there, made from the commit of the tag and after the package check. Until 0.26.1 there was no license, and `private` was set.
- **The repository keeps its own name, `@typedmark/validator`.** A plugin imports its engine from there.
- **Node 22.11.0 is the oldest version, since 0.26.2.** It is the first one of its line with long-term support. Until 0.26.1 it was 22.0.0. There, on Linux, the process of the sandbox ended in 148 of 1,950 conversations with the MCP server. The cause is a compiler of Node, Maglev, which 22.9.0 switches off: "We have seen several crashes/unexpected JS behaviors with maglev on v22". Without it, 22.0.0 had no failure in 1,973 conversations, 22.24.0 none in 1,583, and 26.15.1 none in 2,345.
- **Node 22 is the oldest line.** On this day it is the oldest one that gets corrections, until 2027-04-30. CI installs the package with its first version and with Node 26, the newest line with long-term support, on Linux and on Windows.
- **An older Node gets one sentence.** The command looks at the version before it loads the program, and says which one it needs, with exit code 1. Without this, such a Node stops at an import, with an error that does not name the reason.
- **One module knows how the program is called.** `src/program.ts` has the name for the help and the errors, the command that puts old files back in an answer of the server, and the places of the schemas and of the sandbox. The bundle sets one constant there. Installed it says `typedmark`, and in a clone `bun src/cli.ts`.
- **`--help` has each command on a line, and `<command> --help` its options.** Both come from the table that checks the arguments. `--version` prints the version alone. The long line with every command is gone: a call without a command, or with one that does not exist, gets one short sentence, and exit code 2 as before.
- **No file is removed with `rmSync`.** On Windows, this function of Node 24.7 does nothing for a path with a letter such as é, and throws nothing. The journal of a complete write stayed there, and a recovery could have taken the write back. `cpSync` of such a folder ends the process without a message in 22.24 and 24.7.
  `src/removal.ts` uses `unlinkSync` and `rmdirSync`, and a test keeps the two functions out of `src`.
  A temporary folder that another program holds is tried again for about a second, and then stays: it never stands in for the answer.
- **An answer leaves with `console.log`, and not with `process.stdout`.** On Linux, Bun cuts a long answer at 65,536 bytes when a program has used `process.stdout` and the reader of the pipe is slow.

## Limits

- The dependencies of the dependencies have ranges, as in each package of npm. Two installations on two days can differ there.
- A message that Node or Bun makes itself can differ between the two, such as the reason why a JSON file cannot be read.
- On Node, code of a caller that calls itself without an end stops with a `SandboxError` that it cannot catch. On Bun it is an error that it can catch.
- On Windows, a program that starts others without a shell does not find `typedmark.cmd`. The [server documentation](../mcp.md#start-the-server) has the form for an MCP client that does this.
- PowerShell takes a plain `--` away from a command that npm installed. A path that starts with `--` works as `./--x.md`, and the error for such a path names this form now.

## Measurements

The median of 15 starts in milliseconds, on Windows 11. The programs ran in turns, and other programs used about 80% of the processor, so the differences say more than the values.

| Command | Node 22.24.0, installed | Node 26.15.1, installed | Bun 1.4.2, from the source files |
| --- | --- | --- | --- |
| `typedmark capabilities` | 461 | 332 | 324 |
| `typedmark validate TypedMarkExample` | 1,234 | 958 | 1,219 |

Most of the second line is the work of compiling the schemas, which each start does again.

## Verification

- `bun run package:check` builds the package, installs it with npm in an empty folder whose name has a space and an accent, and runs it on Node from another folder. It compares standard output, standard error, the exit code, and every file with those of the source files on Bun: in all golden vectors, in
  a walk through the commands on copies of the example and of two systems with and without `--write`, in conversations with the MCP server that read, write, and reach the time limit, and for a reader that starts late behind a long output. It also runs the command that the server names after an interrupted write.
- `tests/built-in-schemas.test.ts`, `tests/cli-options.test.ts`, and `tests/removal.test.ts`: the copy of the schemas, the help, and the removal.
- The package check had no difference on Windows with Node 26.15.1 (all 190 vectors, 263 comparisons), and with Node 22.0.0 and 24.7.0 (80 vectors, 153 comparisons each). On Linux, in WSL, it had none with Node 22.14.0 and Bun 1.3.14 (all 190 vectors).
- By hand on Windows: Ctrl+C ends `validate` and a server with running code, and no sandbox process stays. Writers on Node and on Bun in one collection for a minute, with some of them killed, lost no note that they had reported. Eight renames with about 1,250 notes,
  killed in the middle on Node 24.7.0 and 26.15.1, went back with `update --recover`, and every file was as before.
