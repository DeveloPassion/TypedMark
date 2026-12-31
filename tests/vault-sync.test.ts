import { expect, test } from "bun:test";
import { WORK } from "../src/paths";
import { type RecoveryResult, VaultWriter } from "../src/vault-write";
import {
  again,
  CLEAN,
  copying,
  DEVICE,
  DISKS,
  noWork,
  PERSON,
  plain,
  recovered,
  sorted,
  Vault,
  type Wish,
  wished,
  written,
  withoutWaits,
} from "./vault-fixture";

withoutWaits();

// What a sync tool, a second writer, and a call that ends late do to the work folder.

const OLD: Record<string, string> = {
  "typedmark.md": "---\nname: x\n---\n",
  "a.md": "the text of a",
  "b.md": "the text of b",
  "d.md": "the text of d",
  "gone.md": "the only copy",
};
/** Step 0 takes `gone` away, 1 moves `b`, 2, 3, and 4 write `a`, `d`, and `B2`, and 5 makes `z`. */
const WISH: Wish = {
  edit: { "a.md": "the new text of a", "d.md": "the new text of d" },
  create: { "z.md": "a new note" },
  move: [["b.md", "B2.md", "the new text of b"]],
  remove: ["gone.md"],
};
const BEFORE = sorted(OLD);
const AFTER = written(new Vault(OLD), WISH).after;
/** The names in the work folder, without tokens. */
const inWork = (vault: Vault) => [...vault.items.keys()].filter((path) => path.startsWith(`${WORK}/`)).map((path) => plain(path).slice(WORK.length + 1));
const work = (vault: Vault, name: string) => [...vault.items.keys()].find((path) => plain(path) === `${WORK}/${name}`)!;
const all = (vault: Vault) => [...vault.items].map(([path, { content }]) => [path, content && Buffer.from(content).toString()]);

/** The app ends before a call for a path. */
async function stopped(name: string, path: string, files = OLD, wish = WISH, device = DEVICE): Promise<Vault> {
  const vault = new Vault(files);
  vault.before = (call, own, at) => void (own === name && plain(at).startsWith(path) && (vault.stop ??= { at: call }));
  await written(vault, wish, undefined, device).result;
  expect(vault.stop).toBeDefined();
  vault.before = undefined;
  return again(vault);
}
/** Neither a look nor a recovery starts, and nothing goes. */
async function refused(vault: Vault, message: string, agreed = false) {
  const texts = () => all(vault).filter(([path]) => !/\/(?:writer|done)/u.test(path!));
  const before = texts();
  const reason = { rule_id: "ER-14", message: expect.stringContaining(message) };
  expect(await new VaultWriter(vault, DEVICE).look()).toMatchObject({ reason });
  expect(await new VaultWriter(vault, DEVICE).recover(CLEAN, copying({}), agreed)).toMatchObject({ kind: "refused", reason });
  expect(await written(vault, { edit: { "a.md": "2" } }).result).toMatchObject({ kind: "refused" });
  expect(texts()).toEqual(before);
}

test("a work folder without its journal is kept, with a reason", async () => {
  // A sync tool took the journal away, or did not bring it yet.
  const vault = await stopped("replace", "d.md");
  vault.drop(`${WORK}/journal.json`);
  await refused(vault, "has no journal, so nothing was restored. When a sync tool brings this folder, wait for the rest of it");
  // The same for texts alone: nobody knows whether their steps began.
  for (const name of inWork(vault)) if (/^\d+\.(?!old|new)/u.test(name)) vault.drop(work(vault, name));
  await refused(vault, "has no journal");
  // Before the first step, the journal is there under its first name, so nothing began.
  const early = await stopped("move", `${WORK}/journal.tmp`);
  expect(inWork(early)).toContain("2.old");
  expect(await recovered(early)).toBeUndefined();
  expect(early.files()).toEqual(BEFORE);
  noWork(early);
  // Its marks came before the new name of the journal.
  const mixed = await stopped("replace", "d.md");
  mixed.carry(`${WORK}/journal.json`, `${WORK}/journal.tmp`);
  await refused(mixed, "has no journal");
});

/** The folder keeps its name, as when another program has a file in it open. */
function held(vault: Vault) {
  const move = vault.move.bind(vault);
  const hold = { isHeld: true };
  vault.move = async (from, to) => {
    if (from === WORK && hold.isHeld) throw new Error("EPERM: operation not permitted, rename");
    return move(from, to);
  };
  return hold;
}

test("a write that is complete is not taken back, and only a folder that stays is a question", async () => {
  // The app ends directly after the journal got the name `complete`.
  const complete = async () => {
    const vault = new Vault(OLD);
    vault.before = (call, name, path) => void (name === "move" && path === `${WORK}/journal.json` && (vault.stop = { at: call + 1 }));
    await written(vault, WISH).result;
    return again(vault);
  };
  const left = await complete();
  expect(await new VaultWriter(left, DEVICE).look()).toBeUndefined();
  expect(left.files()).toEqual(AFTER);
  noWork(left);
  const stuck = await complete();
  const hold = held(stuck);
  const writer = new VaultWriter(stuck, DEVICE);
  const reason = { rule_id: "ER-14", message: expect.stringContaining("An earlier write is complete") };
  expect(await writer.look()).toEqual({ reason, recovery: CLEAN, files: [] });
  expect(await written(stuck, { edit: { "a.md": "2" } }).result).toEqual({ kind: "refused", reason });
  // The new files stay, and the answer says so.
  expect(await writer.recover(CLEAN, copying({}))).toMatchObject({ kind: "refused", recovery: CLEAN, complete: true });
  hold.isHeld = false;
  expect(await writer.recover(CLEAN, copying({}))).toEqual({ kind: "written" });
  expect(stuck.files()).toEqual(AFTER);
  noWork(stuck);
});

