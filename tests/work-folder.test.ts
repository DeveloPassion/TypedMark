import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isWork, WORK } from "../src/paths";
import { recoverFiles, writeFiles } from "../src/journal";
import { interruption, lock, release } from "../src/work-folder";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function folder(): string {
  const root = fs.mkdtempSync(join(tmpdir(), "typedmark-lock-"));
  roots.push(root);
  return root;
}
const works = (root: string) => fs.readdirSync(root).filter(isWork).sort();
const owner = (root: string, value: unknown, name = WORK) => {
  fs.mkdirSync(join(root, name), { recursive: true });
  fs.writeFileSync(join(root, name, "writer"), JSON.stringify(value));
};
const dead = () => ({ pid: Bun.spawnSync([process.execPath, "-e", ""]).pid, host: hostname() });
const held = () => Object.assign(new Error("EPERM: held"), { code: "EPERM", syscall: "rename" });

test("the lock always has its owner, and goes away in one step", () => {
  const root = folder();
  lock(root);
  expect(JSON.parse(fs.readFileSync(join(root, WORK, "writer"), "utf8"))).toEqual({ pid: process.pid, host: hostname(), platform: process.platform });
  expect(() => lock(root)).toThrow("interrupted");
  expect(works(root)).toEqual([WORK]);
  release(root);
  expect(works(root)).toEqual([]);
  expect(interruption(root)).toBeUndefined();
});

test("folders that a stopped process left beside the lock go with the next write", () => {
  const root = folder();
  owner(root, dead(), `${WORK}-1-a`);
  owner(root, { pid: process.ppid, host: hostname() }, `${WORK}-2-b`);
  // Without a name, or with half of one, a process can be writing it at this moment. Only an old one goes.
  for (const name of ["3-c", "4-d", "5-e"]) fs.mkdirSync(join(root, `${WORK}-${name}`));
  fs.writeFileSync(join(root, `${WORK}-4-d`, "writer"), "");
  fs.utimesSync(join(root, `${WORK}-5-e`), new Date(0), new Date(0));
  lock(root);
  expect(works(root)).toEqual([WORK, `${WORK}-2-b`, `${WORK}-3-c`, `${WORK}-4-d`]);
  release(root);
});

