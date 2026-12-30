# The engine without Node

Status: 2026-12-29. Step 1 of the [plugin decision](086-obsidian-plugin.md), for
[#45](https://github.com/DeveloPassion/TypedMark/issues/45). Extends the
[open-collection decision](081-open-collection.md).

## Decision

- **`src/engine.ts` is the entry for a program that has no Node and no folder.** It has the model (`readModel` and
  `OpenCollection`), the functions of `src/read.ts`, and `presentView`. The planners came with [088](088-planners-on-files.md), and the writer is a later step of 086.
  `package.json` names it `@typedmark/validator/engine`.
- **What reads a folder is in modules of its own.** `src/folder.ts` has `readCollectionModel`, `validatedModel`, `validateCollection`, and
  `schemasIn`, `src/folder-view.ts` has `viewInFolder`, and `src/disk-files.ts` has `diskFiles`. They get the files and call the engine. So `src/validator.ts`,
  `src/read.ts`, and `src/present.ts` take a model or files, and never a path of a folder.
- **`SchemaRegistry` takes the JSON Schemas as data,** by the names of their files. `OpenCollection.load` takes what `stableFiles` read.
- **No stand-ins.** `src/posix-path.ts` has the four functions for paths, `equalParts` compares values, `src/uri-syntax.ts` reads an IPv6 address, and
  `src/note-cache.ts` writes the text of a key itself. SHA-256 comes from `@noble/hashes`, on a desktop too. `tests/without-node.test.ts` compares each one with
  the function of Node.
- **Names in both Unicode forms are looked up in files, and not on a disk.** `namesOf` takes `CollectionFiles`, and `namesOnDisk` is the same for a folder.
- **`!!binary` has one reading.** The package `yaml` reads it with `Buffer` in Node and with `atob` in a browser, which refuses what `Buffer` leaves out. `src/yaml-options.ts` reads it as `Buffer` does,
  and each place that reads YAML takes its options.
- **An open collection shows a view itself,** with `present`. Files that change later and a model from before are never together. `viewAnswer` belongs in the worker too, because it needs the
  object that `present` gave, and not a copy.
- **A random id uses `crypto.getRandomValues`.** `crypto.randomUUID` is only in a page with a secure address, and nobody looked yet which one a phone has.

## The border

`bun run engine` checks it, and so does a job of CI:

- `tsconfig.engine.json` compiles the entry with ES2023 and `isWellFormed`, and without the types of a browser, because those have functions that no phone has yet.
  `engine-globals.d.ts` names the few things of a browser that the engine uses. So a module of Node, `Buffer`, `process`, and a newer function are errors of the compiler, with their place.
- `scripts/check-engine.ts` bundles the entry for iOS 16.4 with `esbuild`. It stops when the engine or a package behind it imports a module of Node, loads a module by a computed name, or
  uses a global name of Node, of Bun, or of a page.
- `acorn` reads the bundle as ECMAScript 2023. One newer regular expression stops the complete file on a phone, and `esbuild` lets it through.
- The bundle then gets each golden vector as files in memory, and its reports must be the expected ones.

## Limits

- The compiler sees only the code of this repository. A package can call a function that is newer than iOS 16.4, and only a phone shows it. A look at the bundle of this version found one,
  `Intl.DurationFormat`, and its package asks first whether it is there.
- The entry is TypeScript, so a program that imports it checks its source too, with its own options. The plugin gives its worker a `tsconfig.json` with the options of the engine.
- The golden vectors run in Bun, whose JavaScript engine is the one of WebKit, but not in the version of a phone.
- A caller gives every file, also excluded ones, and leaves links out, as in 081. Corrected by
  [decision 088](088-planners-on-files.md): a plan also needs the links, and one call is enough for an excluded folder.
