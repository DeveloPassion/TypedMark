import { describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import type { Reading } from "../src/reading";
import { applyCreate, applyEdit, applyRetype, applySuggestions } from "../src/folder-writes";
import { diskFiles } from "../src/disk-files";
import { validateCollection, readingOf } from "../src/folder";
import { planAddition } from "../src/add-system";
import { collectionState, differences } from "../src/collection-state";
import { planCreate } from "../src/create";
import { planEdit } from "../src/edits";
import { interruption, recoverFiles, WORK, writeFiles } from "../src/journal";
import { planRetype } from "../src/retype";
import { suggestTypes, planSuggestions } from "../src/suggest-types";
import { applyUpdate } from "../src/update";
import { applyUpgrade, planUpgrade } from "../src/upgrade";
import { collection, plan as planUpdate, read, schema, schemaDirectory, second, snapshot, system, write } from "./update-fixture";

const { rmSync } = fs;
/** A sequence needs the extension for generated values. */
async function sequences(): Promise<string> {
  const root = await collection(system());
  write(root, "typedmark.md", read(root, "typedmark.md").replace('"typedmark:systems": 0.1.0', '"typedmark:systems": 0.1.0, "typedmark:authoring": 0.1.0'));
  return root;
}
const errors = (root: string) =>
  validateCollection({ collectionRoot: root, schemaDirectory }).results.filter(({ severity }) => severity === "error" || severity === "warn");
const person = (title: string, extra = "") => `---\nnote_type: person\ntitle: ${title}\n${extra}---\n`;
const task = (title: string, body = "") => `---\nnote_type: task\ntitle: ${title}\n---\n${body}`;
const create = (root: string, noteType: string, values: Record<string, unknown>) => planCreate(readingOf(root, schemaDirectory), { noteType, values });
const edit = (root: string, path: string, set: Record<string, unknown>) => planEdit(readingOf(root, schemaDirectory), { path, set });
const rename = (root: string, path: string, renameTo: string) => planEdit(readingOf(root, schemaDirectory), { path, renameTo });

describe("two plans that were made at the same time", () => {
  test("do not take the same number of a sequence", async () => {
    const root = await sequences();
    write(
      root,
      ".typedmark/schemas/ticket.md",
      schema("ticket", '{folder_pattern: Tickets, note_name_pattern: "{number}"}', ["number: {type: integer, generated: {sequence: {}}, unique: true}"]),
    );
    const [first, late] = [create(root, "ticket", {}), create(root, "ticket", {})];
    expect([first.path, late.path]).toEqual(["Tickets/1.md", "Tickets/1.md"]);
    applyCreate(root, first);
    // The number is part of the name here, so the place shows it too. Without that, only the state does.
    fs.renameSync(join(root, "Tickets/1.md"), join(root, "Tickets/first.md"));
    const before = snapshot(root);
    expect(() => applyCreate(root, late)).toThrow("The collection changed after the plan: Tickets/first.md. Make the plan again; nothing was written");
    expect(snapshot(root)).toEqual(before);
    expect(create(root, "ticket", {}).path).toBe("Tickets/2.md");
  });

  test("do not give a name that a new link uses to another note (ER-33)", async () => {
    const root = await collection(system(), { "People/Q.md": person("Q", "aliases: [Nick]\n") });
    const linking = create(root, "task", { title: "T", owner: "[[Nick]]" });
    expect(linking.unresolved).toEqual([]);
    applyCreate(root, create(root, "person", { title: "Nick" }));
    expect(() => applyCreate(root, linking)).toThrow("People/Nick.md");
    // The next plan sees the note, so the caller learns whom the name reaches.
    applyCreate(root, create(root, "task", { title: "T", owner: "[[Nick]]" }));
    expect(planEdit(readingOf(root, schemaDirectory), { path: "People/Nick.md", renameTo: "People/Nic.md" }).rewrites).toEqual([
      { path: "Tasks/T.md", links: 1 },
    ]);
  });

  test("do not leave a new link to a note that moved", async () => {
    const root = await collection(system());
    const linking = [create(root, "task", { title: "T", owner: "[[Ann]]" }), edit(root, "Tasks/Call.md", { owner: "[[People/Ann]]", effort: 2 })];
    write(root, "Tasks/Free.md", task("Free"));
    const free = edit(root, "Tasks/Free.md", { owner: "[[Ann]]" });
    applyEdit(root, rename(root, "Tasks/Call.md", "Tasks/Call.md"));
    applyEdit(root, edit(root, "People/Ann.md", { title: "Anna" }));
    expect(read(root, "People/Anna.md")).toContain("Anna");
    expect(() => applyCreate(root, linking[0] as ReturnType<typeof create>)).toThrow("The collection changed after the plan");
    expect(() => applyEdit(root, free)).toThrow("The collection changed after the plan: People/Ann.md, People/Anna.md, Tasks/Call.md");
    expect(errors(root)).toEqual([]);
  });

  test("in two processes, end with one note for each creation", async () => {
    const root = await sequences();
    write(
      root,
      ".typedmark/schemas/ticket.md",
      schema("ticket", '{folder_pattern: Tickets, note_name_pattern: "{title}"}', [
        "title: {type: text, not_blank: true}",
        "number: {type: integer, generated: {sequence: {}}, unique: true}",
      ]),
    );
    const cli = resolve(import.meta.dir, "../src/cli.ts");
    const attempt = async (title: string): Promise<void> => {
      for (let tries = 0; tries < 20; tries++) {
        const run = Bun.spawn([process.execPath, cli, "create", root, "ticket", "--set", `title=${title}`, "--schemas", schemaDirectory, "--write"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, error] = [await run.exited, await new Response(run.stderr).text()];
        if (code === 0) return;
        if (error) expect(error).toMatch(/changed after the plan|Another write is running|Another write or recovery came first|EPERM|EBUSY/u);
      }
      throw new Error(`${title} was never written`);
    };
    await Promise.all(["A", "B", "C"].map(attempt));
    expect(errors(root)).toEqual([]);
    const numbers = ["A", "B", "C"].map((title) => Number(/number: (\d+)/u.exec(read(root, `Tickets/${title}.md`))![1]));
    expect(numbers.sort()).toEqual([1, 2, 3]);
  }, 120_000);
});

/** Each writer: a plan that writes, and how it is written. */
const writers: Record<string, (root: string) => () => void> = {
  edit: (root) => prepared(edit(root, "Tasks/Call.md", { effort: 3 }), (plan) => applyEdit(root, plan)),
  rename: (root) => prepared(rename(root, "Tasks/Call.md", "Tasks/Other.md"), (plan) => applyEdit(root, plan)),
  create: (root) => prepared(create(root, "task", { title: "New" }), (plan) => applyCreate(root, plan)),
  retype: (root) => prepared(planRetype(readingOf(root, schemaDirectory), "Tasks/Call.md", "person"), (plan) => applyRetype(root, plan)),
  update: (root) => prepared(planUpdate(root, system(), second(), { drop: ["person.email"] }), (plan) => applyUpdate(root, plan)),
  add: (root) => {
    const other = system({ config: "" });
    write(other, "typedmark.md", read(other, "typedmark.md").replace(/^name: .*$/mu, "name: other"));
    for (const type of ["person", "task"]) rmSync(join(other, `.typedmark/schemas/${type}.md`));
    write(other, ".typedmark/schemas/place.md", schema("place", '{folder_pattern: Places, note_name_pattern: "{title}"}', ["title: {type: text}"]));
    write(
      other,
      ".typedmark/history.md",
      read(other, ".typedmark/history.md").replace(/changes:[\s\S]*---/u, "changes:\n      - {op: add_note_type, note_type: place}\n---"),
    );
    return prepared(planAddition({ collectionRoot: root, systemRoot: other, schemaDirectory }), (plan) => applyUpdate(root, plan));
  },
  upgrade: (root) => prepared(planUpgrade(root, schemaDirectory), (plan) => applyUpgrade(root, plan)),
};
function prepared<T extends { unresolved: unknown[] }>(plan: T, write: (plan: T) => void) {
  expect(plan.unresolved).toEqual([]);
  return () => write(plan);
}
const BASE = {
  "People/Ann.md": person("Ann"),
  "People/Bob.md": person("Bob"),
  "Tasks/Call.md": task("Call", "Ask [[Ann]].\n"),
  "Files/one.png": "1",
  ".typedmark/templates/task.md": "---\nnote_type: task\n---\n",
};

describe.each(Object.keys(writers))("%s", (name) => {
  const changes: Record<string, (root: string) => void> = {
    "People/Bob.md": (root) => write(root, "People/Bob.md", person("Bob", "email: b\n")),
    "People/New.md": (root) => write(root, "People/New.md", person("New")),
    "People/Ann.md": (root) => rmSync(join(root, "People/Ann.md")),
    "Loose.md": (root) => write(root, "Loose.md", "No type\n"),
    "Files/two.png": (root) => write(root, "Files/two.png", "2"),
    "Files/one.png": (root) => rmSync(join(root, "Files/one.png")),
    ".typedmark/schemas/person.md": (root) => write(root, ".typedmark/schemas/person.md", `${read(root, ".typedmark/schemas/person.md")}\nMore.\n`),
    ".typedmark/templates/task.md": (root) => write(root, ".typedmark/templates/task.md", "---\nnote_type: task\n---\nNew\n"),
    ".typedmark/views/v.md": (root) => write(root, ".typedmark/views/v.md", "---\n---\n"),
    "typedmark.md": (root) => write(root, "typedmark.md", read(root, "typedmark.md").replace("description:", "timezone: Europe/Brussels\ndescription:")),
  };
  test("stops when anything that the plan read is different", async () => {
    const from = system();
    for (const [path, change] of Object.entries(changes)) {
      const root = await collection(from, BASE);
      const apply = writers[name]!(root);
      change(root);
      const before = snapshot(root);
      expect(apply).toThrow(`${path}`);
      expect(apply).toThrow("changed after the plan");
      expect(apply).toThrow("nothing was written");
      expect(snapshot(root)).toEqual(before);
    }
  }, 120_000);

  test("does not stop for what no plan reads", async () => {
    const root = await collection(system({ config: 'exclude_paths: ["Private/**", "*.log"]\n' }), {
      ...BASE,
      "Private/x.md": "x",
      "Sub/.git/HEAD": "1",
      "Nested/typedmark.md": "---\n---\n",
    });
    const apply = writers[name]!(root);
    write(root, "Private/x.md", "y");
    write(root, "Private/z.md", "z");
    write(root, "run.log", "1");
    write(root, ".git/objects/ab", "2");
    write(root, "Sub/.git/HEAD", "2");
    write(root, "Nested/Note.md", "2");
    write(root, "Files/one.png", "another picture");
    apply();
    expect(fs.existsSync(join(root, WORK))).toBe(false);
  }, 120_000);
});

test("a change while the plan is made stops the write, or already the plan", async () => {
  const root = await collection(system(), BASE);
  const real = fs.readFileSync;
  // The model reads each note, and then the planner does.
  for (const [reading, planned] of [
    [1, ["People/Bob.md changed while the plan was made; make the plan again"]],
    [2, []],
  ] as const) {
    write(root, "People/Bob.md", person("Bob"));
    let left: number = reading;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: []) => {
      const content = real(path, ...rest);
      if (String(path).endsWith("Bob.md") && --left === 0) write(root, "People/Bob.md", person("Bob", "email: b\n"));
      return content;
    }) as typeof fs.readFileSync);
    try {
      const plan = edit(root, "Tasks/Call.md", { effort: 3 });
      expect(left).toBeLessThanOrEqual(0);
      expect(plan.unresolved.map(({ message }) => message)).toEqual([...planned]);
      if (!planned.length) expect(() => applyEdit(root, plan)).toThrow("changed after the plan: People/Bob.md");
    } finally {
      spy.mockRestore();
    }
  }
});