test("a folder that another program holds does not look like a running write", () => {
  const root = folder();
  lock(root);
  const spies = [
    spyOn(fs, "renameSync").mockImplementation(() => {
      throw held();
    }),
    spyOn(fs, "unlinkSync").mockImplementation(() => {
      throw held();
    }),
  ];
  try {
    release(root);
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  expect(works(root)).toEqual([WORK]);
  expect(interruption(root)).toContain("--recover");
  expect(recoverFiles(root)).toEqual({ kept: [], missing: [], lost: [] });
  expect(works(root)).toEqual([]);
});

test("a writer of another system on this machine is not taken for a stopped one", () => {
  const root = folder();
  owner(root, { ...dead(), platform: process.platform === "win32" ? "linux" : "win32" });
  expect(interruption(root)).toContain("cannot see whether it still runs");
  expect(() => lock(root)).toThrow("cannot see whether it still runs");
  expect(() => recoverFiles(root)).toThrow("cannot see whether it still runs");
  // The person who knows that it stopped removes the name.
  fs.rmSync(join(root, WORK, "writer"));
  expect(recoverFiles(root)).toEqual({ kept: [], missing: [], lost: [] });
});

test("the end of a write deletes nothing in a folder that it could not take away", () => {
  const root = folder();
  lock(root);
  fs.writeFileSync(join(root, WORK, "0.old"), "old");
  const spy = spyOn(fs, "renameSync").mockImplementation(() => {
    throw held();
  });
  try {
    release(root);
  } finally {
    spy.mockRestore();
  }
  expect(fs.readdirSync(join(root, WORK)).sort()).toEqual(["0.old", "writer"]);
  expect(interruption(root)).toContain("--recover");
});

describe("a recovery", () => {
  test("that stopped with the name of a living writer in its hand leaves that writer in place", () => {
    const root = folder();
    owner(root, { pid: process.ppid, host: hostname() });
    fs.renameSync(join(root, WORK, "writer"), join(root, WORK, "writer-1-a"));
    expect(interruption(root)).toContain("is running in process");
    expect(() => recoverFiles(root)).toThrow("is running in process");
    // The name of a stopped one is no reason to wait.
    fs.writeFileSync(join(root, WORK, "writer-1-a"), JSON.stringify(dead()));
    expect(recoverFiles(root)).toEqual({ kept: [], missing: [], lost: [] });
  });

  test("does not take the folder of a writer that came after its look", () => {
    const root = folder();
    owner(root, dead());
    const real = fs.renameSync;
    const next = JSON.stringify({ pid: process.ppid, host: hostname() });
    const spy = spyOn(fs, "renameSync").mockImplementation(((from: string, to: string) => {
      if (String(from).endsWith("writer")) fs.writeFileSync(from, next);
      real(from, to);
    }) as typeof fs.renameSync);
    try {
      expect(() => recoverFiles(root)).toThrow("came first");
    } finally {
      spy.mockRestore();
    }
    expect(fs.readFileSync(join(root, WORK, "writer"), "utf8")).toBe(next);
    expect(fs.readdirSync(join(root, WORK))).toEqual(["writer"]);
  });

  test("beside writers in other processes never touches a write that runs", async () => {
    const root = folder();
    for (const name of ["a", "b"]) fs.writeFileSync(join(root, name), "0");
    const source = JSON.stringify(resolve(import.meta.dir, "../src/journal.ts"));
    const loop = (body: string) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `const { writeFiles, recoverFiles, digest } = await import(${source}); const fs = require("node:fs"); const root = process.argv[1];
           const seen = {}; const end = Date.now() + 4000; const count = (key) => { seen[key] = (seen[key] ?? 0) + 1; };
           while (Date.now() < end) { try { ${body} } catch (error) { count(String(error.message).replace(/[0-9]+/g, "N").slice(0, 60)); } }
           console.log(JSON.stringify(seen));`,
          root,
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
    // Both files always have the same number. A writer that sees two numbers with the lock held saw a half of another write.
    const writing = `let half = false; const [a, b] = ["a", "b"].map((name) => fs.readFileSync(root + "/" + name));
      writeFiles(root, { removed: [], check: () => { half = !fs.readFileSync(root + "/a").equals(fs.readFileSync(root + "/b")); },
        files: [["a", a], ["b", b]].map(([path, old]) => ({ path, before: digest(old), content: Buffer.from(String(Number(a) + 1)) })) });
      count(half ? "HALF" : "ok");`;
    const runs = [writing, writing, `recoverFiles(root); count("RECOVERED");`].map(loop);
    const results = await Promise.all(runs.map(async (run) => ({ out: await new Response(run.stdout).text(), error: await new Response(run.stderr).text() })));
    expect(results.map(({ error }) => error)).toEqual(["", "", ""]);
    const seen = results.map(({ out }) => JSON.parse(out) as Record<string, number>);
    expect((seen[0]!.ok ?? 0) + (seen[1]!.ok ?? 0)).toBeGreaterThan(5);
    for (const counts of seen) {
      expect(counts.HALF).toBeUndefined();
      expect(counts.RECOVERED).toBeUndefined();
      expect(Object.keys(counts).filter((key) => /interrupted; put|not restored|^$/u.test(key))).toEqual([]);
    }
    expect(fs.readFileSync(join(root, "a"), "utf8")).toBe(fs.readFileSync(join(root, "b"), "utf8"));
    expect(works(root)).toEqual([]);
  }, 60_000);
});

test("a write that starts beside a dead one names the recovery", () => {
  const root = folder();
  owner(root, dead());
  expect(() => writeFiles(root, { files: [{ path: "x.md", content: Buffer.from("x") }], removed: [] })).toThrow("--recover");
  expect(fs.existsSync(join(root, "x.md"))).toBe(false);
  expect(works(root)).toEqual([WORK]);
});

describe("another writer that finishes and ends while this one looks at it", () => {
  const other = (pid: number) => JSON.stringify({ pid, host: hostname(), platform: process.platform });
  /** The folder of a process, and what happens between the read of its name and the question whether it runs. */
  function looking(then: (work: string) => void): string | undefined {
    const root = folder();
    const work = join(root, WORK);
    fs.mkdirSync(work);
    fs.writeFileSync(join(work, "writer"), other(1_000_001));
    const spy = spyOn(process, "kill").mockImplementation(((pid: number) => {
      if (pid === 1_000_002) return true;
      then(work);
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    }) as typeof process.kill);
    try {
      return interruption(root);
    } finally {
      spy.mockRestore();
    }
  }
  test("leaves no interrupted write", () => {
    expect(looking((work) => fs.rmSync(work, { recursive: true }))).toBeUndefined();
  });
  test("leaves the folder to the next writer, and that one is named", () => {
    expect(looking((work) => fs.writeFileSync(join(work, "writer"), other(1_000_002)))).toStartWith("Another write is running in process 1000002");
  });
  test("is an interrupted one when its folder stays", () => {
    expect(looking(() => {})).toStartWith("An earlier write was interrupted");
  });
});
