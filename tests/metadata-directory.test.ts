import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { filesBelow } from "../scripts/check-engine";
import { changeOf } from "../src/change";
import { MemoryFiles } from "../src/collection-files";
import { diskFiles } from "../src/disk-files";
import { readingOf, schemasIn } from "../src/folder";
import { recoverFolder, vaultOnDisk } from "../src/folder-recovery";
import { applyEdit } from "../src/folder-writes";
import { recoverFiles } from "../src/journal";
import { planMetadataDirectory } from "../src/metadata-directory";
import { ignoresCase } from "../src/names";
import { NoteCache } from "../src/note-cache";
import { WORK } from "../src/paths";
import { modelOf, type Reading } from "../src/reading";
import { VaultWriter } from "../src/vault-write";
import { again, bytes, CLEAN, copying, DEVICE, DISKS, noWork, recovered, type Stop, sorted, Vault, withoutWaits } from "./vault-fixture";

withoutWaits();

const registry = schemasIn(resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema"));
const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const type = (name: string, folder: string, more = "") =>
  `---\nspecification_version: 0.4.0\nnote_type: ${name}\ndescription: D.\nstorage: {folder_pattern: "${folder}"${more}}\nfrontmatter: {title: {type: text}}\n---\n`;
/** With a mark at the start, Windows line ends, comments, and an odd space, which all have to stay. */
const CONFIG =
  "\uFEFF---\r\n# Mine\r\nspecification_version: 0.4.0\r\nname:  own   # the name\r\ndescription: 'D.'\r\n\r\nexclude_paths: [Types/**, Secret/**, .git/**]\r\n---\r\nText.\r\n";
const START: Record<string, string> = {
  "typedmark.md": CONFIG,
  ".typedmark/schemas/task.md": type("task", "Tasks"),
  ".typedmark/schemas/memo.md": type("memo", "Memos/{title}", ", archive: {folder_pattern: Old/Memos}"),
  ".typedmark/templates/task.md": "---\nnote_type: task\n---\nSee [the type](../schemas/task.md).\n",
  ".typedmark/mine/logo.png": "\u0000\u0001 not a text",
  ".typedmark/mine/.hidden": "h",
  ".typedmark/Nested/typedmark.md": CONFIG,
  ".typedmark/Nested/a.md": "a",
  "Tasks/A.md": "---\nnote_type: task\ntitle: A\n---\nAfter [[B]].\n",
  "Tasks/B.md": "---\nnote_type: task\n---\n",
};
const memory = (files: Record<string, string>, ignoring = false) =>
  new MemoryFiles(
    Object.entries(files).map(([path, content]) => [path, bytes(content)] as const),
    { ignoresCase: ignoring },
  );
const read = (files: Reading["files"], more: Partial<Reading> = {}): Reading => ({
  files,
  registry,
  notes: new NoteCache(),
  ignoresCase: ignoresCase(files),
  windows: false,
  folder: "",
  ...more,
});
function folder(files: Record<string, string> = START): string {
  const root = fs.mkdtempSync(join(tmpdir(), "typedmark-metadata-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, path)), { recursive: true });
    fs.writeFileSync(join(root, path), content);
  }
  return root;
}
// The fixture reads a text without its mark.
const text = (content: Uint8Array) => Buffer.from(content).toString("utf8");
const shown = (files: Record<string, string>) => sorted(Object.fromEntries(Object.entries(files).map(([path, own]) => [path, own.replace("\uFEFF", "")])));
const SHOWN = CONFIG.slice(1);
const onDisk = (root: string) => readingOf(root, "", { registry });
const state = (root: string) =>
  sorted(Object.fromEntries(filesBelow(root).flatMap(([path, content]) => (path.startsWith(`${WORK}-`) ? [] : [[path, text(content)]]))));
/** The files after the change, with the new value below the description. */
const under = (files: Record<string, string>, to: string, from = ".typedmark") =>
  sorted(
    Object.fromEntries(
      Object.entries(files).map(([path, content]) => [
        path.startsWith(`${from}/`) ? to + path.slice(from.length) : path,
        path === "typedmark.md" ? content.replace("description: 'D.'\r\n", `description: 'D.'\r\nmetadata_directory: ${to}\r\n`) : content,
      ]),
    ),
  );
const refused = (files: MemoryFiles | Record<string, string>, to: string, more: Partial<Reading> = {}) => {
  const plan = planMetadataDirectory(read(files instanceof MemoryFiles ? files : memory(files), more), to);
  if (plan.unresolved.length) expect([plan.files, plan.folders]).toEqual([[], undefined]);
  return plan.unresolved;
};
const reason = (...given: Parameters<typeof refused>) => refused(...given)[0]?.message;
const config = (more: string, files = START): Record<string, string> => ({
  ...files,
  "typedmark.md": CONFIG.replace("description: 'D.'\r\n", `description: 'D.'\r\n${more}\r\n`),
});

test("the directory moves with everything in it, and back, and each byte is the same", () => {
  const root = folder();
  const before = state(root);
  const rename = (to: string) => {
    const plan = planMetadataDirectory(onDisk(root), to);
    expect(plan.unresolved).toEqual([]);
    applyEdit(root, plan);
  };
  rename("Types");
  expect(state(root)).toEqual(under(START, "Types"));
  expect(fs.existsSync(join(root, ".typedmark"))).toBe(false);
  // Another case, and another name with a space.
  rename("types");
  expect(state(root)).toEqual(under(START, "types"));
  expect(fs.readdirSync(root)).toContain("types");
  rename("My types");
  expect(state(root)).toEqual(under(START, "My types"));
  rename(".typedmark");
  expect(state(root)).toEqual(before);
  expect(fs.existsSync(join(root, WORK))).toBe(false);
});

test("the command shows the plan, and writes it with --write", () => {
  const root = folder();
  const run = (...args: string[]) => {
    const schemas = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
    const { exitCode, stdout } = Bun.spawnSync(["bun", resolve(import.meta.dir, "../src/cli.ts"), "rename-metadata", root, ...args, "--schemas", schemas]);
    return { exitCode, answer: JSON.parse(stdout.toString()) as unknown };
  };
  const answer = { from: ".typedmark", to: "Types", notRewritten: [], unresolved: [] };
  expect(run("Types")).toEqual({ exitCode: 0, answer: { ...answer, written: false } });
  expect(state(root)).toEqual(sorted(START));
  expect(run("Tasks", "--write")).toMatchObject({ exitCode: 1, answer: { written: false } });
  expect(state(root)).toEqual(sorted(START));
  expect(run("Types", "--write")).toEqual({ exitCode: 0, answer: { ...answer, written: true } });
  expect(state(root)).toEqual(under(START, "Types"));
});

test("the model has the same types, notes, and findings after the change", () => {
  // A note without its title, a type that is broken, and a pattern that excludes the new name (CM-30).
  const files = { ...START, ".typedmark/schemas/broken.md": "---\nspecification_version: 0.4.0\n---\n" };
  const seen = (all: Record<string, string>) => {
    const { schemas, notes, documents, report } = modelOf(read(memory(all)));
    return {
      types: [...schemas],
      notes: notes.map(({ path, noteType, values }) => [path, noteType, values]),
      documents: documents.map(({ path }) => path),
      findings: report.results,
    };
  };
  const before = seen(files);
  expect(before.findings.map(({ path }) => path)).toContain(".typedmark/schemas/broken.md");
  expect(before.notes.length).toBe(2);
  const after = JSON.stringify(seen(under(files, "Types")));
  expect(JSON.parse(after.replaceAll("Types/", ".typedmark/"))).toEqual(JSON.parse(JSON.stringify(before)));
  expect(refused(files, "Types")).toEqual([]);
  // Decomposed letters of a disk are the same name for the format.
  const decomposed = under({ ...files, "typedmark.md": CONFIG }, "Me\u0301ta");
  expect(refused(decomposed, ".typedmark")).toEqual([]);
  expect(reason(decomposed, "M\u00e9ta")).toEndWith("it has this name already");
});

test("the key goes with the default, and stays when a person wrote a comment for it", () => {
  const after = (more: string, to: string) => {
    const files = memory(config(more));
    if (!more.includes(".typedmark"))
      for (const [path, content] of Object.entries(START)) if (path.startsWith(".typedmark/")) files.set(path.replace(".typedmark", "Types"), bytes(content));
    if (!more.includes(".typedmark")) files.delete(".typedmark");
    const plan = planMetadataDirectory(read(files), to);
    expect(plan.unresolved).toEqual([]);
    return plan.files[0]!.content;
  };
  const own = (more: string) => config(more)["typedmark.md"]!;
  expect(after("metadata_directory: Types", ".typedmark")).toBe(CONFIG);
  expect(after("metadata_directory: Types   # shown", ".typedmark")).toBe(own("metadata_directory: .typedmark   # shown"));
  expect(after("# Shown\r\nmetadata_directory: Types", ".typedmark")).toBe(own("# Shown\r\nmetadata_directory: .typedmark"));
  expect(after("metadata_directory: .typedmark # hidden", "Types")).toBe(own("metadata_directory: Types # hidden"));
  // A name that YAML would read as another value.
  expect(after("metadata_directory: .typedmark", "2026")).toBe(own('metadata_directory: "2026"'));
});

describe("a name is refused with a reason", () => {
  test.each([
    ["", "one name"],
    [".", "one name"],
    ["..", "one name"],
    ["a/b", "one name"],
    ["a\\b", "one name"],
    ["a\nb", "one name"],
    ["CON", "Windows does not keep"],
    ["a.", "Windows does not keep"],
    ["a:b", "Windows does not keep"],
    ["My\u00a0types", "no-break space"],
    [".git", "another program"],
    [".Obsidian", "another program"],
    [".trash", "another program"],
    [WORK, "another program"],
    [`${WORK.toUpperCase()}-x`, "another program"],
    [".typedmark", "this name already"],
    ["Files", "it is the assets_directory"],
    ["tasks", "tasks is taken by Tasks"],
    ["Tasks", "Tasks is taken"],
    ["typedmark.MD", "is taken by typedmark.md"],
    ["empty", "is taken by Empty"],
    ["caf\u00c9", "is taken by Cafe\u0301"],
    ["Way", "Way is taken"],
    ["Secret", "Secret is taken"],
    ["a b", "is taken by A\u00a0b"],
    ["Memos", "the type memo files its notes there"],
    ["old", "the type memo files its notes there"],
  ])("%j", (name, message) => {
    const files = memory(config("assets_directory: files"));
    files.mark("Empty", "folder");
    files.mark("Cafe\u0301", "folder");
    files.mark("Way", "link");
    files.mark("Secret", "unlisted");
    files.set("A\u00a0b", bytes(""));
    expect(reason(files, name)).toStartWith("The metadata directory cannot be named ");
    expect(reason(files, name)).toContain(message);
  });

  test("a disk can find something that the root lists under another name", () => {
    const files = memory(START);
    const short = Object.assign(Object.create(files) as MemoryFiles, { kind: (path: string) => files.kind(path === "TASKS~1" ? "Tasks" : path) });
    expect(reason(Object.assign(short, { list: files.list.bind(files), read: files.read.bind(files), exists: files.exists.bind(files) }), "TASKS~1")).toContain(
      "TASKS~1 is taken",
    );
  });

  test("the collection cannot be planned on", () => {
    const { "typedmark.md": own, "Tasks/A.md": note } = START;
    expect(reason({ "typedmark.md": own!, "Tasks/A.md": note! }, "Types")).toBe("the collection has no folder .typedmark");
    const linked = memory({ "typedmark.md": own! });
    linked.mark(".typedmark", "link");
    expect(reason(linked, "Types")).toBe(".typedmark is a link to another folder");
    expect(reason({ "typedmark.md": own!, ".typedmark": "" }, "Types")).toBe(".typedmark is a file");
    expect(refused({ ...START, "typedmark.md": own!.replace("0.4.0", "0.9.0") }, "Types")).toEqual([
      { rule: "FND-92", message: "typedmark.md cannot be used: Unsupported specification version 0.9.0" },
    ]);
    expect(refused(START, "Types", { interrupted: "A write was interrupted" })).toEqual([{ rule: "ER-14", message: "A write was interrupted" }]);
    expect(
      reason(
        {
          ...START,
          "typedmark.md": own!
            .replace("name:  own", "name: &a own\r\nlabel: *a")
            .replace("description: 'D.'", "metadata_directory: &b .typedmark\r\ndescription: *b"),
        },
        "Types",
      ),
    ).toContain("typedmark.md cannot be changed");
  });

  test("a rule would have a new problem", () => {
    const files = config("extensions: {'typedmark:automation': 0.1.0}");
    // The first folder of this type can have any name, so only the rule says that it is this one.
    files[".typedmark/schemas/free.md"] = type("free", "{title}");
    files[".typedmark/automations/file.md"] =
      "---\nspecification_version: 0.4.0\nautomation: file\ndescription: D.\ntrigger: {kind: event, event: note.created}\nscope: {note_types: [free]}\nactions: [{kind: move_note, path: 'Rules/x.md'}]\n---\n";
    expect(refused(files, "Kinds")).toEqual([]);
    expect(reason(files, "Rules")).toStartWith("Rules/automations/file.md would have a new problem: ");
  });
});

test("each file that names the old directory in a link is listed, and none is changed", () => {
  const files: Record<string, string> = {
    ...config("assets_directory: .typedmark/files"),
    "Tasks/Root link.md": "[[.typedmark/schemas/task]]",
    "Tasks/Way.md": "[x](../.typedmark/schemas/task.md)",
    "Tasks/Coded.md": "[x](../%2Etypedmark/mine/logo.png)",
    "Tasks/Value.md": '---\nup: "[[.TypedMark/schemas/task|the type]]"\n---\n',
    "Folder.md": "[x](.typedmark)",
    "Board.canvas": '{"nodes":[{"type":"file","file":".typedmark/schemas/task.md"}]}',
    "Vault.canvas": '{"nodes":[{"type":"file","file":"Notes/Own/.typedmark/schemas/task.md"}]}',
    "All.base": "filters: file.inFolder('.typedmark')\n",
    ".typedmark/mine/out.md": "[x](../../.typedmark/schemas/task.md)",
    // These do not name it.
    "Prose.md": "The types are in .typedmark, see `.typedmark/schemas`. [[.typedmark]]",
    "Other/Way.md": "[x](.typedmark/a.md) [y](../Other/.typedmark/a.md)",
    "Other.canvas": '{"nodes":[{"type":"file","file":"Elsewhere/.typedmark/a.md"}]}',
    ".typedmark/mine/in.md": "[x](../schemas/task.md)",
  };
  const plan = planMetadataDirectory(read(memory(files), { folder: "C:\\Users\\Me\\Notes\\Own" }), "Types");
  expect(plan.unresolved).toEqual([]);
  expect(plan.notRewritten).toEqual([
    "All.base",
    "Board.canvas",
    "Folder.md",
    "Tasks/Coded.md",
    "Tasks/Root link.md",
    "Tasks/Value.md",
    "Tasks/Way.md",
    "Types/mine/out.md",
    "Vault.canvas",
    "typedmark.md",
  ]);
  expect(plan.files.map(({ path }) => path)).toEqual(["typedmark.md"]);
});

describe("the writer of a folder", () => {
  const planned = (root: string, to = "Types") => planMetadataDirectory(onDisk(root), to);
  /** Run while the calls that change the disk fail from call `at` on, as when the process stops, or only that call. */
  function failing(at: number, how: "once" | "stop", action: () => void): { calls: number; failed: boolean } {
    let calls = 0;
    const spies = (["writeFileSync", "renameSync", "mkdirSync", "unlinkSync", "rmdirSync", "chmodSync"] as const).map((name) => {
      const real = fs[name] as (...args: unknown[]) => unknown;
      return spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
        const call = calls++;
        if (how === "once" ? call === at : call >= at) throw new Error("no write");
        return real(...args);
      }) as never);
    });
    try {
      action();
      return { calls, failed: false };
    } catch {
      return { calls, failed: true };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }

  test.each(["Types", ".TypedMark"])("each stop and each failure leaves all old or all new, as %s", (to) => {
    const [before, after] = [sorted(START), under(START, to)];
    const seen = { old: 0, new: 0 };
    for (const how of ["stop", "once"] as const)
      for (let at = 0; ; at++) {
        const root = folder();
        const plan = planned(root, to);
        const { calls } = failing(at, how, () => applyEdit(root, plan));
        if (fs.existsSync(join(root, WORK))) expect(recoverFiles(root)).toEqual({ kept: [], missing: [], lost: [] });
        const now = state(root);
        const isNew = now["typedmark.md"] !== CONFIG;
        expect({ how, at, now }).toEqual({ how, at, now: isNew ? after : before });
        seen[isNew ? "new" : "old"]++;
        // The recovery stops too.
        if (how === "stop" && !isNew)
          for (const again of [0, 1, 2, 3, 4]) {
            const other = folder();
            const plan = planned(other, to);
            failing(at, "stop", () => applyEdit(other, plan));
            failing(again, "stop", () => recoverFiles(other));
            if (fs.existsSync(join(other, WORK))) recoverFiles(other);
            expect({ at, again, now: state(other) }).toEqual({ at, again, now: before });
          }
        if (calls <= at) break;
      }
    expect(seen.old).toBeGreaterThan(10);
    expect(seen.new).toBeGreaterThan(2);
  });

  test("a name that is taken after the plan is not overwritten", () => {
    for (const make of [(path: string) => fs.mkdirSync(path), (path: string) => fs.writeFileSync(path, "mine")]) {
      const root = folder();
      const plan = planned(root, "Kinds");
      make(join(root, "Kinds"));
      expect(() => applyEdit(root, plan)).toThrow(/Kinds.*nothing was written/u);
      expect(fs.existsSync(join(root, ".typedmark/schemas/task.md"))).toBe(true);
      expect(fs.existsSync(join(root, WORK))).toBe(false);
    }
    // An excluded folder with files is no part of the state of a plan either.
    const root = folder();
    const plan = planned(root);
    fs.mkdirSync(join(root, "Types"));
    fs.writeFileSync(join(root, "Types/mine.md"), "mine");
    expect(() => applyEdit(root, plan)).toThrow("Types is taken; nothing was written");
  });

  /** Another program acts just before the folder gets its new name. */
  const during = (root: string, act: () => void) => {
    const plan = planned(root);
    const real = fs.renameSync;
    let acts = true;
    const own = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      real(from, to);
      // The journal has its name, so the next step is the folder.
      if (acts && String(to).endsWith("journal.json")) {
        acts = false;
        act();
      }
    });
    try {
      applyEdit(root, plan);
    } finally {
      own.mockRestore();
    }
  };
  test("a folder that comes during the write stays, and the old files are back", () => {
    for (const inside of [undefined, "mine.txt"]) {
      const root = folder();
      const act = () => {
        fs.mkdirSync(join(root, "Types"));
        if (inside) fs.writeFileSync(join(root, "Types", inside), "mine");
      };
      expect(() => during(root, act)).toThrow("Types is taken");
      expect(fs.existsSync(join(root, "Types"))).toBe(true);
      expect(state(root)).toEqual(sorted({ ...START, ...(inside ? { [`Types/${inside}`]: "mine" } : {}) }));
      expect(fs.existsSync(join(root, WORK))).toBe(false);
    }
  });

  test("a recovery stops when somebody made the old directory again, and goes on when it is away", () => {
    // The step after the new name of the folder is the text.
    for (let at = 0; ; at++) {
      const root = folder();
      const plan = planned(root);
      const { failed } = failing(at, "stop", () => applyEdit(root, plan));
      expect(failed).toBe(true);
      if (state(root)["typedmark.md"] === CONFIG) continue;
      fs.mkdirSync(join(root, ".typedmark"));
      expect(() => recoverFiles(root)).toThrow("These files changed after the interrupted write: .typedmark. Move each one out");
      expect(fs.existsSync(join(root, "Types/schemas/task.md"))).toBe(true);
      fs.rmdirSync(join(root, ".typedmark"));
      recoverFiles(root);
      expect(state(root)).toEqual(sorted(START));
      break;
    }
  });
});