type Moments = Record<number, () => void>;
/** A reading of the disk on which something happens before or after a note is read for the given time. */
function interfering(root: string, path: string, { before = {}, after = {} }: { before?: Moments; after?: Moments }): Reading {
  const reading = readingOf(root, schemaDirectory);
  let count = 0;
  const read: Reading["files"]["read"] = (name, patient) => {
    if (name !== path) return reading.files.read(name, patient);
    before[++count]?.();
    const content = reading.files.read(name, patient);
    after[count]?.();
    return content;
  };
  return { ...reading, files: { ...reading.files, read } };
}

test("a plan of retype stops when its second look is not what the model read", async () => {
  const root = await collection(system(), BASE);
  const change = () => write(root, "People/Bob.md", person("Bob", "email: b\n"));
  expect(planRetype(interfering(root, "People/Bob.md", { after: { 1: change } }), "Tasks/Call.md", "person").unresolved).toEqual([
    { rule: "ER-14", message: "The collection changed after the plan: People/Bob.md. Make the plan again; nothing was written" },
  ]);
});

test("a plan of retype stops when a later look has a text that another write took back", async () => {
  const root = await collection(system(), BASE);
  const old = read(root, "People/Bob.md");
  const change = () => {
    write(root, "People/Abe.md", person("Abe"));
    write(root, "People/Bob.md", person("Bob", "email: b\n"));
  };
  const back = () => {
    write(root, "People/Bob.md", old);
    rmSync(join(root, "People/Abe.md"));
  };
  // The planner reads the text itself after its model, and the last look is the one that judges the result.
  for (const [changed, restored] of [
    [1, 3],
    [3, 5],
  ] as const) {
    const plan = planRetype(interfering(root, "People/Bob.md", { after: { [changed]: change }, before: { [restored]: back } }), "Tasks/Call.md", "person");
    expect(plan.unresolved.map(({ message }) => message)).toEqual([
      "The collection changed after the plan: People/Abe.md, People/Bob.md. Make the plan again; nothing was written",
    ]);
    if (fs.existsSync(join(root, "People/Abe.md"))) back();
  }
});

