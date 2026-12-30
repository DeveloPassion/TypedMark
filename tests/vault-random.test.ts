import { expect, test } from "bun:test";
import { WORK } from "../src/paths";
import { VaultWriter } from "../src/vault-write";
import { again, type Copies, DEVICE, DISKS, free, noWork, PERSON, random, recovered, sorted, Vault, type Wish, written } from "./vault-fixture";

const FOLDERS = ["", "A/", "B/C/", "B/"];
const NEW_FOLDERS = ["N/", "N/M/", "A/O/"];
const NAMES = ["a", "b", "c", "\u00e9", "Stra\u00dfe"];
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
      const { recovery } = (await new VaultWriter(vault, DEVICE).look())!;
      if (recovery!.taken.length) free(vault, recovery!);
      const { missing } = (await recovered(vault, copies))!;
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
