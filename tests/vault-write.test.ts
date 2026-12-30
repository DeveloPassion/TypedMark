import { expect, test } from "bun:test";
import { WORK } from "../src/paths";
import { type Recovery, VaultWriter } from "../src/vault-write";

withoutWaits();
import {
  again,
  CLEAN,
  type Copies,
  copying,
  DEVICE,
  DISKS,
  free,
  noWork,
  PERSON,
  plain,
  random,
  recovered,
  type Stop,
  sorted,
  Vault,
  type Wish,
  wished,
  written,
  withoutWaits,
} from "./vault-fixture";

type Disk = keyof typeof DISKS;
const raise = (message: string): never => {
  throw new Error(message);
};
const disks = Object.keys(DISKS) as Disk[];

const OLD: Record<string, string> = {
  "typedmark.md": "---\nname: x\nexclude_paths: [Private/**, '*.own.md']\n---\n",
  ".typedmark/schemas/t.md": "schema",
  "Private/x.md": "private",
  "a.md": "d\u00e9j\u00e0 vu",
  "b.md": "stays",
  "c.md": "the text of c",
  "d.md": "the text of d",
  "e.md": "\u00e9t\u00e9",
  "f.md": "the text of f",
  "g.md": "goes away",
  "H/H.md": "the text of H",
  "H/one.png": "1",
  "H/two.png": "2",
  "H/three.png": "3",
  "P/launch/launch.md": "the text of launch",
  "P/launch/x.png": "x",
};
/** Each kind of step: texts, new notes, a circle of two notes and one of two pictures, another case of a file and of a folder, and a note that goes. */
const everything = (ignoresCase = false): Wish => ({
  edit: { "a.md": "\u00e0 bient\u00f4t, et \u00e0 demain" },
  create: { "New/In/new.md": "a new n\u00f6te", "f.md": "a new note in the place of f" },
  move: [
    ["c.md", "d.md", "the text of c, and more"],
    ["d.md", "c.md"],
    ["e.md", "E.md", "\u00e9t\u00e9 2"],
    ["f.md", "N/Deep/f.md", "short"],
    ["H/H.md", "I/H.md", "the text of I"],
    ["P/launch/launch.md", "P/Launch/Launch.md", "launched"],
  ],
  carry: [
    ["H/one.png", "H/two.png"],
    ["H/two.png", "H/one.png"],
    ["H/three.png", "I/deep/three.png"],
    ["P/launch/x.png", "P/Launch/x.png"],
  ],
  remove: ["g.md"],
  ...(ignoresCase ? { recase: [["P/launch", "P/Launch"]] as Array<[string, string]> } : {}),
});

/** The name of a file in the work folder, such as `1.old`, with its token. */
const work = (vault: Vault, name: string) => [...vault.items.keys()].find((path) => plain(path) === `${WORK}/${name}`);

/** Where a write of so many bytes can stop. */
const cuts = (length: number) => (length > 1 ? [undefined, ...new Set([0, 1, length >> 1, length - 1])] : [undefined]);

test.each(disks)("a change is written on %s, and nothing else stays", async (disk) => {
  const vault = new Vault(OLD, DISKS[disk]);
  const { result, after } = written(vault, everything(vault.options.ignoresCase));
  expect(await result).toEqual({ kind: "written" });
  expect(vault.files()).toEqual(after);
  noWork(vault);
  // An emptied folder stays, and another write can start.
  expect(vault.folders()).toContain("P");
  const next = written(vault, { edit: { "b.md": "2" } });
  expect(await next.result).toEqual({ kind: "written" });
  expect(vault.files()).toEqual(next.after);
  noWork(vault);
});

test("two names that some disk takes for one do not stop a write", async () => {
  // Nobody can come to the place of `N` before it is another case of itself.
  const names = { "typedmark.md": "---\nname: x\n---\n", "x.md": "1", "N.md": "2", "p.png": "3", "Stra\u00dfe.png": "4" };
  const vault = new Vault(names);
  const move: Wish["move"] = [
    ["x.md", "N.md"],
    ["N.md", "n.md"],
  ];
  const { result, after } = written(vault, {
    move,
    carry: [
      ["p.png", "Stra\u00dfe.png"],
      ["Stra\u00dfe.png", "STRASSE.png"],
    ],
  });
  expect(await result).toEqual({ kind: "written" });
  expect(vault.files()).toEqual(after);
});

