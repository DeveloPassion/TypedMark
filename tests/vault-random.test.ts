import { expect, test } from "bun:test";
import { WORK } from "../src/paths";
import { VaultWriter } from "../src/vault-write";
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
  random,
  recovered,
  sorted,
  Vault,
  type Wish,
  written,
  withoutWaits,
} from "./vault-fixture";

withoutWaits();

const FOLDERS = ["", "A/", "B/C/", "B/"];
const NEW_FOLDERS = ["N/", "N/M/", "A/O/"];
const NAMES = ["a", "b", "c", "\u00e9", "Stra\u00dfe", "STRA\u1e9eE"];
const TEXTS = ["", "1", "12", "123", "\u00e9\u00e8", "\u00e9", "one line\nand \ud83d\ude42 another one", "one line\nand"];

/** Files, and a change that a plan could have: each target is free under every case, or its file leaves. */
function invented({ next, pick }: ReturnType<typeof random>, ignoresCase: boolean) {
  const key = (path: string) => path.toLowerCase();
  const files: Record<string, string> = { "typedmark.md": "---\nname: x\n---\n", ".typedmark/schemas/t.md": "s" };
  const old = new Set(Object.keys(files));
  const variant = (name: string) => (next(4) ? name : name.toUpperCase());
  const put = (path: string, text: string) => {
    if (!old.has(key(path))) files[path] = text;
    old.add(key(path));
  };
  for (let count = 4 + next(10); count > 0; count--) put(`${pick(FOLDERS)}${variant(pick(NAMES))}${next(3) ? ".md" : ".png"}`, pick(TEXTS));
  const recases = next(4) === 0;
  if (recases) for (const name of ["low/n.md", "low/p.png", "low/in/q.md"]) put(`Q/${name}`, pick(TEXTS));

  const wish: Required<Wish> = { edit: {}, create: {}, move: [], carry: [], remove: [], recase: [] };
  const taken = new Set(old);
  const paths = Object.keys(files).filter((path) => !path.startsWith(".") && path !== "typedmark.md");
  const moving = paths.filter((path) => path.startsWith("Q/") || next(2));
  for (const path of moving) taken.delete(key(path));
  const free = moving.filter((path) => !path.startsWith("Q/"));
  const place = (path: string): string => {
    const end = path.slice(path.lastIndexOf("."));
    for (;;) {
      // The place of another file that moves gives chains and circles.
      const target =
        next(3) && free.length
          ? pick(free).replace(/\.\w+$/u, end)
          : `${pick([...FOLDERS, ...NEW_FOLDERS])}${pick([...NAMES, "x", "y", "z", "u", "v", "w"])}${next(5) ? "" : next(99)}${end}`;
      const name = next(4) ? target : target.replace(/[^/]+$/u, (own) => own.toUpperCase().replace(/\.\w+$/u, end));
      // No plan removes a note and brings another one to exactly its place.
      if (!taken.has(key(name)) && !wish.remove.includes(name)) return name;
    }
  };
  for (const path of moving) {
    const inFolder = path.startsWith("Q/");
    if (!inFolder && path.endsWith(".md") && !taken.has(key(path)) && !next(6)) {
      wish.remove.push(path);
      continue;
    }
    const target = inFolder ? path.replace("Q/low/", "Q/Low/") : place(path);
    taken.add(key(target));
    if (target === path) {
      if (path.endsWith(".md")) wish.edit[path] = pick(TEXTS);
    } else if (path.endsWith(".md")) wish.move.push([path, target, next(2) ? files[path]! : pick(TEXTS)]);
    else wish.carry.push([path, target]);
  }
  if (recases && ignoresCase) wish.recase.push(["Q/low", "Q/Low"]);
  for (const path of paths) if (!moving.includes(path) && path.endsWith(".md") && next(2)) wish.edit[path] = pick(TEXTS);
  for (let count = next(4); count > 0; count--) {
    const path = place("new.md");
    taken.add(key(path));
    wish.create[path] = pick(TEXTS);
  }
  return { files, wish };
}