describe("the writer of a vault", () => {
  const disks = Object.keys(DISKS) as Array<keyof typeof DISKS>;
  async function write(vault: Vault, to: string) {
    const files = new MemoryFiles([], vault.options);
    for (const [path, { content }] of vault.items) if (path) content ? files.set(path, content) : files.mark(path, "folder");
    const reading = read(files);
    const plan = planMetadataDirectory(reading, to);
    expect(plan.unresolved).toEqual([]);
    return new VaultWriter(vault, DEVICE).write(changeOf(reading, plan), plan.state);
  }
  test.each(disks)("there and back, with a new case, on %s", async (disk) => {
    const vault = new Vault(START, DISKS[disk]);
    await vault.makeFolder(".typedmark/empty");
    const [before, folders] = [vault.files(), vault.folders()];
    for (const to of ["Types", "types"]) {
      expect(await write(vault, to)).toEqual({ kind: "written" });
      expect(vault.files()).toEqual(shown(under(START, to)));
      expect(text(vault.items.get("typedmark.md")!.content!)).toStartWith("\uFEFF---\r\n");
      expect(vault.folders()).toEqual(expect.arrayContaining([to, `${to}/empty`]));
      expect(vault.folders()).not.toContain(".typedmark");
    }
    expect(await write(vault, ".typedmark")).toEqual({ kind: "written" });
    expect(vault.files()).toEqual(before);
    expect(vault.folders().filter((path) => !path.startsWith(WORK))).toEqual(folders);
    noWork(vault);
  });

  test.each(disks.flatMap((disk) => ["Types", ".TypedMark"].map((to) => [disk, to] as const)))(
    "the app can stop at each call and in each text on %s, as %s",
    async (disk, to) => {
      const start = new Vault(START, DISKS[disk]);
      const whole = start.copy();
      expect(await write(whole, to)).toEqual({ kind: "written" });
      const [before, after] = [start.files(), whole.files()];
      const seen = { old: 0, new: 0 };
      for (let at = 0; at < whole.calls; at++)
        for (const cut of whole.written[at]! > 1 ? [undefined, 1] : [undefined]) {
          const vault = start.copy();
          vault.stop = { at, cut };
          await write(vault, to);
          const next = again(vault);
          const { half: _, ...rest } = (await recovered(next)) ?? CLEAN;
          expect({ at, cut, rest }).toEqual({ at, cut, rest: { edited: [], taken: [], missing: [], lost: [] } });
          const files = next.files();
          const isNew = files["typedmark.md"] !== SHOWN;
          expect({ at, cut, files }).toEqual({ at, cut, files: isNew ? after : before });
          seen[isNew ? "new" : "old"]++;
        }
      expect(seen.old).toBeGreaterThan(20);
      expect(seen.new).toBeGreaterThan(3);
    },
  );

  test("a name that is taken after the plan is refused, and a no-break space too", async () => {
    const files = memory(START);
    const plan = planMetadataDirectory(read(files), "Types");
    const change = changeOf({ files }, plan);
    const vault = new Vault(START);
    await vault.makeFolder("types");
    const refusal = async (own: typeof change) => new VaultWriter(vault, DEVICE).write(own, plan.state);
    expect(await refusal(change)).toEqual({ kind: "refused", reason: { rule_id: "ER-14", message: "Types is taken by types; nothing was written" } });
    expect(await refusal({ ...change, folders: [{ from: ".typedmark", to: "My\u202ftypes" }] })).toMatchObject({
      kind: "refused",
      reason: { message: "Obsidian writes a normal space for the no-break space in My\u202ftypes; nothing was written" },
    });
    expect(vault.files()).toEqual(shown(START));
  });

  test("a folder that is gone at the end is told", async () => {
    const vault = new Vault(START);
    vault.before = (_, name, path) => {
      if (name === "read" && path === "typedmark.md" && vault.get(path) !== SHOWN && vault.find("Types") !== undefined) vault.drop("Types");
    };
    expect(await write(vault, "Types")).toEqual({ kind: "changed", paths: ["Types"] });
  });

  test("the command brings back what an app left at each stop", async () => {
    let old = 0;
    for (let at = 0; ; at++) {
      const root = folder();
      const reading = onDisk(root);
      const plan = planMetadataDirectory(reading, "Types");
      const files = vaultOnDisk(root);
      let calls = 0;
      const stopped = new Proxy(files, {
        get:
          (target, name: keyof typeof files) =>
          (...given: never[]) => {
            if (calls++ >= at) throw new Error("the app was ended");
            return (target[name] as (...all: never[]) => unknown)(...given);
          },
      });
      await new VaultWriter(stopped, { ...DEVICE, process: { pid: 2 ** 30, host: (await import("node:os")).hostname(), platform: process.platform } }).write(
        changeOf(reading, plan),
        plan.state,
      );
      if (fs.existsSync(join(root, WORK))) await recoverFolder(root);
      const now = state(root);
      const isNew = now["typedmark.md"] !== CONFIG;
      expect({ at, now }).toEqual({ at, now: isNew ? under(START, "Types") : sorted(START) });
      if (!isNew) old++;
      if (calls <= at) break;
    }
    expect(old).toBeGreaterThan(20);
  }, 60_000);
});