test("the comparison runs with the lock, before anything changes", async () => {
  const root = await collection(system(), BASE);
  const before = snapshot(root);
  let locked = false;
  const change = {
    files: [{ path: "New.md", content: Buffer.from("new") }],
    removed: [],
    check: () => {
      locked = fs.existsSync(join(root, WORK, "writer")) && !fs.existsSync(join(root, WORK, "journal.json"));
      throw new Error("stop");
    },
  };
  expect(() => writeFiles(root, change)).toThrow("stop");
  expect(locked).toBe(true);
  expect(snapshot(root)).toEqual(before);
  expect(() => recoverFiles(root)).toThrow("no interrupted write");
});

test("a state names each file by its normalized path, and two files with one path by both contents", async () => {
  const root = await collection(system(), BASE);
  const state = collectionState(diskFiles(root));
  expect(state.get("Files/one.png")).toBe("a file");
  expect(state.get("People/Ann.md")).toMatch(/^[0-9a-f]{64}$/u);
  expect(state.has(".typedmark/templates/task.md")).toBe(true);
  write(root, "Cafe\u0301.md", "one");
  expect(differences(state, collectionState(diskFiles(root)))).toEqual(["Caf\u00e9.md"]);
});

describe("suggest-types --write", () => {
  const loose = { "Tasks/Loose.md": "---\ntitle: Loose\neffort: 1\ndue: 2026-12-24\n---\nText\n" };
  const suggested = async (type: string) => {
    const root = await collection(system(), { ...BASE, ...loose });
    const [suggestion] = suggestTypes(readingOf(root, schemaDirectory));
    expect(suggestion?.candidates[0]?.type).toBe("task");
    return { root, suggestions: [{ ...suggestion!, confidence: "high" as const, candidates: [{ ...suggestion!.candidates[0]!, type }] }] };
  };
  test("leaves a text that was saved while the type was checked", async () => {
    const { root, suggestions } = await suggested("task");
    const real = fs.readFileSync;
    let left = 2;
    // The state reads Ann first, and the check of the type second.
    const spy = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: []) => {
      if (String(path).endsWith("Ann.md") && --left === 0) write(root, "Tasks/Loose.md", "mine");
      return real(path, ...rest);
    }) as typeof fs.readFileSync);
    try {
      expect(() => applySuggestions(root, planSuggestions(readingOf(root, schemaDirectory), suggestions))).toThrow(
        "The collection changed after the plan: Tasks/Loose.md. Make the plan again; nothing was written",
      );
    } finally {
      spy.mockRestore();
    }
    expect(read(root, "Tasks/Loose.md")).toBe("mine");
  });
  test("never writes a type that the note does not fit, also beside another writer", async () => {
    const { root, suggestions } = await suggested("person");
    fs.mkdirSync(join(root, WORK));
    write(root, `${WORK}/writer`, "{}");
    expect(() => applySuggestions(root, planSuggestions(readingOf(root, schemaDirectory), suggestions))).toThrow("interrupted");
    rmSync(join(root, WORK), { recursive: true });
    write(root, ".typedmark/schemas/person.md", schema("person", '{folder_pattern: People, note_name_pattern: "{title}"}', ["title: {type: text}"]));
    expect(applySuggestions(root, planSuggestions(readingOf(root, schemaDirectory), suggestions)).applied).toEqual([]);
    expect(read(root, "Tasks/Loose.md")).toBe(loose["Tasks/Loose.md"]);
  });
});

