import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { recoverFiles, writeFiles } from "../src/journal";
import { interruption, isWork, lock, release, WORK } from "../src/work-folder";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function folder(): string {
  const root = fs.mkdtempSync(join(tmpdir(), "typedmark-lock-"));
  roots.push(root);
  return root;
}
const works = (root: string) => fs.readdirSync(root).filter(isWork);
const owner = (root: string, value: unknown, name = WORK) => {
  fs.mkdirSync(join(root, name), { recursive: true });
  fs.writeFileSync(join(root, name, "writer"), JSON.stringify(value));
};
const dead = () => ({ pid: Bun.spawnSync([process.execPath, "-e", ""]).pid, host: hostname() });
const held = () => Object.assign(new Error("EPERM: held"), { code: "EPERM", syscall: "rename" });

test("the lock always has its owner, and goes away in one step", () => {
  const root = folder();
  lock(root);
  expect(JSON.parse(fs.readFileSync(join(root, WORK, "writer"), "utf8"))).toEqual({ pid: process.pid, host: hostname() });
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
  fs.mkdirSync(join(root, `${WORK}-3-c`));
  lock(root);
  // One of a living process stays, and so does one without a name.
  expect(works(root)).toEqual([WORK, `${WORK}-2-b`, `${WORK}-3-c`]);
  release(root);
});

test("a folder that another program holds does not look like a running write", () => {
  const root = folder();
  lock(root);
  const spies = [
    spyOn(fs, "renameSync").mockImplementation(() => {
      throw held();
    }),
    spyOn(fs, "rmSync").mockImplementation(() => {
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

describe("a recovery", () => {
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
