import { expect, test } from "bun:test";
import type { Change } from "../src/change";
import { WORK } from "../src/paths";
import { type InterruptedFile, VaultWriter } from "../src/vault-write";
import { again, bytes, copying, DEVICE, DISKS, expectFiles, free, PERSON, recovered, Vault, type Wish, withoutWaits, written } from "./vault-fixture";

withoutWaits();

const START = { "typedmark.md": "---\nname: x\n---\n", "A.md": "a", "B.md": "b links to A", "C.md": "c links to A", "Old.md": "old" };
const look = async (vault: Vault) => (await new VaultWriter(vault, DEVICE).look())?.files;
/** The disk after a write that ended before one of its calls: the first one for which `when` is true. */
async function stoppedAt(files: Record<string, string>, wish: Wish, when: (name: string, path: string, call: number) => boolean, disk = {}): Promise<Vault> {
  const vault = new Vault(files, disk);
  vault.before = (call, name, path) => {
    if (!vault.stop && when(name, path, call)) vault.stop = { at: call };
  };
  await written(vault, wish).result;
  return again(vault);
}
/** The names of the marks without the token of the write. */
const marks = (vault: Vault) => [...vault.items.keys()].filter((path) => path.startsWith(`${WORK}/`) && path.endsWith(".start")).sort();

test("an interrupted write names each file that goes back, with its place now, and each new one that goes away", async () => {
  const wish: Wish = {
    move: [["A.md", "N/Z.md", "a renamed"]],
    remove: ["Old.md"],
    edit: { "B.md": "b links to Z", "C.md": "c links to Z" },
    create: { "New.md": "new" },
  };
  const all: InterruptedFile[] = [
    { path: "A.md", now: "N/Z.md" },
    { path: "B.md" },
    { path: "C.md" },
    { path: "New.md", created: true },
    // It waits in the folder of the write.
    { path: "Old.md" },
  ];
  // The write came to the new note, and not to its end.
  const end = await stoppedAt(START, wish, (name, path) => name === "move" && path === `${WORK}/journal.json`);
  expect(await look(end)).toEqual(all);
  // It did not come to C and to the new note.
  const middle = await stoppedAt(START, wish, (name, path) => name === "replace" && path === "C.md");
  expect(await look(middle)).toEqual(all.filter(({ path }) => !["C.md", "New.md"].includes(path)));
  // A person removed the renamed note: it comes back at its old place, and it has none now.
  end.drop("N/Z.md");
  expect(await look(end)).toEqual(all.map(({ now: _, ...file }) => file));
  // A person put the old text of B back.
  middle.put("B.md", START["B.md"]);
  expect(await look(middle)).toEqual([{ path: "A.md", now: "N/Z.md" }, { path: "Old.md" }]);
  await recovered(middle);
  expect(middle.files()).toEqual(START);
  expect(await look(middle)).toBeUndefined();
});

test("a note that made room for a new one is in the list beside it, and a circle of names is no other file", async () => {
  const wish: Wish = {
    move: [
      ["A.md", "Z.md"],
      ["B.md", "C.md"],
      ["C.md", "B.md"],
    ],
    create: { "A.md": "another a" },
  };
  const end = await stoppedAt(START, wish, (name, path) => name === "move" && path === `${WORK}/journal.json`);
  const files = await look(end);
  expect(files).toHaveLength(4);
  expect(files).toEqual(
    expect.arrayContaining([
      { path: "A.md", created: true },
      { path: "A.md", now: "Z.md" },
      { path: "B.md", now: "C.md" },
      { path: "C.md", now: "B.md" },
    ]),
  );
  await recovered(end);
  expect(end.files()).toEqual(START);
});

test("a folder that gets another name is one entry, and a changed file in it has its own", async () => {
  const files = { ...START, ".typedmark/schemas/t.md": "type" };
  const vault = new Vault(files);
  const change: Change = {
    files: [{ path: "typedmark.md", content: bytes("---\nname: y\n---\n"), before: bytes(START["typedmark.md"]) }],
    removed: [],
    moves: [],
    carried: [],
    recased: [],
    folders: [{ from: ".typedmark", to: "Types" }],
  };
  vault.before = (call, name, path) => {
    if (name === "move" && path === `${WORK}/journal.json`) vault.stop = { at: call };
  };
  await new VaultWriter(vault, DEVICE).write(change, vault.state());
  const next = again(vault);
  expect(await look(next)).toEqual([{ path: ".typedmark", now: "Types", folder: true }, { path: "typedmark.md" }]);
  await recovered(next);
  expect(next.files()).toEqual(files);
});

