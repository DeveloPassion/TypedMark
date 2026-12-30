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
import { WORK, WRITER } from "../src/paths";
import { type Device, VaultWriter } from "../src/vault-write";
import { interruption } from "../src/work-folder";
import { bytes, CLEAN, copying, DEVICE, plain, type Stop, sorted, stopping, text, type Wish, wished, withoutWaits } from "./vault-fixture";

withoutWaits();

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
const stops = new Map<string, Record<string, string>>();
const begun = (root: string) => state(root)["New/new.md"] !== undefined;
/** An app that stopped as soon as the folder is so. The same stop is looked for once. */
async function interrupted(reached: (root: string) => boolean, device = DESK): Promise<string> {
  const key = `${String(reached)} ${JSON.stringify(device)}`;
  if (!stops.has(key)) stops.set(key, state(await stoppedWhen(reached, device)));
  return folder(stops.get(key)!);
}
async function stoppedWhen(reached: (root: string) => boolean, device: Device): Promise<string> {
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
        expect(recovery).toMatchObject(state(root)["a.md"] === OLD["a.md"] ? { missing: [], lost: [] } : { complete: true });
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
}, 60_000);

test("the command stops before an edit, and goes on when it is out of the way", async () => {
  const root = await interrupted(begun);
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
  const started = (root: string) => fs.existsSync(join(root, WORK)) && fs.readdirSync(join(root, WORK)).some((name) => plain(name) === "2.start");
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
  const busy = await interrupted(begun, running);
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
  // All was written, so nothing goes back.
  const whole = await interrupted((root) => fs.existsSync(join(root, WORK, "complete")));
  const now = state(whole);
  expect(run(whole)).toEqual({ exitCode: 0, answer: { recovered: false, complete: true } });
  expect(now).toMatchObject(state(whole));
  expect(state(whole)["a.md"]).toBe(WISH.edit!["a.md"]!);
  const phone = await interrupted((root) => fs.existsSync(join(root, WORK, "journal.json")), DEVICE);
  expect(run(phone)).toEqual({ exitCode: 1, answer: { message: expect.stringContaining("Another device writes: Pixel") } });
});

test("a folder of an app without its journal, or with one that is no journal, stays as it is", async () => {
  const root = await interrupted(begun);
  const journal = join(root, WORK, "journal.json");
  const text = fs.readFileSync(journal, "utf8");
  const [before, held] = [state(root), fs.readFileSync(join(root, WORK, WRITER), "utf8")];
  const refused = async (message: string) => {
    const files = state(root);
    await expect(recoverFolder(root)).rejects.toThrow(message);
    expect(state(root)).toEqual(files);
    // The app has the lock still, so it can recover too.
    expect(fs.readFileSync(join(root, WORK, WRITER), "utf8")).toBe(held);
  };
  fs.rmSync(journal);
  await refused("has no journal, so nothing was restored");
  for (const wrong of ["", "null", "[]", '{"form":2}', '{"form":2,"token":"000000000000","steps":[null]}', text.slice(0, -9)]) {
    fs.writeFileSync(journal, wrong);
    await refused("nothing was restored");
  }
  fs.writeFileSync(journal, text);
  expect(state(root)).toEqual(before);
  await recoverFolder(root);
  expect(state(root)).toEqual(sorted(OLD));
});

const noPlace = "is no place in this collection on this system, so nothing was restored";
/** A path that a sync tool brings, and what it would change. `P` is a link by then. */
const OUTSIDE = [
  "../outside.md",
  "/outside.md",
  "a//b.md",
  "./a.md",
  `${WORK}/writer`,
  "P/one.png",
  ...(process.platform === "win32" ? ["a.md:x", "a.md.", "NUL", "P\\one.png"] : []),
];
test.each(OUTSIDE)("no recovery follows a journal to %s", async (path) => {
  const elsewhere = folder({ "one.png": "not yours" });
  const linked = (root: string) => {
    if (!path.startsWith("P")) return;
    fs.renameSync(join(root, "P"), join(root, "Q"));
    fs.symlinkSync(elsewhere, join(root, "P"), "junction");
  };
  const root = await interrupted(begun);
  const file = join(root, WORK, "journal.json");
  const journal = JSON.parse(fs.readFileSync(file, "utf8")) as { steps: unknown[] };
  journal.steps[0] = { kind: "create", path, after: digest(bytes("not yours")) };
  fs.writeFileSync(file, JSON.stringify(journal));
  linked(root);
  const before = state(root);
  await expect(recoverFolder(root)).rejects.toThrow(noPlace);
  expect(state(root)).toEqual(before);

  // The journal of a command, with the same path.
  const entry = { path, old: 0, before: digest(bytes("old")), after: digest(bytes("not yours")) };
  for (const more of [
    { entries: [entry], folders: [] },
    { entries: [], folders: [path] },
    { entries: [], folders: [], moved: [{ from: "a.md", to: path }] },
  ]) {
    const other = folder({
      ...OLD,
      [`${WORK}/journal.json`]: JSON.stringify(more),
      [`${WORK}/0.old`]: "old",
      [`${WORK}/${WRITER}`]: JSON.stringify(DESK.process),
    });
    linked(other);
    const { [`${WORK}/${WRITER}`]: _, ...then } = state(other);
    await expect(recoverFolder(other)).rejects.toThrow(noPlace);
    expect(state(other)).toMatchObject(then);
  }
  expect(state(elsewhere)).toEqual({ "one.png": "not yours" });
});