test("a write that left nothing to put back ends without a question", async () => {
  // The stops: before the first step, before its call, when all is back, and when all is new.
  const paths = [`${WORK}/journal.tmp`, "gone.md"];
  for (const path of paths) {
    const vault = await stopped("move", path);
    expect(await written(vault, WISH).result).toEqual({ kind: "written" });
    expect(vault.files()).toEqual(AFTER);
    noWork(vault);
  }
  const back = await stopped("create", "z.md");
  const hold = held(back);
  expect(await new VaultWriter(back, DEVICE).recover(CLEAN, copying({}))).toMatchObject({ kind: "refused", recovery: CLEAN });
  expect(await new VaultWriter(back, DEVICE).look()).toMatchObject({ reason: { message: expect.stringContaining("All files are as they were") } });
  hold.isHeld = false;
  expect(await new VaultWriter(back, DEVICE).look()).toBeUndefined();
  expect(back.files()).toEqual(BEFORE);
  noWork(back);
  // A lock of nobody known, and one of another device, are still a question.
  for (const name of [undefined, { id: "pc-1", name: "Desk" }]) {
    const vault = await stopped("move", `${WORK}/journal.tmp`, OLD, WISH, name ?? DEVICE);
    if (!name) vault.drop(`${WORK}/writer`);
    expect(await written(vault, WISH).result).toMatchObject({ kind: "refused" });
    expect(inWork(vault)).toContain("journal.tmp");
  }
  // And so is a write that waits for an answer.
  const waiting = new Vault(OLD);
  waiting.before = (_, call, path) => void (call === "create" && path === "z.md" && waiting.put("a.md", PERSON));
  const writer = new VaultWriter(waiting, DEVICE);
  const { change } = wished(OLD, WISH);
  expect(await writer.write(change, waiting.state())).toMatchObject({ kind: "changed" });
  expect(await writer.look()).toBeDefined();
  expect(await writer.keep()).toEqual({ kind: "written" });
});

test("one mark that says back counts for each later step", async () => {
  // `a` gets the place that `b` left, so a step that goes back twice puts one note in the place of the other.
  const files = { "typedmark.md": OLD["typedmark.md"]!, "a.md": "a", "b.md": "b", "gone.md": "gone" };
  const wish: Wish = {
    move: [
      ["b.md", "c.md", "new b"],
      ["a.md", "b.md", "new a"],
    ],
    create: { "z.md": "z" },
    remove: ["gone.md"],
  };
  let runs = 0;
  for (const path of ["z.md", `${WORK}/3.start`]) {
    const start = await stopped("create", path, files, wish);
    for (let at = 0; ; at++) {
      const vault = again(start);
      vault.stop = { at };
      await new VaultWriter(vault, DEVICE).recover(CLEAN, copying({}));
      if (at >= vault.calls) break;
      for (const mark of inWork(vault).filter((name) => name.endsWith(".back"))) {
        const left = again(vault);
        left.drop(work(left, mark));
        const recovery = await recovered(left);
        expect({ at, mark, recovery: recovery ?? CLEAN }).toEqual({ at, mark, recovery: CLEAN });
        expect({ at, mark, files: left.files() }).toEqual({ at, mark, files: sorted(files) });
        runs++;
      }
    }
  }
  expect(runs).toBeGreaterThan(100);
});

test("a folder that is only partly there is kept until the rest comes", async () => {
  const start = await stopped("create", "z.md");
  for (const name of ["2.old", "2.new", "3.old", "4.new", "5.new", "0.gone"]) {
    const vault = again(start);
    const path = work(vault, name);
    const content = vault.items.get(path)!.content!;
    vault.drop(path);
    await refused(vault, `${path} is not there, so nothing was restored. When a sync tool brings this folder, wait for the rest of it`);
    vault.put(path, new TextDecoder().decode(content));
    expect(await recovered(vault)).toEqual(CLEAN);
    expect(vault.files()).toEqual(BEFORE);
  }
});

test("new files are taken back when all marks are lost", async () => {
  for (const [call, path] of [
    ["create", "z.md"],
    ["replace", "d.md"],
    ["replace", "B2.md"],
    ["move", `${WORK}/journal.json`],
  ] as const) {
    const vault = await stopped(call, path);
    for (const name of inWork(vault)) if (name.endsWith(".start")) vault.drop(work(vault, name));
    expect({ path, recovery: await recovered(vault) }).toEqual({ path, recovery: CLEAN });
    expect({ path, files: vault.files() }).toEqual({ path, files: BEFORE });
    noWork(vault);
  }
});

test("a lock that cannot be read for a moment does not stop the write", async () => {
  for (const times of [2, 5, 6]) {
    const vault = new Vault(OLD);
    const read = vault.read.bind(vault);
    let left = 0;
    vault.before = (_, name, path) => {
      if (name !== "replace" || path !== "a.md") return;
      left = times;
      vault.before = undefined;
    };
    vault.read = async (path) => {
      if (path === `${WORK}/writer` && left && left--) throw new Error("EBUSY: resource busy or locked");
      return read(path);
    };
    const result = await written(vault, WISH).result;
    if (times < 6) expect(result).toEqual({ kind: "written" });
    else expect(result).toMatchObject({ kind: "refused", reason: { message: expect.stringContaining("EBUSY") } });
    expect(vault.files()).toEqual(times < 6 ? AFTER : BEFORE);
  }
});

test("a recovery that stops names the copies that it made", async () => {
  const vault = await stopped("create", "z.md");
  vault.put("a.md", PERSON);
  const { recovery } = (await new VaultWriter(vault, DEVICE).look())!;
  vault.before = (_, name, path) => void (name === "move" && path === "B2.md" && vault.put("b.md", PERSON));
  const result = await new VaultWriter(vault, DEVICE).recover(recovery!, copying({}));
  expect(result).toMatchObject({ kind: "refused", copies: [{ path: "a.md" }] });
});