describe("a plan is not refused when nothing changed", () => {
  const odd: Record<string, (root: string) => void> = {
    "a note below a .git that is not excluded": (root) => write(root, "Sub/.git/refs/heads/readme.md", "a branch\n"),
    "a nested collection whose configuration is a link": (root) => {
      write(root, "Nested/x.md", "x");
      fs.symlinkSync(join(root, "People"), join(root, "Nested/typedmark.md"), "junction");
    },
    "a folder with the name of a note": (root) => write(root, "Folder.md/one.png", "1"),
  };
  test.each(Object.keys(odd))("%s", async (name) => {
    for (const apply of [writers.edit!, writers.retype!, writers.update!]) {
      const root = await collection(system(), BASE);
      odd[name]!(root);
      apply(root)();
      expect(fs.existsSync(join(root, WORK))).toBe(false);
    }
  });

  test("a file in the metadata directory that is no artifact is not read", async () => {
    const root = await collection(system(), { ...BASE, ".typedmark/cache.db": "1", ".typedmark/schemas/locked.txt": "1" });
    const apply = writers.edit!(root);
    write(root, ".typedmark/cache.db", "2");
    const real = fs.readFileSync;
    const spy = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: []) => {
      if (/cache\.db|locked/u.test(String(path))) throw Object.assign(new Error("EPERM"), { code: "EPERM", syscall: "open" });
      return real(path, ...rest);
    }) as typeof fs.readFileSync);
    try {
      apply();
    } finally {
      spy.mockRestore();
    }
  });
});

