import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { informationOf, parseCall, UsageError } from "../src/cli-options";
import { VERSION } from "../src/program";

const cli = resolve(import.meta.dir, "../src/cli.ts");
const refusal = (...args: string[]) => {
  try {
    parseCall(args);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    expect(error.message).not.toContain("\n");
    return error.message;
  }
  return undefined;
};
const S = ["--schemas", "s"];
/** The commands as `--help` lists them. */
const commands = [...new Set([...informationOf(["--help"])!.matchAll(/^  ([a-z-]+)/gmu)].map(([, name]) => name!))];

test("an option that the command does not have is refused, with the one that is near", () => {
  expect(refusal("validate", "c", ...S, "--sumary")).toBe("validate has no option --sumary. Did you mean --summary?");
  expect(refusal("edit", "c", "n", ...S, "--onlynote")).toBe("edit has no option --onlynote. Did you mean --only-note?");
  expect(refusal("edit", "c", "n", ...S, "--sett", "a=b")).toEndWith("Did you mean --set?");
  expect(refusal("validate", "c", "--schema", "s")).toEndWith("Did you mean --schemas?");
  expect(refusal("update", "c", "--recovr")).toEndWith("Did you mean --recover?");
  expect(refusal("edit", "c", "n", ...S, "--dry-run")).toStartWith("edit has no option --dry-run. It takes <collection> <note-path> ");
  expect(refusal("edit", "c", "n", ...S, "--x\ny")).toContain("--x\\u000ay");
});

test("an option of another command is refused too", () => {
  expect(refusal("describe", "c", ...S, "--write")).toStartWith("describe has no option --write. It takes ");
  expect(refusal("create", "c", "t", ...S, "--only-note")).toStartWith("create has no option --only-note.");
  expect(refusal("capabilities", ...S)).toBe("capabilities has no option --schemas. It takes no argument");
  // A recovery makes no plan, so an option of the plan would mean nothing.
  expect(refusal("update", "c", "--recover", "--write")).toStartWith("update --recover has no option --write.");
  expect(parseCall(["update", "c", "--recover", ...S])!.has("--recover")).toBe(true);
});

test("an argument that has no place is refused", () => {
  expect(refusal("edit", "c", "n", ...S, "--set", "title=Call", "Ana")).toBe(
    'edit does not take the argument "Ana". A value with a space needs quotes around it',
  );
  expect(refusal("validate", "c", ...S, "-summary")).toEndWith("Did you mean --summary?");
  expect(refusal("capabilities", "c")).toBe('capabilities does not take the argument "c". It takes no argument');
  expect(refusal("rename", "c", "a", "b", ...S, "--", "d")).toStartWith('rename does not take the argument "d".');
});

test("an option with one value is given once, and the others as often as wanted", () => {
  expect(refusal("describe", "c", ...S, ...S)).toBe("describe takes --schemas only once");
  expect(refusal("create", "c", "t", ...S, "--name", "a", "--name", "b")).toBe("create takes --name only once");
  const call = parseCall(["compose", "c", "--name", "n", "--description", "d", "--source", "a", "--source", "b", ...S])!;
  expect(call.all("--source")).toEqual(["a", "b"]);
  expect(parseCall(["edit", "c", "n", ...S, "--set", "a=1", "--write", "--set", "b=2", "--write"])!.all("--set")).toEqual(["a=1", "b=2"]);
});