test("a removed note that comes after the way back is named, wherever the cleaning stops", async () => {
  const start = await stopped("create", "z.md");
  const whole = again(start);
  await new VaultWriter(whole, DEVICE).recover(CLEAN, copying({}));
  let brought = 0;
  for (let at = 0; at < whole.calls + 4; at++) {
    const vault = again(start);
    const gone = work(vault, "0.gone");
    // The rename of the write comes a second time, directly after the journal says that all is back.
    vault.before = (call, name, path) => {
      if (name === "move" && path === WORK && vault.find("gone.md")) vault.carry("gone.md", gone);
      if (call === at) vault.stop = { at };
    };
    await new VaultWriter(vault, DEVICE).recover(CLEAN, copying({}));
    const left = again(vault);
    const isAway = left.find("gone.md") === undefined;
    const found = await new VaultWriter(left, DEVICE).look();
    if (isAway) expect({ at, found: found !== undefined }).toEqual({ at, found: true });
    if (found?.reason.message.includes("after the other files were back")) brought++;
    await recovered(left);
    expect({ at, files: left.files() }).toEqual({ at, files: BEFORE });
  }
  expect(brought).toBeGreaterThan(1);
});

test("an error at the end of a write does not hide that all is written", async () => {
  // The rename did its work and gave an error, and the look at it fails too.
  const vault = new Vault(OLD);
  let failed = 0;
  vault.before = (call, name, path) => {
    if (name === "move" && path === `${WORK}/journal.json`) vault.failure = { at: call, done: true };
    if (failed === 0 && name === "stat" && path === `${WORK}/complete`) failed = 1;
    else if (failed === 1) failed = 2;
    if (failed === 1) vault.failure = { at: call };
  };
  expect(await written(vault, WISH).result).toEqual({ kind: "written" });
  expect(failed).toBe(2);
  expect(vault.files()).toEqual(AFTER);
  noWork(vault);
  // It comes late, before, during, or after the way back.
  const ends = new Set<string>();
  for (let late = 1; late < 60; late++) {
    const slow = new Vault(OLD);
    slow.before = (call, name, path) => void (name === "move" && path === `${WORK}/journal.json` && (slow.failure ??= { at: call, late }));
    const { kind } = await written(slow, WISH).result;
    ends.add(kind);
    slow.land();
    expect({ late, files: slow.files() }).toEqual({ late, files: kind === "written" ? AFTER : BEFORE });
    noWork(slow);
  }
  expect([...ends].sort()).toEqual(["refused", "written"]);
});

test("a journal with a path outside the collection is refused as a whole", async () => {
  const vault = await stopped("replace", "d.md");
  const journal = vault.get(`${WORK}/journal.json`)!;
  for (const path of [
    "../d.md",
    "/d.md",
    "N//d.md",
    "./d.md",
    "N/..",
    "",
    ".typedmark-update/writer",
    ".TypedMark-Update/writer",
    ".typedmark-update-phone-1/x",
  ]) {
    const left = vault.copy();
    left.put(`${WORK}/journal.json`, journal.replace('"path":"d.md"', `"path":${JSON.stringify(path)}`));
    await refused(left, `has the path ${path}, which is no place in this collection`);
    const from = vault.copy();
    from.put(`${WORK}/journal.json`, journal.replace('"from":"b.md"', `"from":${JSON.stringify(path)}`));
    await refused(from, `has the path ${path}, which is no place`);
  }
  // A removed note has one place in the work folder.
  const other = vault.copy();
  other.put(`${WORK}/journal.json`, journal.replace(/\/0\.([\da-f]{12})\.gone/u, "/1.$1.gone"));
  await refused(other, ".gone, which is no place");
  // Windows would write a stream of the file `Plan`.
  const colon = await stopped("create", "z.md", { ...OLD, "Plan: x.md": "1" }, { edit: { "Plan: x.md": "2" }, create: { "z.md": "" } });
  const desk = { ...DEVICE, process: { pid: 1, host: "x", platform: "win32" } };
  expect((await new VaultWriter(colon, desk).look())?.recovery).toEqual(CLEAN);
  colon.drop("Plan: x.md");
  expect(await new VaultWriter(colon, desk).look()).toMatchObject({
    reason: { message: expect.stringContaining("has the path Plan: x.md, which is no place") },
  });
  expect((await new VaultWriter(colon, DEVICE).look())?.recovery).toEqual(CLEAN);
});

test("of two writers with one id, the first one stops when the second one takes the lock", async () => {
  // The plugin starts again during a write. The second writer starts at each call of the first one, and is slower by some turns.
  const whole = new Vault(OLD);
  await written(whole, WISH).result;
  const firsts = new Map<string, number>();
  for (let start = 0; start < whole.calls; start++)
    for (let turns = 0; turns < 6; turns++) {
      const vault = new Vault(OLD);
      let second: Promise<RecoveryResult | undefined> | undefined;
      vault.before = (call) => {
        if (call === start)
          second ??= (async () => {
            const writer = new VaultWriter(vault, DEVICE);
            const found = await writer.look();
            for (let turn = 0; turn < turns; turn++) await undefined;
            return found?.recovery && writer.recover(found.recovery, copying({}));
          })();
      };
      const first = await written(vault, WISH).result;
      const other = await second;
      firsts.set(first.kind, (firsts.get(first.kind) ?? 0) + 1);
      const text = JSON.stringify(vault.files());
      const [isOld, isNew] = [text === JSON.stringify(BEFORE), text === JSON.stringify(AFTER)];
      const at = { start, turns, first, other };
      if (await new VaultWriter(vault, DEVICE).look()) {
        // Then nobody said that all is well, and a recovery puts everything back.
        expect(at).not.toMatchObject({ first: { kind: "written" } });
        await recovered(vault);
        expect({ ...at, files: vault.files() }).toEqual({ ...at, files: isNew ? AFTER : BEFORE });
        continue;
      }
      expect({ ...at, ended: isOld || isNew }).toEqual({ ...at, ended: true });
      if (first.kind === "written") expect({ ...at, isNew }).toEqual({ ...at, isNew: true });
      if (other?.kind === "recovered") expect({ ...at, isOld }).toEqual({ ...at, isOld: true });
    }
  expect(firsts.get("written")).toBeGreaterThan(5);
  expect(firsts.get("interrupted")).toBeGreaterThan(50);
});