test("a note below a .git that appears after the plan stops the write, because the model reads it", async () => {
  const root = await collection(system(), { ...BASE, "Sub/.git/HEAD": "1" });
  const apply = writers.edit!(root);
  write(root, "Sub/.git/Bob.md", person("Bob"));
  expect(apply).toThrow("changed after the plan: Sub/.git/Bob.md");
});

test("a file that goes away during the comparison is a change, with the same advice", async () => {
  const root = await collection(system(), { ...BASE, "Files/two.png": "2" });
  const apply = writers.edit!(root);
  const real = fs.readdirSync;
  const spy = spyOn(fs, "readdirSync").mockImplementation(((path: string, ...rest: []) => {
    const entries = real(path, ...rest);
    if (/Files[/\\]?$/u.test(String(path))) rmSync(join(root, "Files/two.png"), { force: true });
    return entries;
  }) as typeof fs.readdirSync);
  try {
    expect(apply).toThrow("changed after the plan: Files/two.png. Make the plan again");
  } finally {
    spy.mockRestore();
  }
});

describe("the work folder of a writer that starts or ends", () => {
  test("is no interrupted write", async () => {
    const root = await collection(system(), BASE);
    const work = join(root, WORK);
    const other = (code: string) => {
      const child = Bun.spawn([process.execPath, "-e", code, work], { stdout: "pipe" });
      return child;
    };
    fs.mkdirSync(work);
    const ending = other('setTimeout(() => require("node:fs").rmdirSync(process.argv[1]), 150)');
    for (let tries = 0; tries < 20 && fs.existsSync(work); tries++) if (interruption(root) === undefined) break;
    await ending.exited;
    expect(interruption(root)).toBeUndefined();
    // Without a name and without a change, it is one, also from version 0.6.1.
    fs.mkdirSync(work);
    expect(interruption(root)).toContain("--recover");
  });
});
