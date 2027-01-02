import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, hostname, tmpdir } from "node:os";
import { delimiter, join, relative, resolve } from "node:path";
import { stringify } from "yaml";
import { makePackage, npm } from "./package";

/*
 * Installs the package with npm in an empty folder, as a person does, and compares the command on Node
 * with the source files on Bun: golden vectors, and a walk through the commands on two copies of the
 * same collections. Both must give the same bytes, the same exit codes, and the same files. Each vector
 * starts two programs, so without `--all` it takes the ones with query or writer cases, and each third of the others.
 */

const [repository, started] = [resolve(import.meta.dirname, ".."), Date.now()];
const specification = resolve(repository, "../TypedMarkSpecification");
const example = resolve(repository, "../TypedMarkExample");
const systems = resolve(repository, "../TypedMarkSystemsMarketplace/systems");
/** Jobs at once. Most of them run two programs. */
const LANES = Math.min(5, Math.max(2, Math.floor(availableParallelism() / 2)));
const TASK = "Tasks/Acheter du bois.md";
const windows = process.platform === "win32";

interface Answer {
  code: number | null;
  stdout: string;
  stderr: string;
}
interface Running {
  input?: string;
  /** The answers to wait for before the input ends. */
  lines?: number;
  shell?: boolean;
  env?: NodeJS.ProcessEnv;
}
/** Run a program to its end, in a folder that is none of its own. */
function run(file: string, args: string[], { input, lines = 0, shell = false, env = process.env }: Running = {}): Promise<Answer> {
  return new Promise((done, failed) => {
    const child = spawn(file, args, { cwd: elsewhere, shell, env, windowsHide: true });
    const [stdout, stderr]: [Buffer[], Buffer[]] = [[], []];
    let seen = 0;
    const end = () => void (seen >= lines && child.stdin.end());
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.stdout.on("data", (chunk: Buffer) => {
      stdout.push(chunk);
      for (const byte of chunk) if (byte === 10) seen++;
      end();
    });
    child.once("error", failed);
    child.once("close", (code) => done({ code, stdout: Buffer.concat(stdout).toString("latin1"), stderr: Buffer.concat(stderr).toString("latin1") }));
    child.stdin.on("error", () => {});
    if (input) child.stdin.write(input);
    end();
  });
}

const failures: string[] = [];
let compared = 0;
function expectSame(what: string, actual: unknown, expected: unknown): void {
  compared++;
  const [left, right] = [JSON.stringify(actual), JSON.stringify(expected)];
  if (left === right) return;
  let at = 0;
  while (left[at] === right[at]) at++;
  const part = (text: string) => text.slice(Math.max(0, at - 200), at + 300);
  failures.push(`${what}\n  installed: ${part(left)}\n  source:    ${part(right)}`);
}