test("a recovery stops when another writer recovered and wrote again", async () => {
  for (const kind of ["undo", "back"]) {
    const vault = await stopped("create", "z.md");
    const create = vault.create.bind(vault);
    let isFirst = true;
    vault.create = async (path, content) => {
      const answer = await create(path, content);
      if (isFirst && path.endsWith(`.${kind}`)) {
        isFirst = false;
        expect((await new VaultWriter(vault, DEVICE).recover(CLEAN, copying({}))).kind).toBe("recovered");
        expect(await written(vault, WISH).result).toEqual({ kind: "written" });
      }
      return answer;
    };
    expect((await new VaultWriter(vault, DEVICE).recover(CLEAN, copying({}))).kind).toBe("refused");
    expect(isFirst).toBe(false);
    expect(vault.files()).toEqual(AFTER);
  }
});

test("a removed note that comes late into the work folder is never deleted", async () => {
  const wish: Wish = { edit: { "a.md": "2" }, remove: ["gone.md"] };
  const ends = new Set<string>();
  for (let late = 1; late < 40; late++) {
    const vault = new Vault(OLD);
    vault.before = (call, name, path) => void (name === "move" && path === "gone.md" && (vault.failure ??= { at: call, late }));
    const result = await written(vault, wish).result;
    vault.land();
    ends.add(result.kind);
    if (result.kind === "interrupted") await recovered(vault);
    expect({ late, result, files: vault.files() }).toEqual({ late, result, files: BEFORE });
  }
  expect([...ends].sort()).toEqual(["interrupted", "refused"]);
  // It came at the last moment before the folder got another name: the file stays there, and the next writes too.
  const vault = new Vault(OLD);
  const { result } = written(vault, { edit: { "a.md": "2" } });
  vault.before = (_, name, path) => void (name === "move" && path === WORK && vault.put(`${WORK}/0.0123456789ab.gone`, "a note"));
  await result;
  vault.before = undefined;
  expect(await written(vault, { edit: { "a.md": "3" } }).result).toEqual({ kind: "written" });
  expect(await written(vault, { edit: { "a.md": "4" } }).result).toEqual({ kind: "written" });
  expect([...vault.items.keys()].filter((path) => path.endsWith(".gone"))).toEqual([`${WORK}-${DEVICE.id}/0.0123456789ab.gone`]);
  expect([...vault.items.keys()].filter((path) => path.startsWith(WORK)).length).toBe(4);
});

test("the files of another write are neither read nor deleted", async () => {
  const phone = await stopped("replace", "d.md");
  const tablet = await stopped(
    "create",
    "t.md",
    OLD,
    { edit: { "a.md": "tablet a", "b.md": "tablet b" }, create: { "t.md": "tablet" } },
    { id: "tablet-2", name: "Tablet" },
  );
  const bring = (vault: Vault) => {
    for (const [path, { content }] of tablet.items) if (content && path.startsWith(`${WORK}/`) && !path.endsWith("/writer")) vault.put(path, content);
  };
  // Both stopped, and a sync tool made one folder of the two.
  const merged = phone.copy();
  bring(merged);
  await refused(merged, "has the files of two writes, so nothing was restored");
  // The files come while this device writes. Its write goes on, or goes back, and leaves them where they are.
  const whole = new Vault(OLD);
  await written(whole, WISH).result;
  let kept = 0;
  for (let at = 0; at < whole.calls; at++)
    for (const isOld of [false, true]) {
      const vault = new Vault(OLD);
      vault.before = (call, name, path) => {
        if (call === at && vault.find(WORK)) for (const [own, { content }] of tablet.items) if (/\.(?:old|new|start)$/u.test(own)) vault.put(own, content!);
        if (isOld && name === "create" && path === "z.md") vault.put("d.md", OLD["d.md"]!);
        if (isOld && name === "create" && path === "z.md") vault.put("z.md", PERSON);
      };
      const { kind } = await written(vault, WISH).result;
      vault.before = undefined;
      const { "z.md": z, ...files } = vault.files();
      expect({ at, isOld, kind, z, files }).toMatchObject(
        isOld
          ? { kind: "refused", z: PERSON, files: { "a.md": OLD["a.md"], "gone.md": OLD["gone.md"] } }
          : { kind: "written", files: { "a.md": AFTER["a.md"] } },
      );
      const texts = [...vault.items.keys()].filter((path) => /\.old$/u.test(path));
      if (texts.length) kept++;
      expect({ at, count: texts.length }).toEqual({ at, count: texts.length ? 2 : 0 });
    }
  expect(kept).toBeGreaterThan(50);
});

test("a person ends a write whose name nobody can read, and an empty folder stops nobody", async () => {
  for (const text of [undefined, "", '{"dev']) {
    const vault = await stopped("replace", "d.md");
    if (text === undefined) vault.drop(`${WORK}/writer`);
    else vault.put(`${WORK}/writer`, text);
    const writer = new VaultWriter(vault, DEVICE);
    const reason = { rule_id: "ER-14", message: expect.stringContaining("When no other one does, recover on this device") };
    const found = (await writer.look())!;
    expect(found).toEqual({ reason, recovery: CLEAN, files: [{ path: "a.md" }, { path: "b.md", now: "B2.md" }, { path: "gone.md" }], unnamed: true });
    expect(await writer.recover(found.recovery!, copying({}))).toEqual({ kind: "refused", reason });
    expect(vault.get("a.md")).toBe(AFTER["a.md"]!);
    expect(await writer.recover(found.recovery!, copying({}), true)).toMatchObject({ kind: "recovered" });
    expect(vault.files()).toEqual(BEFORE);
    noWork(vault);
  }
  // Another device has a name, and no word of a person changes that here.
  const other = await stopped("replace", "d.md", OLD, WISH, { id: "tablet-2", name: "Tablet" });
  await refused(other, "Another device writes: Tablet", true);
  // The rename that gives the lock its name comes late, when the folder is empty again.
  for (let late = 1; late < 9; late++) {
    const vault = new Vault(OLD);
    vault.before = (call, name, path) => void (name === "move" && path === `${WORK}-${DEVICE.id}` && (vault.failure ??= { at: call, late }));
    const { kind } = await written(vault, WISH).result;
    vault.land();
    if ((await new VaultWriter(vault, DEVICE).look()) !== undefined) await recovered(vault);
    expect({ late, files: vault.files() }).toEqual({ late, files: kind === "written" ? AFTER : BEFORE });
    expect(await written(vault, { create: { "last.md": "" } }).result).toEqual({ kind: "written" });
    noWork(vault);
  }
});