test("the bytes of a caller stay as they are", async () => {
  const vault = new Vault(OLD);
  const { change } = wished(vault.files(), everything());
  const before = structuredClone(change);
  expect(await new VaultWriter(vault, DEVICE).write(change, vault.state())).toEqual({ kind: "written" });
  expect(change).toEqual(before);
});

/** The write is stopped at each call and in each text, and `check` gets what is there then. */
async function eachStop(disk: Disk, wish: (ignoresCase?: boolean) => Wish, check: (vault: Vault, stop: Stop, after: Record<string, string>) => Promise<void>) {
  const start = new Vault(OLD, DISKS[disk]);
  const whole = start.copy();
  const own = wish(start.options.ignoresCase);
  expect((await written(whole, own).result).kind).toBe("written");
  for (let at = 0; at < whole.calls; at++)
    for (const cut of cuts(whole.written[at]!)) {
      const vault = start.copy();
      vault.stop = { at, cut };
      const { result, after } = written(vault, own);
      await result;
      await check(again(vault), { at, cut }, after);
    }
  return whole.calls;
}

test.each(disks)("the app can stop at each call and in each text on %s, and all is old or all is new", async (disk) => {
  const before = sorted(OLD);
  const seen = { old: 0, new: 0, half: 0 };
  const calls = await eachStop(disk, everything, async (vault, stop, after) => {
    const interrupted = (await new VaultWriter(vault, DEVICE).look()) !== undefined;
    if (interrupted) expect(await written(vault, everything(vault.options.ignoresCase)).result).toMatchObject({ kind: "refused" });
    const recovery = await recovered(vault);
    expect({ stop, ...recovery, half: [] }).toEqual({ stop, ...(recovery ? CLEAN : {}), half: [] });
    if (stop.cut === undefined) expect({ stop, half: recovery?.half ?? [] }).toEqual({ stop, half: [] });
    seen.half += recovery?.half.length ?? 0;
    const files = vault.files();
    const isNew = files["a.md"] !== before["a.md"];
    expect({ stop, files }).toEqual({ stop, files: isNew ? after : before });
    seen[isNew ? "new" : "old"]++;
    // The way is free again, and the next write takes the rest away.
    expect(await new VaultWriter(vault, DEVICE).look()).toBeUndefined();
    expect((await written(vault, { create: { "last.md": "" } }).result).kind).toBe("written");
    noWork(vault);
  });
  expect(calls).toBeGreaterThan(150);
  expect(seen.old).toBeGreaterThan(200);
  expect(seen.new).toBeGreaterThan(5);
  // Texts of `a`, `c`, `e`, `f`, `H`, and `Launch`, and two new notes.
  expect(seen.half).toBeGreaterThan(20);
});

test.each(disks)("the calls that run at the same time can each stop somewhere else on %s, and all is old or all is new", async (disk) => {
  const start = new Vault(OLD, DISKS[disk]);
  const [before, wish, { next }] = [sorted(OLD), everything(start.options.ignoresCase), random(3)];
  const whole = start.copy();
  /** The calls at which others run too. A step, its mark, and a look at the lock are always alone. */
  const crowded: number[] = [];
  whole.before = (call, name, path) => {
    if (!whole.waiting) return;
    crowded.push(call);
    expect({ name, inWork: path.startsWith(`${WORK}/`) }).toBeOneOf([
      { name: "create", inWork: true },
      { name: "read", inWork: false },
    ]);
    expect(plain(path)).not.toEndWith(".start");
    expect(whole.waiting).toBeLessThan(8);
  };
  expect((await written(whole, wish).result).kind).toBe("written");
  // The comparison, the texts, and the last look.
  expect(crowded.length).toBeGreaterThan(20);
  const others = () => ["all" as const, undefined, next(8)][next(3)];
  let copies = 0;
  for (const at of crowded)
    for (let round = 0; round < 12; round++) {
      const vault = start.copy();
      vault.stop = { at, cut: round % 2 ? next(8) : undefined, others };
      const { result, after } = written(vault, wish);
      await result;
      const left = again(vault);
      copies += Number(left.find(`${WORK}/journal.tmp`) !== undefined && left.find(`${WORK}/journal.json`) === undefined);
      const recovery = await recovered(left);
      expect({ at, round, ...(recovery ?? CLEAN) }).toEqual({ at, round, ...CLEAN });
      const files = left.files();
      expect({ at, round, files }).toEqual({ at, round, files: files["a.md"] === before["a.md"] ? before : after });
      expect((await written(left, { create: { "last.md": "" } }).result).kind).toBe("written");
      noWork(left);
    }
  expect(copies).toBeGreaterThan(50);
});