test("a rename that did not happen is not in the list, although a person emptied the next note", async () => {
  const wish: Wish = { move: [["A.md", "Z.md", "a renamed"]], edit: { "B.md": "b links to Z" } };
  // The mark of the move is there, and the move is not.
  const vault = await stoppedAt(START, wish, (name, path) => name === "move" && path === "A.md");
  expect(vault.files()).toEqual(START);
  // An empty text is the start of each text, so the next step counts as the one of the stop.
  vault.put("B.md", "");
  expect(await look(vault)).toEqual([{ path: "B.md" }]);
  await recovered(vault);
  expect(vault.files()).toEqual(START);
});

test("a write that is complete, or that waits for an answer, says so in its list", async () => {
  const wish: Wish = { edit: { "B.md": "b2" }, create: { "New.md": "new" } };
  const complete = await stoppedAt(START, wish, (name, path) => name === "remove" && path.startsWith(`${WORK}/`));
  expect(complete.find(`${WORK}/complete`)).toBeDefined();
  // Only its folder is left, so nothing goes back.
  expect((await look(complete)) ?? []).toEqual([]);

  const vault = new Vault(START);
  vault.before = (call, name, path) => {
    // Another program saves the first note when the write is at the last one.
    if (name === "create" && path === "New.md") vault.put("B.md", PERSON);
  };
  const { result, writer } = written(vault, wish);
  expect(await result).toEqual({ kind: "changed", paths: ["B.md"] });
  expect(await writer.look()).toMatchObject({ waits: true, files: [{ path: "B.md" }, { path: "New.md", created: true }] });
});

test("the list is what goes back at each stop, with lost marks, and after what a person did", async () => {
  const wishes: Wish[] = [
    { move: [["A.md", "Z.md", "a renamed"]], edit: { "B.md": "b links to Z", "C.md": "c links to Z" } },
    { edit: { "B.md": "b links to New" }, create: { "New.md": "new one" } },
    {
      move: [
        ["A.md", "B.md"],
        ["B.md", "A.md", "b with a"],
      ],
      remove: ["Old.md"],
      create: { "N/New.md": "new one" },
    },
  ];
  const seen = { compared: 0, waited: 0, taken: 0 };
  for (const [number, wish] of wishes.entries())
    for (const disk of [DISKS["a phone that ignores case"], DISKS["a desktop"]]) {
      const whole = new Vault(START, disk);
      await written(whole, wish).result;
      for (let at = number % 2; at < whole.calls; at += 2) {
        const stopped = await stoppedAt(START, wish, (_name, _path, call) => call === at, disk);
        if (!stopped.find(`${WORK}/journal.json`)) continue;
        const last = marks(stopped).at(-1);
        for (const lost of last ? [undefined, last] : [undefined])
          for (const path of ["A.md", "B.md", "Z.md", "New.md", "Old.md"])
            for (const own of [PERSON, "", undefined, START[path as keyof typeof START]]) {
              const vault = again(stopped);
              if (lost) vault.drop(lost);
              if (own !== undefined) vault.put(path, own);
              else if (vault.get(path) === undefined) continue;
              else vault.drop(path);
              const found = await new VaultWriter(vault, DEVICE).look();
              if (!found?.recovery) continue;
              const { taken } = found.recovery;
              if (taken.length) {
                seen.taken++;
                if (own !== PERSON) continue;
                // The place is free again, and what goes back now is what the list had. At the stop, only the places can tell whether a note moved.
                free(vault, found.recovery);
                const next = await new VaultWriter(vault, DEVICE).look();
                if (next?.recovery?.taken.length) continue;
                const unclear = ({ path, now }: InterruptedFile) => [path, now!].every((place) => taken.includes(place));
                const files = next?.files ?? [];
                const about = [number, at, lost, path];
                expect({ about, files: found.files!.filter((file) => !unclear(file)) }).toEqual({ about, files: files.filter((file) => !unclear(file)) });
                expect(files).toEqual(expect.arrayContaining(found.files!));
                seen.waited++;
              }
              const before = vault.files();
              const again_ = (await new VaultWriter(vault, DEVICE).look()) ?? found;
              const result = await new VaultWriter(vault, DEVICE).recover(again_.recovery!, copying({}));
              if (result.kind !== "recovered") continue;
              expectFiles(vault, before, again_.files);
              seen.compared++;
            }
      }
    }
  expect(seen.compared).toBeGreaterThan(400);
  expect(seen.waited).toBeGreaterThan(5);
});