test("random changes with random stops are the old files or the new ones", async () => {
  const ends = new Map<string, number>();
  for (let seed = 0; seed < 3000; seed++) {
    const chance = random(seed);
    const { next, pick } = chance;
    const disk = pick(Object.values(DISKS));
    const { files, wish } = invented(chance, "ignoresCase" in disk);
    const start = new Vault(files, disk);
    if (seed % 3 === 0) start.decompose();
    const whole = start.copy();
    const { result, after } = written(whole, wish);
    const end = await result;
    if (end.kind !== "written") throw new Error(JSON.stringify({ seed, end, files, wish }));
    expect({ seed, files: whole.files() }).toEqual({ seed, files: after });
    noWork(whole);

    let vault = start.copy();
    const at = next(whole.calls);
    vault.stop = { at, cut: next(3) ? next(whole.written[at]! + 1) : undefined };
    await written(vault, wish).result;
    for (let count = next(4); count > 0; count--) {
      vault = again(vault);
      vault.stop = { at: next(60), cut: next(2) ? next(8) : undefined };
      await recovered(vault).catch(() => undefined);
    }
    vault = again(vault);
    const interrupted = vault.find(`${WORK}/journal.json`) !== undefined;
    const copies: Copies = {};
    const before = vault.files();
    if (interrupted && !next(3)) {
      // A person saves a text in one of the files, or makes one at a place of the change.
      const path = pick([...Object.keys(before), ...Object.keys(files), ...Object.keys(after)]);
      vault.put(path, PERSON);
      const shown = (await new VaultWriter(vault, DEVICE).look())?.recovery;
      if (shown?.taken.length) free(vault, shown);
      const missing = (await recovered(vault, copies))?.missing ?? [];
      const now = vault.files();
      expect({ seed, missing }).toEqual({ seed, missing: [] });
      if (![...Object.values(now), ...Object.values(copies)].includes(PERSON)) throw new Error(JSON.stringify({ seed, path, now, copies }));
      const wrong = Object.keys(files).filter((old) => now[old] !== files[old] && now[old] !== PERSON);
      expect({ seed, path, wrong }).toEqual({ seed, path, wrong: [] });
      ends.set("person", (ends.get("person") ?? 0) + 1);
      continue;
    }
    expect({ seed, edited: (await recovered(vault))?.edited ?? [] }).toEqual({ seed, edited: [] });
    const kind = JSON.stringify(vault.files()) === JSON.stringify(sorted(files)) ? "old" : "new";
    expect({ seed, files: vault.files() }).toEqual({ seed, files: kind === "old" ? sorted(files) : after });
    if (interrupted) expect({ seed, files: vault.files() }).toEqual({ seed, files: sorted(files) });
    ends.set(kind, (ends.get(kind) ?? 0) + 1);
  }
  for (const [kind, least] of [
    ["old", 1500],
    ["new", 50],
    ["person", 200],
  ] as const)
    expect(ends.get(kind)).toBeGreaterThan(least);
});

/** What a write and its recovery must keep, whatever a sync tool, a late call, or another writer did: each old text is there, or somebody named it. */
function kept(vault: Vault, files: Record<string, string>, named: readonly string[], at: unknown): void {
  const texts = new Set([...vault.items.values()].map(({ content }) => content && Buffer.from(content).toString()));
  for (const [path, text] of Object.entries(files))
    if (!texts.has(text) && !named.includes(path)) throw new Error(JSON.stringify({ at, path, text, now: vault.files() }));
}