test("the message names the file that says who writes", async () => {
  const vault = await stopped("replace", "d.md", OLD, WISH, { id: "tablet-2", name: "Tablet" });
  vault.carry(`${WORK}/writer`, `${WORK}/writer-0123456789ab`);
  expect((await new VaultWriter(vault, DEVICE).look())?.reason.message).toEndWith(`remove ${WORK}/writer-0123456789ab and recover here`);
});

test("the disk says which two names are one", async () => {
  const files = { "typedmark.md": "---\nname: x\n---\n", "Stra\u00dfe.md": "1", "STRA\u1e9eE.md": "2" };
  const wish: Wish = { move: [["Stra\u00dfe.md", "New.md", "3"]] };
  const vault = new Vault(files, { ignoresCase: true });
  vault.before = (call, name) => void (name === "replace" && (vault.stop = { at: call }));
  await written(vault, wish).result;
  const left = again(vault);
  expect(left.files()).toEqual(sorted({ "typedmark.md": files["typedmark.md"], "New.md": "1", "STRA\u1e9eE.md": "2" }));
  expect(await recovered(left)).toEqual(CLEAN);
  expect(left.files()).toEqual(sorted(files));
  // A file of a person in another case has the place.
  const taken = again(vault);
  taken.put("STRAßE.MD", PERSON);
  expect((await new VaultWriter(taken, DEVICE).look())?.recovery).toEqual({ ...CLEAN, taken: ["Stra\u00dfe.md"] });
});

/** Two notes that a plugin changed during the write, so a person decides. */
async function changed() {
  const vault = new Vault(OLD);
  vault.before = (_, name, path) => {
    if (name !== "create" || path !== "z.md") return;
    vault.put("a.md", "edited a");
    vault.put("d.md", "edited d");
  };
  const { result, writer } = written(vault, WISH);
  expect(await result).toEqual({ kind: "changed", paths: ["a.md", "d.md"] });
  vault.before = undefined;
  return { vault, writer, shown: (await writer.look())!.recovery! };
}

test("a recovery that did not start leaves the choice to keep the write", async () => {
  const lock = async (name: string, path: string) => {
    const { vault, writer, shown } = await changed();
    vault.before = (call, own, at) => void (own === name && at === path && (vault.failure ??= { at: call }));
    expect(await writer.recover(shown, copying({}))).toMatchObject({ kind: "refused" });
    expect(vault.failure).toBeDefined();
    vault.before = undefined;
    vault.failure = undefined;
    expect(await writer.keep()).toEqual({ kind: "written" });
    expect(vault.files()).toEqual(sorted({ ...AFTER, "a.md": "edited a", "d.md": "edited d" }));
    noWork(vault);
  };
  await lock("create", `${WORK}/writer`);
  await lock("move", `${WORK}/writer`);

  // A copy that fails changes nothing, also when another one is complete already.
  const { vault, writer, shown } = await changed();
  const before = vault.files();
  let copies = 0;
  const failing = async () => {
    if (copies++) throw new Error("no space");
    return "copy";
  };
  expect(await writer.recover(shown, failing)).toMatchObject({ kind: "refused", reason: { message: "no space" } });
  expect(copies).toBe(2);
  expect(vault.files()).toEqual(before);
  expect(await writer.keep()).toEqual({ kind: "written" });

  // This one began to put files back.
  const late = await changed();
  late.vault.before = (call, name, path) => void (name === "replace" && path === "a.md" && (late.vault.failure = { at: call }));
  expect(await late.writer.recover(late.shown, copying({}))).toMatchObject({ kind: "refused" });
  expect(late.writer.keep()).rejects.toThrow("No write waits");
  late.vault.failure = undefined;
  late.vault.before = undefined;
  await recovered(late.vault, {});
  expect(late.vault.files()).toEqual(BEFORE);

  // Another writer began to, and stopped.
  const other = await changed();
  other.vault.before = (call, name, path) => void (name === "replace" && path === "a.md" && (other.vault.failure = { at: call }));
  expect(await new VaultWriter(other.vault, DEVICE).recover(other.shown, copying({}))).toMatchObject({ kind: "refused" });
  other.vault.before = undefined;
  expect(await other.writer.keep()).toMatchObject({ kind: "interrupted", reason: { message: expect.stringContaining("A recovery came first") } });
  await recovered(other.vault, {});
  expect(other.vault.files()).toEqual(BEFORE);
});

test("no old text stays when the folder beside the lock is taken", async () => {
  const vault = new Vault(OLD, { desktop: true });
  vault.before = (_, name, path) => void (name === "move" && path === WORK && vault.put(`${WORK}-${DEVICE.id}/x`, "somebody"));
  expect(await written(vault, WISH).result).toEqual({ kind: "written" });
  vault.before = undefined;
  const files = () => [...vault.items].filter(([path, { content }]) => content && path.startsWith(WORK)).map(([path]) => path);
  expect(files()).toEqual([`${WORK}-${DEVICE.id}/x`]);
  // One of them could not go at that moment.
  let failed = false;
  vault.before = (call, name, path) => {
    if (!failed && name === "remove" && /\.old$/u.test(path)) {
      failed = true;
      vault.failure = { at: call };
    }
  };
  expect(await written(vault, { edit: { "a.md": "3" } }).result).toEqual({ kind: "written" });
  expect(failed).toBe(true);
  expect(await written(vault, { edit: { "a.md": "4" } }).result).toEqual({ kind: "written" });
  expect(files()).toEqual([`${WORK}-${DEVICE.id}/x`]);
});