// A name with a space and an accent, as the folder of a person can have.
const work = mkdtempSync(join(realpathSync.native(tmpdir()), "typedmark package é "));
const [prefix, elsewhere] = [join(work, "installed"), join(work, "elsewhere")];
for (const folder of [prefix, elsewhere]) mkdirSync(folder);
try {
  const archive = await makePackage();
  npm("install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", archive);
  const bin = windows ? prefix : join(prefix, "bin");
  const home = join(prefix, windows ? "node_modules" : "lib/node_modules", "typedmark");
  const PATH = `${bin}${delimiter}${process.env.PATH}`;
  const env = { ...process.env, PATH };
  if (windows) for (const name of Object.keys(env)) if (name !== "PATH" && name.toUpperCase() === "PATH") delete env[name as keyof typeof env];
  const [program, source] = [join(home, "lib/cli.js"), join(repository, "src/cli.ts")];
  const installed = (args: string[], options?: Running) => run("node", [program, ...args], options);
  const fromSource = (args: string[], options?: Running) => run(process.execPath, [source, ...args], options);
  const node = (await run("node", ["--version"])).stdout.trim();
  console.log(`Installed ${archive} with npm for Node ${node} (${seconds()})`);

  const files = readdirSync(home, { recursive: true, encoding: "utf8" }).map((path) => path.replaceAll("\\", "/"));
  const schemas = readdirSync(join(repository, "schemas")).map((name) => `schemas/${name}`);
  expectSame(
    "the files of the package",
    files.filter((path) => !path.startsWith("node_modules")).sort(),
    ["LICENSE", "README.md", "lib", "lib/cli.js", "lib/program.js", "lib/sandbox-process.js", "package.json", "schemas", ...schemas].sort(),
  );
  const { private: unpublished, license, engines } = JSON.parse(readFileSync(join(home, "package.json"), "utf8"));
  expectSame(
    "npm can publish the package, with its license and the Node that it needs",
    [unpublished, license, engines],
    [undefined, "MIT", { node: ">=22.11" }],
  );

  const jobs: Array<() => Promise<void>> = [server, oneNote, severalNotes, systemsOfOne, newCollections, largeOutput, asPerson, withoutCollection];
  const golden = join(specification, "schema/fixtures/golden");
  const all = readdirSync(golden, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  const hasCases = (name: string) => readdirSync(join(golden, name)).some((file) => file.endsWith("-cases.json"));
  const vectors = process.argv.includes("--all") ? all : all.filter(({ name }, index) => index % 3 === 0 || hasCases(name));
  for (const { name } of vectors)
    jobs.push(async () => {
      const args = ["run-vector", join(golden, name)];
      const [actual, expected] = await Promise.all([installed(args), fromSource(args)]);
      expectSame(`vector ${name}`, actual, expected);
    });
  await Promise.all(
    Array.from({ length: LANES }, async () => {
      for (let job = jobs.shift(); job; job = jobs.shift()) await job().catch((error: Error) => failures.push(`${error.stack}`));
    }),
  );
  for (const failure of failures) console.error(`\n${failure}`);
  console.log(`${vectors.length} of ${all.length} golden vectors. ${compared} comparisons, ${failures.length} differences, on Node ${node} (${seconds()})`);
  if (failures.length || vectors.length < 50) process.exitCode = 1;

  /** The command as a shell finds it, through the file that npm made for it. */
  async function asPerson(): Promise<void> {
    const call = (line: string) => run(line, [], { shell: true, env });
    const { version } = JSON.parse(readFileSync(join(repository, "package.json"), "utf8")) as { version: string };
    expectSame("--version", await call("typedmark --version"), { code: 0, stdout: `${version}\n`, stderr: "" });
    const help = await call("typedmark --help");
    expectSame("--help names the command", [help.code, help.stdout.startsWith("Usage: typedmark <command>"), help.stdout.includes("bun")], [0, true, false]);
    expectSame("a wrong argument", await call("typedmark validate"), {
      code: 2,
      stdout: "",
      stderr:
        "validate requires <collection> [--mode system_definition|instantiated_collection|both] [--scope core|full] [--note <note> | --summary] [--schemas <directory>]\n",
    });
    const root = join(work, "a person's notes");
    copy(example, root);
    const created = await call(`typedmark create "${root}" note --set "title=Une idée à deux" --write`);
    expectSame("create through the shell", [created.code, created.stderr, existsSync(join(root, "Notes/Une idée à deux.md"))], [0, "", true]);
    // The server names the command that puts the old files back, and that text is a command of the shell.
    mkdirSync(join(root, ".typedmark-update"));
    const gone = Number((await run("node", ["-p", "process.pid"])).stdout);
    writeFileSync(join(root, ".typedmark-update/writer"), JSON.stringify({ pid: gone, host: hostname() }));
    const { stdout } = await installed(["mcp", root], conversation(["return typedmark.describe().notes"]));
    const command = /typedmark update .*? --recover/u.exec(resultsOf(utf8(stdout))[0].notice)?.[0];
    expectSame("the command of the notice", command, `typedmark update "${root.replaceAll("\\", "/")}" --recover`);
    const recovered = await call(command!);
    expectSame("the recovery", [recovered.code, recovered.stderr, existsSync(join(root, ".typedmark-update"))], [0, "", false]);
  }

  async function server(): Promise<void> {
    const both = async (what: string, options: string[], codes: string[]) => {
      const answers = await Promise.all(
        [installed, fromSource].map(async (start, index) => {
          const root = join(work, `served ${index}`);
          copy(join(systems, "action-management"), root);
          const answer = await start(["mcp", root, ...options], conversation(codes));
          return { ...withoutPlace(answer, root), files: tree(root) };
        }),
      );
      const before = failures.length;
      expectSame(what, answers[0], answers[1]);
      // A difference shows its first place alone, and why a process ended is at the end of this output.
      if (failures.length > before) failures.push(...answers.map(({ stderr }) => `error output: ${stderr}`));
      return resultsOf(answers[0]!.stdout);
    };
    const create = 'const { plan } = typedmark.create("task", { values: { title: "Été" } });';
    const readings = [
      "return typedmark.describe()",
      "return typedmark.validate({ summary: true })",
      `${create} return plan ?? "no plan"`,
      "for (;;);",
      "return 1",
    ];
    const answers = await both("mcp", [], readings);
    expectSame("the time limit of the code", [answers.length, answers[3].error.name, answers[4].result], [5, "TimeLimit", 1]);
    const [written] = await both("mcp --write", ["--write"], [`${create} return typedmark.apply(plan).files`]);
    expectSame("apply", written.result, ["Tasks/Été.md"]);
  }

  /** An output that is longer than what a pipe holds, for a program that reads it late. */
  async function largeOutput(): Promise<void> {
    const root = join(work, "large");
    copy(example, root);
    mkdirSync(join(root, "Notes"), { recursive: true });
    for (let index = 0; index < 1_500; index++) {
      const title = `Note ${index} ${"long ".repeat(20).trim()}`;
      writeFileSync(join(root, `Notes/${title}.md`), `---\n${stringify({ note_type: "note", title, tags: ["typedmark/example"], unknown: 1 })}---\nText.\n`);
    }
    const reader = join(work, "late reader.mjs");
    writeFileSync(reader, "setTimeout(() => process.stdin.pipe(process.stdout), 2_000);\n");
    for (const args of [["capabilities"], ["validate", root], ["view", root, "notes"], ["view", root, "notes", "--format", "json"]]) {
      const line = `${["typedmark", ...args].map((arg) => `"${arg}"`).join(" ")} | node "${reader}"`;
      const [actual, expected] = await Promise.all([run(line, [], { shell: true, env }), fromSource(args)]);
      expectSame(`${args[0]} for a late reader`, actual.stdout, expected.stdout);
      if (args.length > 1 && actual.stdout.length < 200_000) failures.push(`${args.join(" ")} gives only ${actual.stdout.length} bytes`);
    }
  }

  async function withoutCollection(): Promise<void> {
    const none = join(work, "none");
    for (const args of [
      ["capabilities"],
      ["validate", none],
      ["describe", elsewhere],
      ["edit", none, "a", "--sett", "a=b"],
      ["validate", example, "--schemas", none],
    ])
      expectSame(args.join(" "), await installed(args), await fromSource(args));
  }

  async function oneNote(): Promise<void> {
    const { both, succeeds } = await walk("one note");
    await succeeds("validate", "@notes");
    await succeeds("validate", "@notes", "--summary", "--schemas", join(specification, "schema/json-schema"));
    await succeeds("create", "@notes", "task", "--set", "title=Été");
    await succeeds("read", "@notes", "Acheter du bois");
    await both("read", "@notes", "Nothing");
    for (const write of [[], ["--write"]]) {
      await succeeds("edit", "@notes", TASK, "--set", "status=doing", "--set", "due=2027-01-31", ...write);
      await both("edit", "@notes", TASK, "--set", "status=nothing", ...write);
      await both("edit", "@notes", TASK, "--set", "status=[", ...write);
      await succeeds("capture", "@notes", TASK, "--heading", "Journal", "--add-heading", "--text", "- Été", ...write);
      await both("capture", "@notes", TASK, "--text", "- Été", ...write);
      await succeeds("rename", "@notes", TASK, "Tasks/Été.md", ...write);
    }
    await both("validate", "@notes", "--note", "Été");
    for (const write of [[], ["--write"]]) await succeeds("delete", "@notes", "Tasks/Été.md", ...write);
    await both("delete", "@notes", "Tasks/Été.md");
  }

  async function severalNotes(): Promise<void> {
    const { both, succeeds } = await walk("several notes");
    await succeeds("describe", "@notes", "--language", "fr");
    await succeeds("view", "@notes", "tasks-by-status");
    await succeeds("view", "@notes", "work-breakdown", "--format", "json", "--language", "fr");
    await succeeds("query", "@notes", "--query", "@query.json", "--query-version", "0.1.0");
    await succeeds("effective-schema", "@notes", "task");
    await succeeds("translations", "@notes", "--language", "fr");
    const digest = createHash("sha256")
      .update(readFileSync(join(work, "several notes 0/notes", TASK)))
      .digest("hex");
    for (const write of [[], ["--write"]]) {
      await succeeds("repair", "@notes", ...write);
      await succeeds("refresh", "@notes", ...write);
      await succeeds("suggest-types", "@notes", ...write);
      await both("set-item", "@notes", TASK, "--digest", digest, "--line", "1", "--checked", "true", ...write);
      await succeeds("move", "@notes", "tasks-by-status", TASK, "--digest", digest, "--column", "done", ...write);
    }
    await both("retype", "@notes", TASK, "--to", "idea", "--write");
  }

  async function systemsOfOne(): Promise<void> {
    const { both, succeeds } = await walk("systems of one");
    for (const write of [[], ["--write"]]) {
      await succeeds("upgrade", "@notes", ...write);
      await both("add", "@notes", "--system", "@meeting-management", ...write);
      await both("update", "@notes", "--from", "@action-management", "--to", "@action-management", ...write);
      await succeeds("rename-metadata", "@notes", "types", ...write);
    }
    await both("update", "@notes", "--recover");
    await succeeds("validate", "@notes", "--summary");
  }

  async function newCollections(): Promise<void> {
    const { both } = await walk("new collections");
    await both("migration-readiness", "@action-management", "--from", "0.4.0");
    for (const write of [[], ["--write"]]) await both("adopt", "@loose", "--system", "@example", "--name", "loose", "--description", "Loose.", ...write);
    await both("compose", "@both", "--name", "both", "--description", "Both.", "--source", "@action-management", "--source", "@meeting-management");
  }

  /** Commands one after the other, each program on its own copies of the systems, and of a collection in `notes` with one task. */
  async function walk(name: string) {
    const places = [0, 1].map((index) => join(work, `${name} ${index}`)) as [string, string];
    for (const place of places) {
      mkdirSync(place);
      copy(example, join(place, "example"));
      for (const system of ["action-management", "meeting-management"]) copy(join(systems, system), join(place, system));
      mkdirSync(join(place, "loose"));
      writeFileSync(join(place, "loose/Une idée.md"), "# Une idée\n\nText with a [[Link]].\n");
      const query = { specification_version: "0.5.0", note_types: ["task"], select: [{ kind: "field", field: "title", as: "title" }] };
      writeFileSync(join(place, "query.json"), JSON.stringify(query));
    }
    const both = async (...args: string[]) => {
      // `@` stands for the folder of this program.
      const at = (place: string) => args.map((arg) => arg.replace(/^@/u, `${place}/`));
      const answers = await Promise.all([installed(at(places[0])), fromSource(at(places[1]))]);
      const [actual, expected] = answers.map((answer, index) => ({ ...withoutPlace(answer, places[index]!), files: tree(places[index]!) }));
      expectSame(args.join(" "), actual, expected);
      return answers[0];
    };
    const succeeds = async (...args: string[]) => {
      const { code, stdout, stderr } = await both(...args);
      if (code !== 0) failures.push(`${args.join(" ")} ended with ${code}: ${utf8(stderr || stdout.slice(-500))}`);
    };
    await succeeds("instantiate", "@action-management", "@notes", "--name", "mine", "--description", "Été");
    await succeeds("create", "@notes", "task", "--set", "title=Acheter du bois", "--write");
    return { both, succeeds };
  }
} finally {
  // Windows holds the folder of a process for a moment after its end.
  rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

/** A conversation with the server: its start, the list of its tools, and one `execute` for each code. */
function conversation(codes: string[]): Running {
  const clientInfo = { name: "check", version: "1" };
  const messages = [
    { id: "start", method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo } },
    { method: "notifications/initialized" },
    { id: "tools", method: "tools/list" },
    ...codes.map((code, id) => ({ id, method: "tools/call", params: { name: "execute", arguments: { code } } })),
  ];
  return { input: messages.map((message) => `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`).join(""), lines: codes.length + 2 };
}
/** What each `execute` of a conversation gave. */
function resultsOf(stdout: string) {
  const lines = stdout.trimEnd().split("\n").slice(2);
  return lines.map((line) => JSON.parse(line).result.structuredContent);
}
function copy(from: string, to: string): void {
  cpSync(from, to, { recursive: true, dereference: true, filter: (path) => !/^(?:\.git|\.github|\.claude|evidence)$/u.test(relative(from, path)) });
}
/** Every file with its content, and every folder. */
function tree(root: string): string[][] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      return [relative(root, path), entry.isFile() ? readFileSync(path, "latin1") : ""];
    })
    .sort(([left], [right]) => (left! < right! ? -1 : 1));
}
function utf8(text: string): string {
  return Buffer.from(text, "latin1").toString("utf8");
}
/** An answer without the name of its own folder. */
function withoutPlace({ code, stdout, stderr }: Answer, root: string): Answer {
  const names = [root, root.replaceAll("\\", "/"), JSON.stringify(root).slice(1, -1)];
  const clean = (text: string) => names.reduce((rest, name) => rest.replaceAll(name, "@"), utf8(text));
  return { code, stdout: clean(stdout), stderr: clean(stderr) };
}
function seconds(): string {
  return `${Math.round((Date.now() - started) / 1000)} s`;
}