test("the way back waits for the calls that still run after an error", async () => {
  const vault = new Vault(OLD);
  const create = vault.create.bind(vault);
  let running = 0;
  vault.create = async (path, content) => {
    if (plain(path).endsWith(".old") && !running) {
      running++;
      for (let turn = 0; turn < 500; turn++) await undefined;
      running--;
    } else if (plain(path).endsWith(".new")) throw new Error("the disk is full");
    return create(path, content);
  };
  const { result } = written(vault, everything());
  expect(await result).toMatchObject({ kind: "refused", reason: { message: "the disk is full" } });
  expect(running).toBe(0);
  expect(vault.files()).toEqual(sorted(OLD));
  noWork(vault);
});

test("a caller hears how far a write and a recovery are, and cannot break them", async () => {
  const silent = new Vault(OLD);
  expect((await written(silent, everything()).result).kind).toBe("written");
  for (const answer of [() => undefined, () => Promise.reject(new Error("no window")), () => raise("no window")]) {
    const heard: number[][] = [];
    const progress = (done: number, total: number) => (heard.push([done, total]), answer());
    const vault = new Vault(OLD);
    const { change, after } = wished(vault.files(), everything());
    let steps = 0;
    vault.before = (call, _, path) => {
      if (plain(path).endsWith(".start")) steps++;
      if (path === "New/In/new.md") vault.stop = { at: call };
    };
    // The app stops at a new note.
    await new VaultWriter(vault, DEVICE, { progress }).write(change, vault.state());
    const total = heard[0]![1]!;
    expect(total).toBeGreaterThan(15);
    expect(heard).toEqual(Array.from({ length: steps }, (_, done) => [done, total]));

    const next = again(vault);
    heard.length = 0;
    const writer = new VaultWriter(next, DEVICE, { progress });
    const { recovery } = (await writer.look())!;
    // A look says nothing.
    expect(heard).toEqual([]);
    expect(await writer.recover(recovery!, copying({}))).toMatchObject({ kind: "recovered" });
    expect(heard).toEqual(Array.from({ length: steps + 1 }, (_, done) => [done, steps]));
    expect(next.files()).toEqual(sorted(OLD));
    heard.length = 0;
    expect(await writer.write(change, next.state())).toEqual({ kind: "written" });
    expect(heard).toEqual(Array.from({ length: total + 1 }, (_, done) => [done, total]));
    expect(next.files()).toEqual(after);
  }
});

test("the recovery can stop at each call and in each text, also twice", async () => {
  const before = sorted(OLD);
  const { next } = random(1);
  let stops = 0;
  for (const disk of ["a phone that ignores case", "a desktop"] as const) {
    let number = 0;
    await eachStop(disk, everything, async (left) => {
      // Each kind of place comes in several stops, so a part of them is enough.
      if (number++ % 35 || !left.find(`${WORK}/journal.json`)) return;
      const whole = left.copy();
      await recovered(whole);
      for (let at = 0; at < whole.calls; at++)
        for (const cut of whole.written[at]! > 1 ? [undefined, whole.written[at]! >> 1] : [undefined]) {
          const vault = left.copy();
          vault.stop = { at, cut };
          await recovered(vault).catch(() => undefined);
          const second = again(vault);
          second.stop = { at: next(whole.calls), cut: next(2) ? next(8) : undefined };
          await recovered(second).catch(() => undefined);
          const third = again(second);
          const { half: _, ...rest } = (await recovered(third)) ?? CLEAN;
          // What a recovery did itself is no edit of a person.
          expect({ at, cut, second: second.stop, rest }).toEqual({ at, cut, second: second.stop, rest: { edited: [], taken: [], missing: [], lost: [] } });
          expect({ at, cut, second: second.stop, files: third.files() }).toEqual({ at, cut, second: second.stop, files: before });
          stops++;
        }
    });
  }
  expect(stops).toBeGreaterThan(400);
});