test("a file in the place of an emptied folder is a place that is taken", async () => {
  const vault = await stopped("replace", "a.md", { ...OLD, "A/B/n.md": "n" }, { move: [["A/B/n.md", "n.md"]], edit: { "a.md": "2" } });
  vault.drop("A");
  vault.put("A", PERSON);
  const found = (await new VaultWriter(vault, DEVICE).look())!;
  expect(found.recovery).toEqual({ ...CLEAN, taken: ["A"] });
  vault.carry("A", "mine");
  await recovered(vault);
  expect(vault.files()).toEqual(sorted({ ...OLD, "A/B/n.md": "n", mine: PERSON }));
});

test("a call that did its work and says no does not mix the files", async () => {
  const ends = new Map<string, number>();
  for (const disk of [{}, { ignoresCase: true, desktop: true }])
    for (let at = 0; ; at++) {
      const vault = new Vault(OLD, disk);
      vault.failure = { at, silent: true };
      const { kind } = await written(vault, WISH).result;
      ends.set(kind, (ends.get(kind) ?? 0) + 1);
      expect({ at, kind, files: vault.files() }).toEqual({ at, kind, files: kind === "written" ? AFTER : BEFORE });
      const calls = vault.calls;
      vault.failure = undefined;
      await recovered(vault);
      if (at >= calls) break;
    }
  expect([...ends.keys()].sort()).toEqual(["refused", "written"]);
});

test("the way back does not trust a list that is old by one step", async () => {
  for (const path of ["b.md", "a.md", "d.md", "z.md"]) {
    const vault = new Vault(OLD);
    let failed = false;
    vault.before = (call, name, own) => {
      if (failed || !["move", "replace", "create"].includes(name) || own !== path) return;
      failed = true;
      vault.failure = { at: call, done: true };
    };
    const list = vault.list.bind(vault);
    let stale = true;
    vault.list = async (folder) => {
      const entries = await list(folder);
      if (!failed || !stale || folder !== WORK) return entries;
      stale = false;
      const last = entries!.findLast(({ name }) => name.endsWith(".start"));
      return entries!.filter((entry) => entry !== last);
    };
    expect(await written(vault, WISH).result).toMatchObject({ kind: "refused" });
    expect(stale).toBe(false);
    expect({ path, files: vault.files() }).toEqual({ path, files: BEFORE });
  }
});

test("a step whose mark is lost goes back too", async () => {
  // The marks from this step on are lost: by a power loss, or a sync tool did not bring them.
  for (let lost = 0; lost < 6; lost++) {
    const vault = await stopped("move", `${WORK}/journal.json`);
    expect(vault.files()).toEqual(AFTER);
    for (let step = lost; step < 6; step++) vault.drop(work(vault, `${step}.start`));
    expect({ lost, recovery: await recovered(vault) }).toEqual({ lost, recovery: CLEAN });
    expect({ lost, files: vault.files() }).toEqual({ lost, files: BEFORE });
  }
  // The removed note is lost too, so somebody hears it.
  const gone = await stopped("create", `${WORK}/1.start`);
  for (const name of ["0.start", "0.gone"]) gone.drop(work(gone, name));
  expect(await recovered(gone)).toEqual({ ...CLEAN, missing: ["gone.md"] });
  // The stop was in the middle of the text.
  for (const [step, path, old] of [
    [3, "d.md", BEFORE["d.md"]!],
    [5, "z.md", undefined],
  ] as const)
    for (const half of ["", "n"]) {
      const vault = await stopped("create", `${WORK}/${step}.start`, OLD, { ...WISH, edit: { "a.md": "2", "d.md": "new" }, create: { "z.md": "new" } });
      vault.put(path, half);
      expect((await recovered(vault))!.half.map((one) => one.path)).toEqual([path]);
      expect(vault.get(path)).toBe(old);
    }
});

test("a new case of a name with decomposed letters is written, and goes back", async () => {
  // Obsidian writes each new name with composed letters, and NTFS takes the two forms for two names.
  const files = { ...OLD, "Caf\u00e9.md": "coffee", "D\u00e9/\u00e9.md": "in a folder", "D\u00e9/x.md": "x" };
  const names: Wish = {
    move: [
      ["Caf\u00e9.md", "CAF\u00c9.md", "more coffee"],
      ["D\u00e9/\u00e9.md", "D\u00e9/\u00c9.md", "in a folder"],
    ],
  };
  const folder: Wish = {
    move: [
      ["D\u00e9/\u00e9.md", "D\u00c9/\u00e9.md", "in a folder"],
      ["D\u00e9/x.md", "D\u00c9/x.md", "x"],
    ],
    recase: [["D\u00e9", "D\u00c9"]],
  };
  for (const [options, wish] of [
    [DISKS["a desktop that ignores case"], names],
    [DISKS["a desktop"], names],
    [DISKS["a desktop that ignores case"], folder],
  ] as const) {
    const start = new Vault(files, options);
    start.decompose();
    const vault = start.copy();
    const { result, after } = written(vault, wish);
    expect(await result).toEqual({ kind: "written" });
    expect(vault.files()).toEqual(after);
    for (let at = 0; at < vault.calls; at++) {
      const other = start.copy();
      other.stop = { at };
      await written(other, wish).result;
      const left = again(other);
      const recovery = await recovered(left);
      expect({ at, recovery }).toEqual({ at, recovery: recovery && CLEAN });
      const end = JSON.stringify(left.files()) === JSON.stringify(after) ? after : sorted(files);
      expect({ at, files: left.files() }).toEqual({ at, files: end });
    }
  }
});