test("a value stands behind its option, and can start with one dash", () => {
  expect(parseCall(["edit", "c", "n", ...S, "--set=title=x", "--set", "b=2"])!.all("--set")).toEqual(["title=x", "b=2"]);
  expect(refusal("edit", "c", "n", ...S, "--set=")).toBe("edit: --set needs a value");
  expect(refusal("validate", "c", ...S, "--scope=cor")).toBe("validate: --scope must be core or full");
  expect(refusal("create", "c", "t", ...S, "--name=a", "--name", "b")).toBe("create takes --name only once");
  expect(refusal("edit", "c", "n", ...S, "--write=true")).toBe("edit: --write takes no value");
  expect(refusal("edit", "c", "n", ...S, "--sets=title=x")).toEndWith("Did you mean --set?");
  for (const rest of [[], [""], ["--write"], ["--"]]) expect(refusal("edit", "c", "n", ...S, "--set", ...rest)).toBe("edit: --set needs a value");
  expect(refusal("validate", "c", ...S, "--scope", "cor")).toBe("validate: --scope must be core or full");
  expect(refusal("validate", "c", ...S, "--mode", "x")).toBe("validate: --mode must be system_definition, instantiated_collection, or both");
  const call = parseCall(["create", "c", "t", ...S, "--name", "-5", "--set", "a=--write"])!;
  expect([call.option("--name"), call.all("--set"), call.has("--write")]).toEqual(["-5", ["a=--write"], false]);
});

test("a value starts with two dashes only behind a =, and the refusal gives the form that works", () => {
  const dashes = "cannot start with two dashes";
  expect(refusal("create", "c", "t", ...S, "--name", "--n")).toBe(`create: the value of --name ${dashes}. Write it as "--name=--n"`);
  for (const text of ["--- x", "---", "--", "--write", "--help", "a=--b", "--\n--x"]) {
    const call = parseCall(["capture", "c", "n", ...S, `--text=${text}`])!;
    expect([call.option("--text"), call.has("--write")]).toEqual([text, false]);
    expect(informationOf(["capture", "c", "n", `--text=${text}`])).toBeUndefined();
  }
  for (const given of [["--note", "--x.md"], ["--note=--x.md"]])
    expect(refusal("validate", "c", ...S, ...given)).toBe(`validate: the value of --note ${dashes}. Write the path as ./--x.md`);
  expect(refusal("validate", "c", "--schemas", "--s")).toEndWith("Write the path as ./--s");
  expect(parseCall(["validate", "c", ...S, "--note", "./--x.md"])!.option("--note")).toBe("./--x.md");
});

test("an option after the separate -- is refused with its right place", () => {
  const why = "is after the separate --, where each argument is a path or a name. Options go before it";
  expect(refusal("edit", "c", "n", ...S, "--set", "t=x", "--", "--write")).toBe(`edit: --write ${why}`);
  expect(refusal("rename", "c", ...S, "--", "--a.md", "b.md", "--write")).toBe(`rename: --write ${why}`);
  expect(refusal("validate", "c", "--", ...S)).toBe(`validate: --schemas ${why}`);
});

test("the places can stand anywhere, and after a separate -- each argument is one", () => {
  expect(parseCall(["rename", ...S, "c", "a", "--only-note", "b"])!.places).toEqual(["c", "a", "b"]);
  const call = parseCall(["rename", "c", ...S, "--", "--write", "--"])!;
  expect([call.places, call.has("--write")]).toEqual([["c", "--write", "--"], false]);
  expect(refusal("rename", "c", "--a.md", "--b.md", ...S)).toContain("Write a path that starts with -- as ./--a.md.");
});

test("a call without a place or an option that it needs says what the command takes", () => {
  expect(refusal("read", "c", ...S)).toBe("read requires <collection> <note> [--schemas <directory>]");
  expect(refusal("read", "c", "", ...S)).toStartWith("read requires ");
  expect(refusal("query", "c", ...S, "--query", "q")).toContain("--query-version <exact-version>");
});

test("a call without a command that exists says where all of them are", () => {
  const all = "bun src/cli.ts --help shows all commands";
  expect(refusal()).toBe(`This call has no command. ${all}`);
  expect(refusal("valdate", "c")).toBe(`There is no command "valdate". Did you mean validate? ${all}`);
  expect(refusal("nope\nx")).toBe(`There is no command "nope\\\\u000ax". ${all}`);
  expect(refusal("-h")).toEndWith(all);
});

test("the schemas are optional in each command that reads a collection", () => {
  expect(parseCall(["validate", "c"])!.option("--schemas")).toBeUndefined();
  expect(parseCall(["validate", "c", ...S])!.option("--schemas")).toBe("s");
  expect(parseCall(["update", "c", "--recover"])!.option("--schemas")).toBeUndefined();
});