test.each(disks)("each call can fail on %s, before or after it did its work, and all is old or all is new", async (disk) => {
  const start = new Vault(OLD, DISKS[disk]);
  const wish = everything(start.options.ignoresCase);
  const [before, kinds] = [sorted(OLD), new Set<string>()];
  for (const done of [false, true])
    for (let at = 0; ; at++) {
      const vault = start.copy();
      vault.failure = { at, done };
      const { result, after } = written(vault, wish);
      const { kind, ...rest } = await result;
      kinds.add(kind);
      // One failure never keeps the files from going back.
      expect({ at, done, kind }).not.toMatchObject({ kind: "interrupted" });
      if (kind === "refused") expect(rest).not.toHaveProperty("recovery");
      expect({ at, done, files: vault.files() }).toEqual({ at, done, files: kind === "written" ? after : before });
      const calls = vault.calls;
      vault.failure = undefined;
      // A lock that could not be given back is no write of anybody.
      expect(await recovered(vault)).toBeOneOf([undefined, CLEAN]);
      if (at >= calls) break;
    }
  expect([...kinds].sort()).toEqual(["refused", "written"]);
});

const acts: Record<string, (vault: Vault, path: string) => void> = {
  edits: (vault, path) => vault.put(path, PERSON),
  shortens: (vault, path) => vault.put(path, vault.get(path)!.slice(0, -1)),
  deletes: (vault, path) => vault.drop(path),
  moves: (vault, path) => vault.carry(path, "Mine/moved.txt"),
};

