import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { filesBelow } from "../scripts/check-engine";
import { collectionState } from "../src/collection-state";
import { digest } from "../src/digest";
import { diskFiles } from "../src/disk-files";
import { recoverFolder, vaultOnDisk } from "../src/folder-recovery";
import { writeFiles } from "../src/journal";
import { WORK } from "../src/paths";
import { type Device, VaultWriter } from "../src/vault-write";
import { interruption } from "../src/work-folder";
import { bytes, CLEAN, copying, DEVICE, type Stop, sorted, stopping, text, type Wish, wished } from "./vault-fixture";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function folder(files: Record<string, string>): string {
  const root = fs.mkdtempSync(join(tmpdir(), "typedmark-vault-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) put(root, path, content);
  return root;
}
function put(root: string, path: string, content: string) {
  fs.mkdirSync(dirname(join(root, path)), { recursive: true });
  fs.writeFileSync(join(root, path), content);
}
/** Each file, without what a writer left beside the lock: the next write takes that away. */
const state = (root: string) =>
  sorted(Object.fromEntries(filesBelow(root).flatMap(([path, content]) => (path.startsWith(`${WORK}-`) ? [] : [[path, text(content)]]))));

const OLD = { "typedmark.md": "---\nname: x\n---\n", "a.md": "\u00e9t\u00e9", "b.md": "b", "c.md": "c", "d.md": "d", "P/one.png": "1", "P/two.png": "2" };
/** A text, a new note, a circle of two pictures, a note in another case, one in a new folder, and one that goes. */
const WISH: Wish = {
  edit: { "a.md": "\u00e0 demain" },
  create: { "New/new.md": "n\u00e9" },
  move: [
    ["b.md", "B.md", "b2"],
    ["c.md", "N/Deep/c.md"],
  ],
  carry: [
    ["P/one.png", "P/two.png"],
    ["P/two.png", "P/one.png"],
  ],
  remove: ["d.md"],
};
const gone = Bun.spawnSync([process.execPath, "-e", ""]).pid;
/** An app on this machine that does not run any more. */
const DESK: Device = { id: "desk-1", name: "Desk", process: { pid: gone, host: hostname(), platform: process.platform } };
async function write(root: string, stop?: Stop, device = DESK) {
  const { change, after } = wished(OLD, WISH);
  const { files, written } = stopping(vaultOnDisk(root), stop);
  const result = await new VaultWriter(files, device).write(change, collectionState(diskFiles(root)));
  return { result, after, written };
}
/** An app on this machine that stopped before the journal is complete, in the middle of the change, or later. */
async function interrupted(reached: (root: string) => boolean, device = DESK): Promise<string> {
  for (let at = 0; ; at++) {
    const root = folder(OLD);
    const { written } = await write(root, { at }, device);
    if (reached(root)) return root;
    expect(written.length).toBeGreaterThan(at);
  }
}

test("the command recovers what an app left at each stop", async () => {
  const whole = folder(OLD);
  const { result, after, written } = await write(whole);
  expect(result).toEqual({ kind: "written" });
  expect(state(whole)).toEqual(after);
  const seen = { old: 0, new: 0, half: 0 };
  for (let at = 0; at < written.length; at++)
    for (const cut of written[at]! > 1 ? [undefined, 1] : [undefined]) {
      const root = folder(OLD);
      await write(root, { at, cut });
      if (fs.existsSync(join(root, WORK))) {
        expect(interruption(root)).toContain("--recover");
        const { half, ...recovery } = await recoverFolder(root);
        seen.half += half?.length ?? 0;
        expect(recovery).toMatchObject({ missing: [], lost: [] });
      }
      const now = state(root);
      const isNew = now["a.md"] !== OLD["a.md"];
      expect({ at, cut, now }).toEqual({ at, cut, now: isNew ? after : sorted(OLD) });
      seen[isNew ? "new" : "old"]++;
      expect(interruption(root)).toBeUndefined();
    }
  expect(seen.old).toBeGreaterThan(50);
  expect(seen.new).toBeGreaterThan(5);
  expect(seen.half).toBe(2);
});

test("the command stops before an edit, and goes on when it is out of the way", async () => {
  const root = await interrupted((root) => state(root)["New/new.md"] !== undefined);
  put(root, "a.md", "mine");
  put(root, "b.md.txt", "mine too");
  await expect(recoverFolder(root)).rejects.toThrow("These files changed after the interrupted write: a.md. Move each one out");
  expect(state(root)["a.md"]).toBe("mine");
  fs.renameSync(join(root, "a.md"), join(root, "mine.txt"));
  expect(await recoverFolder(root)).toEqual({ half: [], missing: [], lost: [] });
  expect(state(root)).toEqual(sorted({ ...OLD, "mine.txt": "mine", "b.md.txt": "mine too" }));
});

test("the command finds a name that the disk keeps in another form", async () => {
  const root = await interrupted((root) => state(root)["N/Deep/c.md"] !== undefined);
  const journal = join(root, WORK, "journal.json");
  // The app gave NFC and a normal space.
  fs.writeFileSync(journal, fs.readFileSync(journal, "utf8").replace("N/Deep/c.md", "N/Deep/caf\u00e9 au lait.md"));
  fs.renameSync(join(root, "N/Deep/c.md"), join(root, "N/Deep/cafe\u0301\u00a0au lait.md"));
  expect(await recoverFolder(root)).toEqual({ half: [], missing: [], lost: [] });
  expect(state(root)).toEqual(sorted(OLD));
});

test("a command does not take the lock of another device, or of an app that runs", async () => {
  const started = (root: string) => fs.existsSync(join(root, WORK, "2.start"));
  const phone = await interrupted(started, DEVICE);
  const before = state(phone);
  expect(interruption(phone)).toStartWith("Another device writes: Pixel; wait for it. If it stopped, recover there.");
  expect(interruption(phone)).not.toContain("--recover");
  await expect(recoverFolder(phone)).rejects.toThrow("Another device writes: Pixel");
  expect(() => writeFiles(phone, { files: [], removed: [] })).toThrow("Another device writes: Pixel");
  expect(state(phone)).toEqual(before);
  // The person knows that this device does not come back.
  fs.rmSync(join(phone, WORK, "writer"));
  await recoverFolder(phone);
  expect(state(phone)).toEqual(sorted(OLD));

  // Another desktop, whose folder came with a sync tool.
  const other = await interrupted(started, { ...DESK, process: { ...DESK.process!, host: "elsewhere" } });
  expect(interruption(other)).toContain("Another device writes: Desk");

  const running = { ...DESK, process: { ...DESK.process!, pid: process.ppid } };
  const busy = await interrupted((root) => state(root)["New/new.md"] !== undefined, running);
  expect(interruption(busy)).toContain(`Another write is running in process ${process.ppid}`);
  await expect(recoverFolder(busy)).rejects.toThrow("Another write is running");
  // The app gives up and still runs.
  put(busy, "a.md", "mine");
  expect(await new VaultWriter(vaultOnDisk(busy), running).recover(CLEAN, copying({}))).toMatchObject({
    kind: "look",
    recovery: { edited: [{ path: "a.md" }] },
  });
  expect(interruption(busy)).toContain("--recover");
  fs.renameSync(join(busy, "a.md"), join(busy, "mine.txt"));
  await recoverFolder(busy);
  expect(state(busy)).toEqual(sorted({ ...OLD, "mine.txt": "mine" }));
});

test("an app leaves the write of a command alone, and names the command", async () => {
  const root = folder(OLD);
  const real = fs.renameSync;
  const stopped = () => {
    throw new Error("stopped");
  };
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => (String(to).endsWith("a.md") ? stopped() : real(from, to)));
  const others = [spyOn(fs, "chmodSync").mockImplementation(stopped)];
  try {
    expect(() => writeFiles(root, { files: [{ path: "a.md", content: bytes("2"), before: digest(bytes(OLD["a.md"])) }], removed: [] })).toThrow("stopped");
  } finally {
    for (const one of [spy, ...others]) one.mockRestore();
  }
  const writer = new VaultWriter(vaultOnDisk(root), DESK);
  const message = expect.stringContaining("update <collection> --recover");
  expect(await writer.look()).toEqual({ reason: { rule_id: "ER-14", message } });
  expect(await writer.recover(CLEAN, copying({}))).toMatchObject({ kind: "refused", reason: { message } });
  expect((await write(root)).result).toMatchObject({ kind: "refused", reason: { message } });
  await recoverFolder(root);
  expect(state(root)).toEqual(sorted(OLD));
  expect((await write(root)).result).toEqual({ kind: "written" });
});

test("update --recover prints what it did", async () => {
  const cli = resolve(import.meta.dir, "../src/cli.ts");
  const run = (root: string) => {
    const { stdout, stderr, exitCode } = Bun.spawnSync([process.execPath, cli, "update", root, "--recover"]);
    return { exitCode, answer: JSON.parse((exitCode ? stderr : stdout).toString()) as unknown };
  };
  const root = folder(OLD);
  const { written } = await write(folder(OLD));
  // The last text that the write puts into a note.
  const at = written.findLastIndex((length) => length === bytes(WISH.create!["New/new.md"]!).length);
  await write(root, { at, cut: 2 });
  expect(run(root)).toEqual({ exitCode: 0, answer: { recovered: true, half: ["New/new.md"] } });
  expect(state(root)).toEqual(sorted(OLD));
  const phone = await interrupted((root) => fs.existsSync(join(root, WORK, "journal.json")), DEVICE);
  expect(run(phone)).toEqual({ exitCode: 1, answer: { message: expect.stringContaining("Another device writes: Pixel") } });
});
