import { describe, expect, test } from "bun:test";
import { isWork, WORK } from "../src/paths";
import { type Recovery, VaultWriter } from "../src/vault-write";
import { bytes, DEVICE, random, type Stop, sorted, text, Vault, type Wish, wished } from "./vault-fixture";

const CLEAN: Recovery = { half: [], edited: [], taken: [], missing: [], lost: [] };
const DISKS = {
  "a phone that ignores case": { ignoresCase: true },
  "a phone": {},
  "a desktop that ignores case": { ignoresCase: true, desktop: true },
  "a desktop": { desktop: true },
};
type Disk = keyof typeof DISKS;
const disks = Object.keys(DISKS) as Disk[];

const OLD: Record<string, string> = {
  "typedmark.md": "---\nname: x\nexclude_paths: [Private/**]\n---\n",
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

const written = (vault: Vault, wish: Wish, seen?: Parameters<VaultWriter["write"]>[2]) => {
  const { change, after } = wished(vault.files(), wish);
  const writer = new VaultWriter(vault, DEVICE);
  return { writer, after, result: writer.write(change, vault.state(), seen) };
};
/** Nothing of a writer is left, except an empty folder where no folder can be removed. */
function noWork(vault: Vault) {
  const left = [...vault.items.keys()].filter((path) => isWork(path.split("/")[0]!));
  expect(vault.options.desktop ? left.filter((path) => path !== `${WORK}-${DEVICE.id}`) : left).toEqual([]);
  expect(vault.wrong).toEqual([]);
}
/** The app starts again. */
const again = (vault: Vault) => {
  const next = vault.copy();
  expect(vault.wrong).toEqual([]);
  return next;
};
interface Copies {
  [path: string]: string;
}
const copying = (copies: Copies) => async (path: string, content: Uint8Array) => {
  copies[path] = text(content);
  return `copy of ${path}`;
};
/** What a person does after a start: look, and let the files go back. Undefined when nothing was interrupted. */
async function recovered(vault: Vault, copies: Copies = {}): Promise<Recovery | undefined> {
  const writer = new VaultWriter(vault, DEVICE);
  const found = await writer.look();
  if (!found) return undefined;
  expect(found.recovery).toBeDefined();
  const result = await writer.recover(found.recovery!, copying(copies));
  if (result.kind !== "recovered") throw new Error(JSON.stringify(result));
  expect(result.recovery).toEqual(found.recovery!);
  return result.recovery;
}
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