/** Recover as a person does, who moves an own file away when it has a place that a file needs. Then nothing may be lost. */
async function afterPerson(vault: Vault, act: string, path: string, at: unknown): Promise<string> {
  const [then, texts] = [vault.files(), new Set(Object.values(vault.files()))];
  const copies: Copies = {};
  const writer = new VaultWriter(vault, DEVICE);
  let found = await writer.look();
  if (!found) return "complete";
  const shown = JSON.stringify(vault.files());
  if (found.recovery!.taken.length) {
    expect(await writer.recover(found.recovery!, copying(copies))).toMatchObject({ kind: "look" });
    // Nothing goes back before the place is free.
    expect(JSON.stringify(vault.files())).toBe(shown);
    free(vault, found.recovery!);
    found = await writer.look();
  }
  const result = await writer.recover(found!.recovery!, copying(copies));
  if (result.kind !== "recovered") throw new Error(JSON.stringify({ at, act, path, result }));
  const files = vault.files();
  const { missing, edited, half } = result.recovery;
  const wrong = Object.keys(OLD).filter((old) => files[old] !== OLD[old] && !missing.includes(old));
  // A file that the write did not reach stays as the person left it, and so does an edit in one that only moved.
  // The recovery sees a folder in another case as one thing, so it does not name what a person took out of it.
  const home = path.replace(/^P\/(?:Launch|typedmark-move-\d+)\//u, "P/launch/");
  const kept = wrong.filter((old) => (act === "edits" || act === "shortens" ? files[old] !== then[path] : old !== home || old in files));
  expect({ at, act, path, kept }).toEqual({ at, act, path, kept: [] });
  // The text of the person is in the collection, or in a copy that is named, or it was the start of the text that was written at the stop.
  const [text, all] = [then[path], [...Object.values(files), ...Object.values(copies)]];
  if (text !== undefined && act !== "deletes" && !all.includes(text) && !half.some((one) => one.path === path))
    throw new Error(JSON.stringify({ at, act, path, text, files, copies }));
  expect(edited.map((one) => one.path).sort()).toEqual(Object.keys(copies).sort());
  // Nothing new comes from nowhere.
  for (const content of Object.values(files)) if (!texts.has(content) && !Object.values(OLD).includes(content)) throw new Error(content);
  noWork(vault);
  return missing.length ? "missing" : edited.length ? "edited" : "back";
}

test.each(["a phone that ignores case", "a phone"] as const)("what a person does before the recovery is not lost on %s", async (disk) => {
  const seen = new Map<string, number>();
  const { next } = random(2);
  await eachStop(disk, everything, async (left, stop, after) => {
    if (!left.find(`${WORK}/journal.json`)) return;
    const present = Object.keys(left.files());
    const places = [...new Set([...Object.keys(OLD), ...Object.keys(after)])].filter((path) => left.find(path) === undefined);
    const all = [...present.flatMap((path) => Object.keys(acts).map((act) => [act, path] as const)), ...places.map((path) => ["creates", path] as const)];
    for (const [act, path] of all) {
      if (act !== "creates" && next(6)) continue;
      const vault = left.copy();
      if (act === "creates") vault.put(path, PERSON);
      else acts[act]!(vault, path);
      const end = `${act}: ${await afterPerson(vault, act, path, stop)}`;
      seen.set(end, (seen.get(end) ?? 0) + 1);
    }
  });
  for (const end of [
    "edits: edited",
    "edits: back",
    "shortens: edited",
    "deletes: back",
    "deletes: missing",
    "moves: missing",
    "creates: back",
    "creates: edited",
  ])
    expect({ end, times: seen.get(end) ?? 0 }).not.toEqual({ end, times: 0 });
});

test.each(["a phone that ignores case", "a phone"] as const)("what another program saves during the write is not lost on %s", async (disk) => {
  const start = new Vault(OLD, DISKS[disk]);
  const wish = everything(start.options.ignoresCase);
  const whole = start.copy();
  const asked: string[] = [];
  whole.before = (_, __, path) => void asked.push(path);
  const { result, after } = written(whole, wish);
  await result;
  const kinds = new Map<string, number>();
  const { next } = random(3);
  for (let at = 0; at < whole.calls; at++)
    for (const path of new Set([...Object.keys(OLD), ...Object.keys(after)])) {
      // Always at the last moment before a call for this file.
      if (asked[at] !== path && next(4)) continue;
      const vault = start.copy();
      vault.before = (call) => void (call === at && vault.put(path, PERSON));
      const { result, writer } = written(vault, wish);
      const end = await result;
      vault.before = undefined;
      kinds.set(end.kind, (kinds.get(end.kind) ?? 0) + 1);
      const copies: Copies = {};
      if (end.kind === "changed") {
        expect(end.paths.map((changed) => vault.get(changed))).toEqual([PERSON]);
        // Nobody else can write before the person decides.
        expect(await writer.write(wished(vault.files(), {}).change, vault.state())).toMatchObject({ kind: "refused" });
        if (at % 2) expect(await writer.keep()).toEqual({ kind: "written" });
        else await recovered(vault, copies);
      } else if (end.kind === "interrupted") {
        const found = (await writer.look())!;
        expect(found.recovery!).toEqual(end.recovery!);
        if (found.recovery!.taken.length) free(vault, found.recovery!);
        await recovered(vault, copies);
      }
      expect({ at, path, texts: [...Object.values(vault.files()), ...Object.values(copies)] }).toMatchObject({ texts: expect.arrayContaining([PERSON]) });
      if (end.kind === "refused") expect({ at, path, files: vault.files() }).toEqual({ at, path, files: sorted({ ...OLD, ...own(vault) }) });
      expect(await new VaultWriter(vault, DEVICE).look()).toBeUndefined();
    }
  for (const kind of ["written", "refused", "changed", "interrupted"]) expect(kinds.get(kind)).toBeGreaterThan(5);
});
/** The files with the text of the person. */
const own = (vault: Vault) => Object.fromEntries(Object.entries(vault.files()).filter(([, text]) => text === PERSON));

test("what another program saves during a recovery is not lost", async () => {
  const { next, pick } = random(4);
  let [saved, refused] = [0, 0];
  await eachStop("a phone that ignores case", everything, async (left) => {
    if (!left.find(`${WORK}/journal.json`)) return;
    const whole = left.copy();
    await recovered(whole);
    for (let count = 0; count < 7; count++) {
      const vault = left.copy();
      const at = next(whole.calls);
      let path = "";
      vault.before = (call) => {
        if (call !== at) return;
        path = pick([...Object.keys(vault.files()), ...Object.keys(OLD)]);
        vault.put(path, PERSON);
      };
      const copies: Copies = {};
      const writer = new VaultWriter(vault, DEVICE);
      // With nothing to put back, the look ends the write.
      const recover = async () => {
        const found = await writer.look();
        return found ? writer.recover(found.recovery!, copying(copies)) : { kind: "recovered" };
      };
      let result = await recover();
      vault.before = undefined;
      if (!path) continue;
      saved++;
      for (let tries = 0; result.kind !== "recovered"; tries++) {
        if (tries === 3) throw new Error(JSON.stringify({ at, path, result }));
        refused++;
        const taken = (await writer.look())?.recovery;
        if (taken?.taken.length) free(vault, taken);
        result = await recover();
      }
      const files = vault.files();
      expect({ at, path, texts: [...Object.values(files), ...Object.values(copies)] }).toMatchObject({ texts: expect.arrayContaining([PERSON]) });
      const wrong = Object.keys(OLD).filter((old) => files[old] !== OLD[old] && files[old] !== PERSON);
      expect({ at, path, wrong }).toEqual({ at, path, wrong: [] });
    }
  });
  expect(saved).toBeGreaterThan(500);
  expect(refused).toBeGreaterThan(50);
});

test("a person keeps a write whose note has another text, or goes back with a copy of it", async () => {
  const start = async () => {
    const vault = new Vault(OLD);
    // A plugin writes a time into each changed note.
    vault.before = (_, name, path) => void (name === "create" && path === "New/In/new.md" && vault.put("a.md", `${vault.get("a.md")} at ten`));
    const { result, writer, after } = written(vault, everything());
    expect(await result).toEqual({ kind: "changed", paths: ["a.md"] });
    vault.before = undefined;
    return { vault, writer, after };
  };
  const kept = await start();
  expect(await kept.writer.keep()).toEqual({ kind: "written" });
  expect(kept.vault.files()).toEqual(sorted({ ...kept.after, "a.md": "\u00e0 bient\u00f4t, et \u00e0 demain at ten" }));
  noWork(kept.vault);
  expect(kept.writer.keep()).rejects.toThrow("No write waits");

  const back = await start();
  const copies: Copies = {};
  const { recovery } = (await back.writer.look())!;
  expect(recovery!.edited.map(({ path }) => path)).toEqual(["a.md"]);
  // The person has to see what is copied away.
  expect(await back.writer.recover(CLEAN, copying(copies))).toEqual({ kind: "look", recovery: recovery! });
  expect(await back.writer.recover(recovery!, copying(copies))).toEqual({
    kind: "recovered",
    recovery: recovery!,
    copies: [{ path: "a.md", copy: "copy of a.md" }],
  });
  expect(copies).toEqual({ "a.md": "\u00e0 bient\u00f4t, et \u00e0 demain at ten" });
  expect(back.vault.files()).toEqual(sorted(OLD));
  noWork(back.vault);

  // The app was ended while the question was there. A copy that fails changes nothing.
  const ended = await start();
  const next = new VaultWriter(ended.vault, DEVICE);
  const found = (await next.look())!;
  const failing = async () => {
    throw new Error("no space");
  };
  expect(await next.recover(found.recovery!, failing)).toMatchObject({ kind: "refused", reason: { message: "no space" } });
  expect(ended.vault.get("a.md")).toEndWith("at ten");
  await recovered(ended.vault, copies);
  expect(ended.vault.files()).toEqual(sorted(OLD));
});

test("a write does not start when the collection is not as the plan read it", async () => {
  const refused = async (act: (vault: Vault) => void, message: string, wish = everything()) => {
    const vault = new Vault(OLD);
    const { change } = wished(OLD, wish);
    const state = vault.state();
    act(vault);
    const before = vault.files();
    const result = await new VaultWriter(vault, DEVICE).write(change, state);
    expect(result).toMatchObject({ kind: "refused", reason: { rule_id: "ER-14", message: expect.stringContaining(message) } });
    expect(vault.files()).toEqual(before);
    noWork(vault);
  };
  await refused((vault) => vault.put("a.md", "2"), "The collection changed after the plan: a.md");
  await refused((vault) => vault.put("b.md", "2"), "changed after the plan: b.md");
  await refused((vault) => vault.put("z.md", "2"), "changed after the plan: z.md");
  await refused((vault) => vault.put(".typedmark/schemas/t.md", "2"), "changed after the plan: .typedmark/schemas/t.md");
  await refused((vault) => vault.put("typedmark.md", "2"), "typedmark.md");
  await refused((vault) => vault.drop("H/one.png"), "changed after the plan: H/one.png");
  // The state does not know a file that the collection excludes.
  await refused((vault) => vault.put("x.own.md", ""), "x.own.md is taken; nothing was written", { create: { "x.own.md": "2" } });
  // Nobody lists this folder, so the step itself finds the file.
  await refused(() => undefined, "Private/x.md is taken", { create: { "Private/x.md": "2" } });
  await refused((vault) => vault.put("H/typedmark.md", ""), "changed after the plan");
  await refused(() => undefined, "a normal space for the no-break space in no\u00a0break.md", { create: { "no\u00a0break.md": "2" } });
  await refused(() => undefined, "a normal space", { edit: { "no\u202fbreak.md": "2" } } as Wish);
});

test("with the time and the size of each note, only the notes of the plan are read again", async () => {
  const seenIn = async (vault: Vault) => new Map(await Promise.all(Object.keys(vault.files()).map(async (path) => [path, (await vault.stat(path))!] as const)));
  const reads = (vault: Vault) => {
    const paths: string[] = [];
    vault.before = (_, name, path) => void (name === "read" && !path.startsWith(WORK) && paths.push(path));
    return paths;
  };
  const vault = new Vault(OLD);
  const seen = await seenIn(vault);
  const paths = reads(vault);
  expect(await written(vault, { edit: { "a.md": "2" } }, seen).result).toEqual({ kind: "written" });
  expect([...new Set(paths)].sort()).toEqual([".typedmark/schemas/t.md", "a.md", "typedmark.md"]);
  // The state is older than the change of a note that the plan does not write.
  const { change } = wished(vault.files(), { edit: { "a.md": "3" } });
  const state = vault.state();
  vault.put("b.md", "other");
  expect(await new VaultWriter(vault, DEVICE).write(change, state, await seenIn(new Vault(OLD)))).toMatchObject({ kind: "refused" });
  // Another time with the same text is no change.
  const same = vault.copy();
  const [times, before] = [await seenIn(same), same.state()];
  same.put("b.md", "other");
  expect(await new VaultWriter(same, DEVICE).write(change, before, times)).toEqual({ kind: "written" });
});

test("a note about TypedMark does not stop a write", async () => {
  const about = "---\ntitle: TypedMark\n---\nspecification_version: 0.4.0\n";
  const inner = "---\nspecification_version: 0.4.0\n---\n";
  const configuration = "---\nname: x\nexclude_paths: [Out/TypedMark.md]\n---\n";
  for (const disk of disks)
    for (const content of [about, "", inner])
      for (const isKnown of [false, true]) {
        const vault = new Vault(
          {
            "typedmark.md": configuration,
            "a.md": "1",
            "Other/TypedMark.md": content,
            "Other/b.md": "1",
            "Out/TypedMark.md": content,
            "Up/TypedMark.MD": content,
          },
          DISKS[disk],
        );
        const seen = isKnown
          ? new Map(await Promise.all(Object.keys(vault.files()).map(async (path) => [path, (await vault.stat(path))!] as const)))
          : undefined;
        expect(await written(vault, { edit: { "a.md": "2" } }, seen).result).toEqual({ kind: "written" });
      }
});

test("one operation runs after the other", async () => {
  const vault = new Vault(OLD);
  const writer = new VaultWriter(vault, DEVICE);
  const first = writer.write(wished(OLD, { edit: { "a.md": "2" } }).change, vault.state());
  // Its state is from before the first one.
  const second = writer.write(wished(OLD, { edit: { "b.md": "2" } }).change, vault.state());
  const look = writer.look();
  expect(await first).toEqual({ kind: "written" });
  expect(await second).toMatchObject({ kind: "refused", reason: { message: expect.stringContaining("changed after the plan: a.md") } });
  expect(await look).toBeUndefined();
  noWork(vault);
});

test("a lock of somebody else is left alone", async () => {
  const other = async (writer: string | undefined, message: string) => {
    const vault = new Vault(OLD);
    // A command gives no token.
    vault.put(`${WORK}/0.old`, "text");
    if (writer !== undefined) vault.put(`${WORK}/writer`, writer);
    const own = new VaultWriter(vault, DEVICE);
    const before = [...vault.items.keys()];
    for (const answer of [await own.look(), await own.recover(CLEAN, copying({})), await written(vault, { edit: { "a.md": "2" } }).result])
      expect(answer).toMatchObject({ reason: { message: expect.stringContaining(message) } });
    expect(await own.look()).not.toHaveProperty("recovery");
    expect([...vault.items.keys()]).toEqual(before);
  };
  await other(JSON.stringify({ device: "Tablet", id: "tablet-2" }), "Another device writes: Tablet");
  await other(JSON.stringify({ pid: 7, host: "desk", platform: "win32" }), "Process 7 of desk writes; wait for it");
  await other(JSON.stringify({ done: true }), "update <collection> --recover");
  await other("{", "update <collection> --recover");
  await other(undefined, "update <collection> --recover");
});

test("a journal that nobody can read, or that a newer version wrote, stops the recovery with a reason", async () => {
  const vault = new Vault(OLD);
  vault.stop = { at: 100 };
  await written(vault, everything()).result;
  for (const [journal, message] of [
    ["{", "cannot be read, so nothing was restored"],
    ["null", "cannot be read, so nothing was restored. To end this without a recovery, put the old texts back yourself"],
    [JSON.stringify({ form: 3 }), "Another version of TypedMark wrote"],
    [JSON.stringify({ form: 2 }), "cannot be read"],
    [JSON.stringify({ form: 2, token: "0123456789ab", steps: [{}] }), "cannot be read"],
    [JSON.stringify({ form: 2, token: "0123456789ab", steps: [{ kind: "text", path: 5, before: "", after: "" }] }), "cannot be read"],
    [JSON.stringify({ form: 2, token: "0123456789ab", steps: [{ kind: "move", path: "a.md" }] }), "cannot be read"],
    [JSON.stringify({ entries: [] }), "cannot be read"],
  ] as const) {
    const left = vault.copy();
    left.put(`${WORK}/journal.json`, journal);
    const before = left.files();
    const writer = new VaultWriter(left, DEVICE);
    expect(await writer.look()).toEqual({ reason: { rule_id: "ER-14", message: expect.stringContaining(message) } });
    expect(await writer.recover(CLEAN, copying({}))).toMatchObject({ kind: "refused", reason: { message: expect.stringContaining(message) } });
    expect(left.files()).toEqual(before);
    expect(work(left, "0.start")).toBeDefined();
  }
});

test("a copy that a power loss cut does not block the other files", async () => {
  const vault = new Vault(OLD);
  // Step 0 is the move, and step 1 the text of `a`.
  vault.before = (call, _, path) => void (plain(path) === `${WORK}/2.start` && (vault.stop = { at: call }));
  await written(vault, { edit: { "a.md": "2", "b.md": "2" }, move: [["c.md", "z.md"]] }).result;
  const left = again(vault);
  const old = work(left, "1.old")!;
  expect(left.get(old)).toBe(OLD["a.md"]!);
  left.put(old, "");
  const recovery = await recovered(left);
  expect(recovery).toEqual({ ...CLEAN, lost: ["a.md"] });
  expect(left.files()).toEqual(sorted({ ...OLD, "a.md": "2" }));
});

test("of two recoveries, only one goes on, and a write that somebody took back is not kept", async () => {
  const start = async () => {
    const vault = new Vault(OLD);
    vault.before = (_, name, path) => void (name === "create" && path === "New/In/new.md" && vault.put("a.md", PERSON));
    const { result, writer } = written(vault, everything());
    expect((await result).kind).toBe("changed");
    vault.before = undefined;
    return { vault, writer };
  };
  const { vault, writer } = await start();
  await recovered(vault);
  // The command on the same machine did the recovery while the person looked at the question.
  expect(await writer.keep()).toMatchObject({ kind: "refused", reason: { message: expect.stringContaining("A recovery came first") } });
  expect(vault.files()).toEqual(sorted(OLD));

  // Two apps with one name, one call after the other in turns.
  const both = (await start()).vault;
  const { recovery } = (await new VaultWriter(both, DEVICE).look())!;
  const results = await Promise.all([1, 2].map(() => new VaultWriter(both, DEVICE).recover(recovery!, copying({}))));
  expect(results.map(({ kind }) => kind).sort()).toEqual(["recovered", "refused"]);
  expect(both.files()).toEqual(sorted(OLD));
});