test("a file that a window keeps open does not keep the lock", async () => {
  // Windows gives a folder no other name while a program has a file in it open, but the file itself can go.
  for (let at = 0; ; at++) {
    const vault = new Vault(OLD, DISKS["a desktop that ignores case"]);
    vault.stop = { at };
    let made = "";
    vault.before = (call, name, path) => void (call === at && name === "create" && (made = path));
    await written(vault, WISH).result;
    if (at >= vault.calls) break;
    if (!made.startsWith(`${WORK}/`)) continue;
    const left = again(vault);
    left.put(made, "");
    const move = left.move.bind(left);
    left.move = async (from, to) => {
      if (from === WORK && left.find(made) !== undefined) throw new Error("EPERM: operation not permitted, rename");
      return move(from, to);
    };
    await recovered(left);
    expect({ made, files: left.files() }).toEqual({ made, files: BEFORE });
    expect(await written(left, WISH).result).toEqual({ kind: "written" });
    expect(left.files()).toEqual(AFTER);
  }
});

test("a recovery that cannot give the lock back says so, and the next one ends it", async () => {
  const vault = await stopped("create", "z.md");
  const hold = held(vault);
  const writer = new VaultWriter(vault, DEVICE);
  const recover = async () => writer.recover((await writer.look())!.recovery!, copying({}));
  for (let times = 0; times < 2; times++) {
    expect(await recover()).toMatchObject({
      kind: "refused",
      reason: { message: expect.stringContaining(`${WORK} cannot go away now: EPERM`) },
      recovery: CLEAN,
    });
    expect(vault.files()).toEqual(BEFORE);
  }
  hold.isHeld = false;
  expect(await writer.recover(CLEAN, copying({}))).toMatchObject({ kind: "recovered", recovery: CLEAN });
  noWork(vault);
});

test("a note that another program holds is not a change of the collection", async () => {
  for (const path of ["a.md", "c.md"]) {
    const vault = new Vault({ ...OLD, "c.md": "not in the plan" });
    const { change } = wished(vault.files(), WISH);
    const state = vault.state();
    const read = vault.read.bind(vault);
    vault.read = async (own) => {
      if (own === path) throw new Error("EBUSY: resource busy or locked");
      return read(own);
    };
    const message = `${path} cannot be read now: EBUSY: resource busy or locked. Another program can have it open, so try again; nothing was written`;
    expect(await new VaultWriter(vault, DEVICE).write(change, state)).toEqual({ kind: "refused", reason: { rule_id: "ER-14", message } });
    noWork(vault);
  }
});

test("only the note of the stop can be half-written", async () => {
  // `a` was complete at the stop, so a shorter text there is one of a person.
  const vault = await stopped("create", "z.md");
  const shorter = "the new text";
  vault.put("a.md", shorter);
  const copies = {};
  const recovery = await recovered(vault, copies);
  expect(recovery).toMatchObject({ half: [], edited: [{ path: "a.md" }] });
  expect(copies).toEqual({ "a.md": shorter });
  expect(vault.files()).toEqual(BEFORE);
});

test("a new note that somebody saves while it is taken back is not deleted", async () => {
  for (const isLost of [false, true]) {
    const vault = await stopped("move", `${WORK}/journal.json`);
    vault.before = (_, name, path) => void (name === "move" && path === "z.md" && vault.put("z.md", PERSON));
    const copies = {};
    const recover = async () => new VaultWriter(vault, DEVICE).recover((await new VaultWriter(vault, DEVICE).look())!.recovery!, copying(copies));
    expect(await recover()).toMatchObject({ kind: "refused", reason: { message: "z.md changed during the recovery; start it again" } });
    vault.before = undefined;
    if (isLost) vault.drop(work(vault, "5.start"));
    expect(await recover()).toMatchObject({ kind: "recovered", recovery: { edited: [{ path: "z.md" }] } });
    expect(copies).toEqual({ "z.md": PERSON });
    expect(vault.files()).toEqual(BEFORE);
  }
});

test("a rename that completes the write after the way back began does not count", async () => {
  let landed = 0;
  for (let late = 1; late < 40; late++)
    for (let more = 1; more < 40; more += 4) {
      const vault = new Vault(OLD);
      vault.before = (call, name, path) => {
        if (name === "move" && path === `${WORK}/journal.json` && !vault.failure) {
          vault.failure = { at: call, late };
          vault.stop = { at: call + late + more };
        }
      };
      const { kind } = await written(vault, WISH).result;
      const left = again(vault);
      if (left.find(`${WORK}/complete`) && left.find(`${WORK}/undoing`)) landed++;
      await recovered(left);
      const files = left.files();
      expect({ late, more, kind, files }).toEqual({ late, more, kind, files: files["z.md"] === undefined ? BEFORE : AFTER });
    }
  expect(landed).toBeGreaterThan(20);
});

test("one file of another write is enough to stop, and an only copy beside the lock stays", async () => {
  const vault = await stopped("create", "z.md");
  vault.put(`${WORK}/0.00000000000a.gone`, "another only copy");
  await refused(vault, "has the files of two writes");

  const token = "00000000000b";
  const beside = `${WORK}-${DEVICE.id}`;
  const next = new Vault(OLD);
  next.put(`${beside}/undone`, JSON.stringify({ form: 2, token, id: DEVICE.id, steps: [] }));
  for (const kind of ["gone", "old"]) next.put(`${beside}/0.${token}.${kind}`, "a text");
  expect(await written(next, WISH).result).toEqual({ kind: "written" });
  expect(next.get(`${beside}/0.${token}.gone`)).toBe("a text");
  expect(next.get(`${beside}/0.${token}.old`)).toBeUndefined();
});

test("a journal that a window keeps open does not keep the lock", async () => {
  // Windows gives the folder no other name while a window that is gone has a file in it open, and that window ends only with this one.
  const start = await stopped("create", "z.md");
  for (const name of ["journal.json", "complete"]) {
    const vault = name === "complete" ? new Vault(OLD) : again(start);
    const move = vault.move.bind(vault);
    let open: string | undefined;
    vault.move = async (from, to) => {
      if (from === WORK && open && vault.items.has(open)) throw new Error("EPERM: operation not permitted, rename");
      const isDone = await move(from, to);
      // The handle goes along with the new name of the file.
      if (from === `${WORK}/journal.json`) open = to;
      return isDone;
    };
    if (name === "complete") expect(await written(vault, WISH).result).toEqual({ kind: "written" });
    else expect(await new VaultWriter(vault, DEVICE).recover(CLEAN, copying({}))).toMatchObject({ kind: "recovered" });
    expect(open).toBe(`${WORK}/${name === "complete" ? "complete" : "undone"}`);
    expect(vault.files()).toEqual(name === "complete" ? AFTER : BEFORE);
    noWork(vault);
  }
});