test("what another program saves while a recovery waits for a file is not overwritten", async () => {
  const busy = () => Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  const root = folder({ "a.md": "old", "b.md": "b" });
  const files = vaultOnDisk(root);
  const texts = spyOn(fs, "openSync").mockImplementationOnce((path) => {
    fs.writeFileSync(path, "saved");
    throw busy();
  });
  try {
    expect(await files.replace("a.md", bytes("old"), bytes("new"))).toBe(false);
  } finally {
    texts.mockRestore();
  }
  const moves = spyOn(fs, "renameSync").mockImplementationOnce((_, to) => {
    fs.writeFileSync(to, "made");
    throw busy();
  });
  try {
    expect(await files.move("b.md", "c.md")).toBe(false);
  } finally {
    moves.mockRestore();
  }
  expect(state(root)).toEqual({ "a.md": "saved", "b.md": "b", "c.md": "made" });
});

test("the lock names the file that says who writes", async () => {
  const root = await interrupted(begun, DEVICE);
  // A recovery stopped while it took the lock.
  fs.renameSync(join(root, WORK, WRITER), join(root, WORK, `${WRITER}-12ab`));
  expect(interruption(root)).toContain(`remove ${WORK}/${WRITER}-12ab and recover here`);
  fs.rmSync(join(root, WORK, `${WRITER}-12ab`));
  await recoverFolder(root);
  expect(state(root)).toEqual(sorted(OLD));
});

test("names that only a simple comparison takes for one are two files on this disk", async () => {
  const old = { ...OLD, "Stra\u00dfe.md": "street", "n.md": "n" };
  const { change, after } = wished(old, { move: [["n.md", "STRA\u1e9eE.md"]], edit: { "Stra\u00dfe.md": "a road" } });
  const run = async (stop?: Stop) => {
    const root = folder(old);
    const { files, written } = stopping(vaultOnDisk(root), stop);
    await new VaultWriter(files, DESK).write(change, collectionState(diskFiles(root)));
    return { root, written };
  };
  const { root, written } = await run();
  expect(state(root)).toEqual(after);
  const { root: half } = await run({ at: written.lastIndexOf("a road".length) + 1 });
  expect(state(half)).toMatchObject({ "Stra\u00dfe.md": "a road", "STRA\u1e9eE.md": "n" });
  await recoverFolder(half);
  expect(state(half)).toEqual(sorted(old));
});

test("a file whose name Windows gives to a device goes back to it", async () => {
  // Windows 11 keeps such a file. No plan makes one, but a plan can give it another name.
  const old = { ...OLD, "aux.md": "aux", "con.md": "con", "nul.md": "nul", "x.md": "x" };
  const probe = folder(old);
  if (!fs.readdirSync(probe).includes("aux.md")) return;
  const { change } = wished(old, { edit: { "nul.md": "new" }, move: [["aux.md", "y.md"]], remove: ["con.md"], create: { "z.md": "z" } });
  for (let at = 0; ; at++) {
    const root = folder(old);
    const { files, written } = stopping(vaultOnDisk(root), { at });
    const { kind } = await new VaultWriter(files, DESK).write(change, collectionState(diskFiles(root)));
    if (kind === "written") break;
    expect(written.length).toBeGreaterThan(at);
    if (fs.existsSync(join(root, "z.md")) || !fs.existsSync(join(root, WORK, "journal.json"))) continue;
    await recoverFolder(root);
    expect({ at, files: state(root) }).toEqual({ at, files: sorted(old) });
  }
  // The journal of a command, which took one away and gave the other a new name.
  const root = folder({
    ...OLD,
    "y.md": "con",
    [`${WORK}/journal.json`]: JSON.stringify({
      entries: [{ path: "aux.md", before: digest(bytes("aux")) }],
      folders: [],
      moved: [{ from: "con.md", to: "y.md" }],
    }),
    [`${WORK}/0.gone`]: "aux",
    [`${WORK}/placing`]: "",
    [`${WORK}/${WRITER}`]: JSON.stringify(DESK.process),
  });
  await recoverFolder(root);
  expect(state(root)).toEqual(sorted({ ...OLD, "aux.md": "aux", "con.md": "con" }));
});

test("a command that is ended while it writes over a text leaves the start of one text", async () => {
  const root = folder({ "a.md": "" });
  const path = join(root, "a.md");
  const code = `const { vaultOnDisk } = await import(process.argv[1]);
    const [files, old, next] = [vaultOnDisk(process.argv[2]), Buffer.alloc(3e6, "O"), Buffer.alloc(2e6, "N")];
    console.log("go");
    for (;;) { await files.replace("a.md", old, next); await files.replace("a.md", next, old); }`;
  for (let times = 0; times < 25; times++) {
    fs.writeFileSync(path, "O".repeat(3e6));
    const child = Bun.spawn([process.execPath, "-e", code, resolve(import.meta.dir, "../src/folder-recovery.ts"), root], { stdout: "pipe" });
    await child.stdout.getReader().read();
    await Bun.sleep(times);
    child.kill("SIGKILL");
    await child.exited;
    const now = fs.readFileSync(path, "utf8");
    expect({ times, isOne: now === (now[0] ?? "").repeat(now.length) }).toEqual({ times, isOne: true });
  }
}, 60_000);