test("random losses, merged folders, late calls, and second writers delete no text without a word", async () => {
  const ends = new Map<string, number>();
  const count = (kind: string) => ends.set(kind, (ends.get(kind) ?? 0) + 1);
  for (let seed = 10_000; seed < 13_000; seed++) {
    const chance = random(seed);
    const { next, pick } = chance;
    const disk = pick(Object.values(DISKS));
    const { files, wish } = invented(chance, "ignoresCase" in disk);
    const start = new Vault(files, disk);
    if (seed % 3 === 0) start.decompose();
    const whole = start.copy();
    const { after, result: ended } = written(whole, wish);
    await ended;
    const before = sorted(files);
    const vault = start.copy();
    const at = next(whole.calls);
    const kindOf = () => {
      const now = JSON.stringify(vault.files());
      return now === JSON.stringify(before) ? "old" : now === JSON.stringify(after) ? "new" : "mixed";
    };

    const mode = pick(["lost", "merged", "late", "second"] as const);
    if (mode === "late") {
      vault.failure = next(4) ? { at, late: 1 + next(60) } : { at, silent: true };
      const { failure } = vault;
      const { result, writer } = written(vault, wish);
      const { kind } = await result;
      vault.land();
      const found = await writer.look();
      if (found?.recovery?.taken.length) {
        // It came between two steps of the way back, and has a place that an earlier step needs. The person hears of it.
        expect({ seed, kind }).toEqual({ seed, kind: "interrupted" });
        count(`${mode}: taken`);
        continue;
      }
      if (found) await recovered(vault);
      count(`${mode}: ${kind}`);
      // A call that comes after the way back is the one thing that nobody sees. It writes the new text, or gives a file its new place.
      if (kind === "written" || failure.silent) expect({ seed, files: vault.files() }).toEqual({ seed, files: kind === "written" ? after : before });
      const now = vault.files();
      const wrong = Object.keys(now).filter(
        (path) => now[path] !== before[path] && now[path] !== after[path] && ![...Object.values(files), ...Object.values(after)].includes(now[path]!),
      );
      expect({ seed, failure, wrong }).toEqual({ seed, failure, wrong: [] });
      // A removed note is one that no new text replaces, so nothing may delete it.
      if (kind !== "written") kept(vault, files, [...Object.keys(wish.edit), ...wish.move.map(([from]) => from)], seed);
      continue;
    }

    if (mode === "second") {
      const turns = next(12);
      let second: Promise<string | undefined> | undefined;
      vault.before = (call) => {
        if (call === at)
          second ??= (async () => {
            const writer = new VaultWriter(vault, DEVICE);
            const found = await writer.look();
            for (let turn = 0; turn < turns; turn++) await undefined;
            return found?.recovery && (await writer.recover(found.recovery, copying({}))).kind;
          })();
      };
      const { kind } = await written(vault, wish).result;
      const other = await second;
      if (await new VaultWriter(vault, DEVICE).look()) {
        expect({ seed, kind }).not.toEqual({ seed, kind: "written" });
        await recovered(vault);
      }
      expect({ seed, kind, other, end: kindOf() }).not.toMatchObject({ end: "mixed" });
      if (kind === "written") expect({ seed, files: vault.files() }).toEqual({ seed, files: after });
      count(`${mode}: ${kind}`);
      continue;
    }

    vault.stop = { at };
    await written(vault, wish).result;
    const left = again(vault);
    const names = () => [...left.items.keys()].filter((path) => path.startsWith(`${WORK}/`));
    if (!names().length) continue;
    const isComplete = left.find(`${WORK}/complete`) !== undefined;
    const dropped: string[] = [];
    // Of two lost marks in a chain of moves, nobody can see the first one.
    const losable = () => names().filter((path) => !path.endsWith(".start") || !dropped.some((other) => other.endsWith(".start")));
    if (mode === "lost") for (let times = 1 + next(2); times > 0 && names().length > 1; times--) left.drop(dropped[dropped.push(pick(losable())) - 1]!);
    else {
      // Another device wrote in its copy of the same files, and stopped too.
      const tablet = start.copy();
      tablet.stop = { at: next(whole.calls) };
      await written(tablet, wish, undefined, { id: "tablet-2", name: "Tablet" }).result;
      for (const [path, { content }] of tablet.items)
        if (content && path.startsWith(`${WORK}/`) && !path.endsWith("/writer") && next(4)) left.put(path, content);
    }
    // With only the name of the owner left, nobody can know more.
    if (names().length === 1) continue;
    const [shown, texts] = [JSON.stringify(left.files()), names().filter((path) => /\.(?:old|gone)$/u.test(path))];
    const writer = new VaultWriter(left, DEVICE);
    const found = await writer.look();
    if (!found) {
      // With nothing to put back there is no question, and all files are of one kind.
      noWork(left);
      expect({ seed, dropped, files: left.files() }).toEqual({ seed, dropped, files: isComplete ? after : before });
      count(`${mode}: no question`);
      continue;
    }
    const result = await writer.recover(found.recovery ?? CLEAN, copying({}), true);
    if (result.kind === "refused") {
      // Nothing changed, and each old text is still in the folder.
      expect({ seed, files: JSON.stringify(left.files()), texts: names().filter((path) => /\.(?:old|gone)$/u.test(path)) }).toEqual({
        seed,
        files: shown,
        texts,
      });
      count(`${mode}: refused`);
      continue;
    }
    if (result.kind === "look") throw new Error(JSON.stringify({ seed, dropped, result }));
    expect({ seed, kind: result.kind }).toEqual({ seed, kind: isComplete ? "written" : "recovered" });
    if (result.kind === "recovered") {
      const [missing, lost] = [result.recovery.missing, result.recovery.lost].map((paths) => paths.map((path) => path.normalize("NFC"))) as [
        string[],
        string[],
      ];
      const now = left.files();
      const wrong = [...new Set([...Object.keys(files), ...Object.keys(now)])].filter(
        (path) => now[path] !== files[path] && ![...missing, ...lost].includes(path),
      );
      expect({ seed, dropped, missing, lost, wrong }).toEqual({ seed, dropped, missing, lost, wrong: [] });
      kept(left, files, [...missing, ...lost, ...Object.keys(wish.edit!)], { seed, dropped });
    }
    count(`${mode}: ${result.kind}`);
  }
  for (const kind of [
    "lost: recovered",
    "lost: refused",
    "lost: no question",
    "merged: refused",
    "late: written",
    "late: refused",
    "second: interrupted",
    "second: written",
  ])
    expect({ kind, times: ends.get(kind) ?? 0 }).not.toEqual({ kind, times: 0 });
});