test("a write that waits for an answer can be kept after a new start", async () => {
  const waiting = async () => {
    const vault = new Vault(OLD);
    // A plugin writes a time into the last note.
    vault.before = (_, name, path) => void (name === "read" && path === "z.md" && vault.put("z.md", "a new note at ten"));
    expect(await written(vault, WISH).result).toEqual({ kind: "changed", paths: ["z.md"] });
    return again(vault);
  };
  const kept = await waiting();
  const writer = new VaultWriter(kept, DEVICE);
  const found = await writer.look();
  expect(found).toMatchObject({
    reason: { message: expect.stringContaining("All of an earlier write is done") },
    recovery: { edited: [{ path: "z.md" }] },
    waits: true,
  });
  expect(await written(kept, { edit: { "a.md": "2" } }).result).toMatchObject({ kind: "refused" });
  expect(await writer.keep()).toEqual({ kind: "written" });
  expect(kept.files()).toEqual({ ...AFTER, "z.md": "a new note at ten" });
  noWork(kept);
  // The question stays also when somebody put the old text back, so that there is nothing to do.
  const same = new Vault(OLD);
  same.before = (_, name, path) => void (name === "read" && path === "a.md" && same.get("a.md") === "2" && same.put("a.md", OLD["a.md"]!));
  expect(await written(same, { edit: { "a.md": "2" } }).result).toMatchObject({ kind: "changed" });
  expect(await new VaultWriter(same, DEVICE).look()).toMatchObject({ waits: true });
  expect(await new VaultWriter(same, DEVICE).keep()).toEqual({ kind: "written" });
  // Or it goes back, and after the first step of that, nothing can be kept.
  const back = await waiting();
  const other = new VaultWriter(back, DEVICE);
  const { recovery } = (await other.look())!;
  const half = again(back);
  half.before = (call, name, path) => void (name === "move" && path === "B2.md" && (half.stop = { at: call }));
  await new VaultWriter(half, DEVICE).recover(recovery!, copying({}));
  const left = new VaultWriter(again(half), DEVICE);
  expect((await left.look())!.waits).toBeUndefined();
  await expect(left.keep()).rejects.toThrow("No write waits for an answer");
  expect(await other.recover(recovery!, copying({}))).toMatchObject({ kind: "recovered", copies: [{ path: "z.md" }] });
  expect(back.files()).toEqual(BEFORE);
  noWork(back);
});

test("a look during a write of another window gives no false reason", async () => {
  // Each call of the look and of the recovery can come between two calls of the write.
  const whole = new Vault(OLD);
  await written(whole, WISH).result;
  for (let at = 0; at < whole.calls; at++)
    for (const turns of [0, 1, 2, 5, 9]) {
      const vault = new Vault(OLD);
      let second: Promise<unknown> | undefined;
      vault.before = (call) => {
        if (call === at)
          second ??= (async () => {
            for (let turn = 0; turn < turns; turn++) await undefined;
            return new VaultWriter(vault, DEVICE).look();
          })();
      };
      const { kind } = await written(vault, WISH).result;
      const found = JSON.stringify(await second);
      expect({ at, turns, found }).not.toMatchObject({
        found: expect.stringMatching(/yourself|two writes|cannot be read|which device writes|changes at this moment|"(?:lost|missing)":\["/u),
      });
      if (await new VaultWriter(vault, DEVICE).look()) await recovered(vault);
      const files = vault.files();
      expect({ at, turns, files }).toEqual({ at, turns, files: kind === "written" ? AFTER : BEFORE });
    }
});

test("no step begins after somebody else has the lock", async () => {
  for (const [step, call, path] of [
    [0, "move", "gone.md"],
    [2, "replace", "a.md"],
    [5, "create", "z.md"],
  ] as const) {
    const vault = new Vault(OLD);
    let then: Record<string, string> = {};
    const calls: string[] = [];
    vault.before = (_, name, at) => {
      if (name === "create" && plain(at) === `${WORK}/${step}.start`) {
        vault.put(`${WORK}/writer`, JSON.stringify({ ...DEVICE, device: "Pixel", token: "another" }));
        then = vault.files();
      }
      calls.push(`${name} ${at}`);
    };
    expect(await written(vault, WISH).result).toMatchObject({ kind: "interrupted" });
    expect(calls).not.toContain(`${call} ${path}`);
    expect(vault.files()).toEqual(then);
  }
});

test("the journal stays while another file of the write is beside it", async () => {
  const vault = new Vault(OLD);
  held(vault);
  const remove = vault.remove.bind(vault);
  const removed: string[] = [];
  vault.remove = async (path) => {
    if (plain(path) === `${WORK}/2.old`) throw new Error("EBUSY: resource busy or locked");
    removed.push(path);
    return remove(path);
  };
  expect(await written(vault, WISH).result).toEqual({ kind: "written" });
  expect(removed).not.toContain(`${WORK}/complete`);
  expect(inWork(vault).sort()).toEqual(["2.old", "complete", "done", "writer"]);
});

test("a lock that goes between two calls of a look is the one of a write that ended", async () => {
  const vault = await stopped("create", "z.md");
  vault.before = (_, name, path) => void (name === "read" && path === `${WORK}/writer` && vault.drop(WORK));
  expect(await new VaultWriter(vault, DEVICE).look()).toBeUndefined();
  // A list that stays behind the disk gives no false reason either.
  const late = await stopped("create", "z.md");
  const read = late.read.bind(late);
  late.read = async (path) => (path === `${WORK}/writer` ? undefined : read(path));
  expect((await new VaultWriter(late, DEVICE).look())!.reason.message).toContain("changes at this moment, because another write or recovery runs; try again");
});