test("help and the version are asked for before anything is checked", () => {
  expect(informationOf(["--version"])).toBe(VERSION);
  const all = informationOf(["--help"])!;
  expect(all.split("\n").filter((line) => /^  \S/u.test(line))).toHaveLength(commands.length + 1);
  expect(informationOf(["validate", "--nope", "--help"])).toBe(
    [
      "Usage: bun src/cli.ts validate <collection>",
      "         [--mode system_definition|instantiated_collection|both]",
      "         [--scope core|full]",
      "         [--note <note> | --summary]",
      "         [--schemas <directory>]",
      "",
      "Check a collection, and report each finding",
    ].join("\n"),
  );
  expect(informationOf(["capabilities", "--help"])).toStartWith("Usage: bun src/cli.ts capabilities\n\n");
  // A command with two forms shows both.
  expect(informationOf(["update", "c", "--help"])!.match(/^Usage: /gmu)).toHaveLength(2);
  // After a separate `--`, it is the name of a file.
  expect(informationOf(["read", "c", "--", "--help"])).toBeUndefined();
  for (const call of [[], ["nope", "--help"], ["validate", "c"]]) expect(informationOf(call)).toBeUndefined();
});

test("a command that reads an option which its syntax does not have is a defect", () => {
  const call = parseCall(["describe", "c", ...S])!;
  expect(call.option("--language")).toBeUndefined();
  expect(() => call.has("--write")).toThrow("The syntax of describe has no --write");
});

test("the help has each command and each option that the program reads, and no other", () => {
  const source = readFileSync(cli, "utf8");
  const read = [...source.matchAll(/command === "([a-z-]+)"/gu)].map(([, name]) => name!);
  expect([...commands].sort()).toEqual([...new Set(read)].sort());
  const options = (text: string) => [...new Set([...text.matchAll(/--[a-z][a-z-]*/gu)].map(([name]) => name))].sort();
  const code = source.replace(/fail\([^\n]*/gu, "").replace(/^\s*(?:\/\/|\/?\*).*$/gmu, "");
  expect(options(commands.map((command) => informationOf([command, "--help"])).join("\n"))).toEqual(options(code));
});

test.each(["README.md", "docs/package.md"])("each command line of %s is a call that the program takes", (path) => {
  const text = readFileSync(resolve(import.meta.dir, "..", path), "utf8");
  // In a sentence, a call ends at its backtick and can go on in the next line.
  const calls = text.matchAll(/`(?:typedmark|bun src\/cli\.ts) ([^`]+)`|^(?:typedmark|bun src\/cli\.ts) (.+)$/gmu);
  const lines = [...calls].map(([, inText, inBlock]) => (inText ?? inBlock)!.trim()).filter((line) => !/\[|\.\.\./u.test(line));
  expect(lines.length).toBeGreaterThan(path === "README.md" ? 12 : 0);
  for (const line of lines) {
    const given = (line.match(/"[^"]*"|\S+/gu) ?? []).map((part) => part.replaceAll('"', ""));
    expect([line, informationOf(given) !== undefined || parseCall(given).command === given[0]]).toEqual([line, true]);
  }
});

test("the program ends with 2 and one line, and writes nothing", () => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(["bun", cli, "edit", ".", "A.md", ...S, "--onlynote", "--write"]);
  expect([exitCode, stdout.toString(), stderr.toString()]).toEqual([2, "", "edit has no option --onlynote. Did you mean --only-note?\n"]);
  const empty = Bun.spawnSync(["bun", cli]);
  expect([empty.exitCode, empty.stdout.toString(), empty.stderr.toString()]).toEqual([2, "", `${refusal()}\n`]);
});

test("help and the version go to standard output, and end with 0", () => {
  for (const args of [["--version"], ["--help"], ["update", "--help"]]) {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["bun", cli, ...args]);
    expect([exitCode, stdout.toString(), stderr.toString()]).toEqual([0, `${informationOf(args)}\n`, ""]);
  }
});
