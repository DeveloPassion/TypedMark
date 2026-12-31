import { afterAll, beforeAll, expect, spyOn } from "bun:test";
import type { Change } from "../src/change";
import { MemoryFiles } from "../src/collection-files";
import { collectionState } from "../src/collection-state";
import { isWork, WORK } from "../src/paths";
import { type Device, type InterruptedFile, type Recovery, type Seen, type VaultFiles, vaultName, VaultWriter } from "../src/vault-write";

export const bytes = (text: string) => new TextEncoder().encode(text);
export const text = (content: Uint8Array) => new TextDecoder().decode(content);
export const DEVICE: Device = { id: "phone-1", name: "Pixel" };

/** The writer waits when it cannot read its lock. An app that was ended has no lock to read, so in such a file no wait takes time. */
export function withoutWaits(): void {
  let timer: { mockRestore(): void } | undefined;
  beforeAll(() => {
    const now = (run: () => void) => (queueMicrotask(run), 0);
    timer = spyOn(globalThis, "setTimeout").mockImplementation(now as unknown as typeof setTimeout);
  });
  afterAll(() => timer?.mockRestore());
}

/** The app was ended. */
export class Stopped extends Error {}
export interface Stop {
  /** The call at which the app ends. With `cut`, the bytes of a text that this call still writes. */
  at: number;
  cut?: number;
  /** What the calls do that run at the same time as this one: all, nothing, or so many bytes of a text. Without it, they do nothing. */
  others?: () => number | "all" | undefined;
}
interface Item {
  content?: Uint8Array;
  mtime: number;
}
const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const under = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);
/** A path in the work folder without the token of the write: `1.old`. */
export const plain = (path: string) => path.replace(/\.[\da-f]{12}(?=\.)/u, "");
/** How a disk compares names: letter by letter, so `\u00df` and `\u1e9e` are two. Lower case would make them one. */
export function folded(name: string): string {
  let own = foldedNames.get(name);
  if (own === undefined) {
    own = vaultName(name).replace(/./gsu, (letter) => (letter.toUpperCase().length === letter.length ? letter.toUpperCase() : letter));
    foldedNames.set(name, own);
  }
  return own;
}
const foldedNames = new Map<string, string>();

/**
 * A vault as decision 086 describes the one of Obsidian. A file has its name on the disk, and a new name is in NFC with normal
 * spaces. A phone shows each name in that form and finds it. A desktop lists the name on the disk, and finds only that one. A rename refuses a target that is there, and on a phone also the file itself in another case. A
 * text is written in place. The call for a folder takes everything in it on a phone, and always fails on a desktop.
 */
export class Vault implements VaultFiles {
  /** By the names on the disk. A folder has no content. */
  readonly items = new Map<string, Item>([["", { mtime: 0 }]]);
  readonly #names = new Map<string, Set<string>>();
  calls = 0;
  /** The calls that began, and how many of them had begun when the app ended. */
  #begun = 0;
  #flight = 0;
  /** How many calls began and did nothing yet. */
  get waiting(): number {
    return this.#begun - this.calls;
  }
  /** The bytes that each call writes. */
  readonly written: number[] = [];
  /** Folders with something in them that the writer asked to remove. Nothing may depend on what a phone does then. */
  readonly wrong: string[] = [];
  stop: Stop | undefined;
  /** One call fails, before or after it did its work, or so many calls `late`. A `silent` one says no after its work. */
  failure: { at: number; done?: boolean; late?: number; silent?: boolean } | undefined;
  /** The work of a call that failed, and the call before which it comes. */
  #late: { at: number; work: () => unknown } | undefined;
  /** Runs before a call. */
  before: ((call: number, name: string, path: string) => void) | undefined;
  #clock = 1;

  constructor(
    files: Record<string, string> = {},
    readonly options: { ignoresCase?: boolean; desktop?: boolean } = {},
  ) {
    for (const [path, content] of Object.entries(files)) this.put(path, content);
  }

  #set(path: string, item: Item): void {
    this.items.set(path, item);
    const names = this.#names.get(parentOf(path)) ?? new Set();
    this.#names.set(parentOf(path), names.add(nameOf(path)));
  }
  #delete(path: string): void {
    this.items.delete(path);
    this.#names.get(parentOf(path))?.delete(nameOf(path));
  }

  /** What a person or another program does. */
  put(path: string, content: string | Uint8Array): void {
    this.#folder(parentOf(path));
    const known = this.find(path);
    this.#set(known ?? under(this.find(parentOf(path))!, nameOf(path)), {
      content: typeof content === "string" ? bytes(content) : content,
      mtime: this.#clock++,
    });
  }
  get(path: string): string | undefined {
    const found = this.find(path);
    const content = found === undefined ? undefined : this.items.get(found)!.content;
    return content && text(content);
  }
  drop(path: string): void {
    const found = this.find(path);
    for (const other of [...this.items.keys()]) if (other === found || other.startsWith(`${found}/`)) this.#delete(other);
  }
  carry(from: string, to: string): void {
    const found = this.find(from)!;
    this.#folder(parentOf(to));
    this.#rename(found, to);
  }
  /** Each file by the name that the app shows, without the work folder. */
  files(): Record<string, string> {
    const own = [...this.items].flatMap(([path, { content }]) => (content && !isWork(path.split("/")[0]!) ? [[vaultName(path), text(content)] as const] : []));
    return Object.fromEntries(own.sort(([left], [right]) => (left < right ? -1 : 1)));
  }
  folders(): string[] {
    return [...this.items]
      .filter(([path, { content }]) => path && !content)
      .map(([path]) => path)
      .sort();
  }
  copy(): Vault {
    const other = new Vault({}, this.options);
    for (const [path, item] of this.items) if (path) other.#set(path, { ...item });
    other.#clock = this.#clock;
    return other;
  }

  /** Give the names with an accent the decomposed letters that a file from another system can have. */
  decompose(): void {
    const odd = [...this.items].filter(([path]) => path !== path.normalize("NFD"));
    for (const [path] of odd) this.#delete(path);
    for (const [path, item] of odd) this.#set(path.normalize("NFD"), item);
  }

  /** The name on the disk of what a path finds. For a person, each form of a name is the same. */
  find(path: string, exact = false): string | undefined {
    if (this.items.has(path)) return path;
    let folder = "";
    for (const name of path ? path.split("/") : []) {
      const all = this.#names.get(folder);
      const names = all?.has(name) ? [] : [...(all ?? [])];
      const found =
        (all?.has(name) ? name : undefined) ??
        (exact ? undefined : names.find((other) => vaultName(other) === vaultName(name))) ??
        (this.options.ignoresCase ? names.find((other) => (exact ? this.#folded(other) === this.#folded(name) : folded(other) === folded(name))) : undefined);
      if (found === undefined) return undefined;
      folder = under(folder, found);
    }
    return folder;
  }
  /** What a call of the writer finds. */
  #find(path: string): string | undefined {
    return this.find(path, this.options.desktop);
  }
  #folded(name: string): string {
    return `${folded(name)}${this.options.desktop && name !== name.normalize("NFC") ? " decomposed" : ""}`;
  }
  #folder(path: string): string {
    const found = this.find(path);
    if (found !== undefined) return found;
    const own = under(this.#folder(parentOf(path)), vaultName(nameOf(path)));
    this.#set(own, { mtime: this.#clock++ });
    return own;
  }
  #rename(found: string, to: string): void {
    const target = under(this.find(parentOf(to))!, vaultName(nameOf(to)));
    for (const [path, item] of [...this.items])
      if (path === found || path.startsWith(`${found}/`)) {
        this.#delete(path);
        this.#set(target + path.slice(found.length), item);
      }
  }

  /** One call of the writer. `write` gets the number of bytes that it may still write. */
  async #call<T>(name: string, path: string, action: () => T, write?: { length: number; part: (length: number) => void }): Promise<T> {
    const begun = this.#begun++;
    await undefined;
    const call = this.calls++;
    this.written[call] = write?.length ?? 0;
    if (this.#late && call >= this.#late.at) this.land();
    this.before?.(call, name, path);
    if (this.stop && call >= this.stop.at) {
      if (call === this.stop.at) this.#flight = this.#begun;
      const others = call > this.stop.at && begun < this.#flight ? this.stop.others?.() : undefined;
      const part = call === this.stop.at ? this.stop.cut : others;
      if (part === "all") action();
      else if (part !== undefined) write?.part(part);
      throw new Stopped("the app was ended");
    }
    const failure = this.failure?.at === call ? this.failure : undefined;
    if (failure?.late) this.#late = { at: call + failure.late, work: action };
    if (failure && !failure.done && !failure.silent) throw new Error("no write");
    const answer = action();
    if (failure?.silent) return (answer === true ? false : answer) as T;
    if (failure) throw new Error("no answer");
    return answer;
  }
  /** The work of a call that failed comes now, if it still can. */
  land(): void {
    const late = this.#late;
    this.#late = undefined;
    try {
      late?.work();
    } catch {
      // What it needs is gone.
    }
  }
  list(folder: string) {
    return this.#call("list", folder, () => {
      const found = this.#find(folder);
      if (found === undefined) return undefined;
      if (this.items.get(found)!.content) throw new Error(`${folder} is no folder`);
      return [...(this.#names.get(found) ?? [])].map((name) => ({
        name: this.options.desktop ? name : vaultName(name),
        kind: this.items.get(under(found, name))!.content ? ("file" as const) : ("folder" as const),
      }));
    });
  }
  read(path: string) {
    return this.#call("read", path, () => {
      const found = this.#find(path);
      if (found === undefined) return undefined;
      const { content } = this.items.get(found)!;
      if (!content) throw new Error(`${path} is a folder`);
      return new Uint8Array(content);
    });
  }
  stat(path: string) {
    return this.#call("stat", path, (): Seen | undefined => {
      const found = this.#find(path);
      const item = found === undefined ? undefined : this.items.get(found);
      return item && { mtime: item.mtime, size: item.content?.length ?? 0 };
    });
  }
  create(path: string, content: Uint8Array) {
    const taken = () => this.#find(path) !== undefined;
    const write = (part: Uint8Array) => {
      const folder = this.#find(parentOf(path));
      if (folder === undefined) throw new Error(`there is no folder for ${path}`);
      this.#set(under(folder, vaultName(nameOf(path))), { content: new Uint8Array(part), mtime: this.#clock++ });
    };
    return this.#call("create", path, () => !taken() && (write(content), true), {
      length: content.length,
      part: (length) => void (taken() || write(content.subarray(0, length))),
    });
  }
  replace(path: string, old: Uint8Array, next: Uint8Array) {
    const same = () => {
      const found = this.#find(path);
      const now = found === undefined ? undefined : this.items.get(found)!.content;
      return now !== undefined && Buffer.compare(now, old) === 0;
    };
    const write = (part: Uint8Array) => void this.#set(this.#find(path)!, { content: new Uint8Array(part), mtime: this.#clock++ });
    return this.#call("replace", path, () => same() && (write(next), true), {
      length: next.length,
      part: (length) => void (same() && write(next.subarray(0, length))),
    });
  }
  move(from: string, to: string) {
    return this.#call("move", from, () => {
      const found = this.#find(from);
      if (this.#find(to) !== undefined && !(this.options.desktop && this.options.ignoresCase && this.#folded(from) === this.#folded(to))) return false;
      if (found === undefined) throw new Error(`${from} does not exist`);
      if (this.#find(parentOf(to)) === undefined) throw new Error(`there is no folder for ${to}`);
      this.#rename(found, to);
      return true;
    });
  }
  remove(path: string) {
    return this.#call("remove", path, () => {
      const found = this.#find(path);
      if (found === undefined || !this.items.get(found)!.content) throw new Error(`${path} is no file`);
      this.#delete(found);
    });
  }
  removeFolder(path: string) {
    return this.#call("removeFolder", path, () => {
      const found = this.#find(path);
      if (found === undefined) throw new Error(`${path} does not exist`);
      if ([...this.items.keys()].some((other) => other.startsWith(`${found}/`))) this.wrong.push(path);
      if (this.options.desktop) throw new Error("it is a folder");
      this.drop(found);
    });
  }
  makeFolder(path: string) {
    return this.#call("makeFolder", path, () => void this.#folder(path));
  }

  /** The state that a plan would have, from files as a plugin holds them. */
  state() {
    const files = new MemoryFiles([], this.options);
    for (const [path, { content }] of this.items) {
      const own = this.options.desktop ? path : vaultName(path);
      if (!path || isWork(path.split("/")[0]!)) continue;
      if (content) files.set(own, content);
      else files.mark(own, "folder");
    }
    return collectionState(files);
  }
}

/** A change in a few words. A move has the new text of its note, or the one that it has. */
export interface Wish {
  edit?: Record<string, string>;
  create?: Record<string, string>;
  move?: Array<[from: string, to: string, text?: string]>;
  carry?: Array<[from: string, to: string]>;
  remove?: string[];
  recase?: Array<[from: string, to: string]>;
}
/** The change, as `changeOf` gives one, and the files after it. */
export function wished(files: Record<string, string>, { edit = {}, create = {}, move = [], carry = [], remove = [], recase = [] }: Wish) {
  const contents: Record<string, string> = { ...edit, ...create };
  for (const [from, to, content = files[from]!] of move) contents[to] = content;
  const gone = [...move.map(([from]) => from), ...remove];
  const change: Change = {
    files: Object.entries(contents).map(([path, content]) => ({
      path,
      content: bytes(content),
      ...(path in edit || gone.includes(path) ? { before: bytes(files[path]!) } : {}),
    })),
    removed: gone.filter((path) => !(path in contents)).map((path) => ({ path, before: bytes(files[path]!) })),
    moves: move.map(([from, to]) => ({ from, to })),
    carried: carry.map(([from, to]) => ({ from, to })),
    recased: recase.map(([from, to]) => ({ from, to })),
  };
  const after = { ...files };
  for (const path of [...gone, ...carry.map(([from]) => from)]) delete after[path];
  for (const [from, to] of carry) after[to] = files[from]!;
  return { change, after: sorted({ ...after, ...contents }) };
}
export const sorted = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).sort(([left], [right]) => (left < right ? -1 : 1)));

/** Numbers that are the same in each run. */
export function random(seed: number) {
  let state = (seed + 1) * 0x9e3779b1;
  const next = (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
  return { next, pick: <T>(all: readonly T[]) => all[next(all.length)]! };
}

export const CLEAN: Recovery = { half: [], edited: [], taken: [], missing: [], lost: [] };
export const DISKS = {
  "a phone that ignores case": { ignoresCase: true },
  "a phone": {},
  "a desktop that ignores case": { ignoresCase: true, desktop: true },
  "a desktop": { desktop: true },
};

/** A plan has the names on the disk, and for a new case of a name with decomposed letters it can have those letters too. */
function byDiskNames({ files, removed, moves, carried, recased }: Change, vault: Vault): void {
  const names = new Map([...vault.items.keys()].map((path) => [vaultName(path), path]));
  const own = (path: string): string => {
    const known = names.get(path);
    if (known !== undefined) return known;
    const parent = parentOf(path) && `${own(parentOf(path))}/`;
    const other = [...names].find(([name]) => folded(name) === folded(path));
    const isDecomposed = other !== undefined && other[1] !== other[0];
    return parent + (isDecomposed ? nameOf(path).normalize("NFD") : nameOf(path));
  };
  for (const file of [...files, ...removed]) file.path = own(file.path);
  for (const move of [...moves, ...carried, ...recased]) [move.from, move.to] = [own(move.from), own(move.to)];
}

export const written = (vault: Vault, wish: Wish, seen?: Parameters<VaultWriter["write"]>[2], device = DEVICE) => {
  const { change, after } = wished(vault.files(), wish);
  if (vault.options.desktop) byDiskNames(change, vault);
  const writer = new VaultWriter(vault, device);
  return { writer, after, result: writer.write(change, vault.state(), seen) };
};
/** Nothing of a writer is left, except an empty folder where no folder can be removed. */
export function noWork(vault: Vault) {
  const left = [...vault.items.keys()].filter((path) => isWork(path.split("/")[0]!));
  expect(vault.options.desktop ? left.filter((path) => path !== `${WORK}-${DEVICE.id}`) : left).toEqual([]);
  expect(vault.wrong).toEqual([]);
}
/** The app starts again. */
export const again = (vault: Vault) => {
  const next = vault.copy();
  expect(vault.wrong).toEqual([]);
  return next;
};
export interface Copies {
  [path: string]: string;
}
export const copying = (copies: Copies) => async (path: string, content: Uint8Array) => {
  copies[path] = text(content);
  return `copy of ${path}`;
};
/** The files of a disk, by the names that the app shows, after exactly these files went back. Their texts are the ones of `after`. */
export function wentBack(before: Record<string, string>, files: readonly InterruptedFile[], after: Record<string, string>): Record<string, string> {
  const own = (path: string) => vaultName(path);
  const result = { ...before };
  // A file with an entry of its own is not one that only goes along with its folder.
  const named = new Set(files.map(({ path, now = path }) => own(now)));
  const folders = files.filter(({ folder }) => folder).sort((left, right) => right.now!.length - left.now!.length);
  const along = Object.keys(before).flatMap((from) => {
    const folder = named.has(from) ? undefined : folders.find(({ now }) => from.startsWith(`${own(now!)}/`));
    return folder ? [{ from, to: own(folder.path) + from.slice(own(folder.now!).length) }] : [];
  });
  for (const { path, now = path } of files) delete result[own(now)];
  for (const { from } of along) delete result[from];
  for (const { from, to } of along) result[to] = before[from]!;
  for (const { path, created, folder } of files) if (!created && !folder) result[own(path)] = after[own(path)] ?? "it is not there";
  return sorted(result);
}
/** Each file in the list is another one after the way back, and each other file is the same. */
export function expectFiles(vault: Vault, before: Record<string, string>, files: readonly InterruptedFile[] | undefined): void {
  const after = vault.files();
  expect({ files, after: wentBack(before, files!, after) }).toEqual({ files, after });
  for (const { path, now = path, created, folder } of files!) {
    const [from, to] = [vaultName(now), vaultName(path)];
    if (folder) expect(from).not.toBe(to);
    else if (created) expect({ files, path, there: before[from] !== undefined }).toEqual({ files, path, there: true });
    else expect({ files, path, same: from === to && before[from] === after[to] }).toEqual({ files, path, same: false });
  }
}
/** What a person does after a start: look, and let the files go back. Undefined when nothing was interrupted. */
export async function recovered(vault: Vault, copies: Copies = {}): Promise<Recovery | undefined> {
  const writer = new VaultWriter(vault, DEVICE);
  const found = await writer.look();
  if (!found) return undefined;
  expect(found.recovery).toBeDefined();
  const before = vault.files();
  const result = await writer.recover(found.recovery!, copying(copies));
  if (result.kind === "written") {
    expect(found.reason.message).toContain("is complete");
    expect(found.recovery).toEqual(CLEAN);
    expect(found.files).toEqual([]);
    return CLEAN;
  }
  if (result.kind !== "recovered") throw new Error(JSON.stringify(result));
  expect(result.recovery).toEqual(found.recovery!);
  expectFiles(vault, before, found.files);
  return result.recovery;
}
/** What a person does to a file while a write or a recovery is interrupted. */
export const PERSON = "the text of a person";
/** Move what the person made away from a place that a file needs. It can be a folder that came back with that file. */
export function free(vault: Vault, { taken }: Recovery): void {
  const own = Object.entries(vault.files())
    .find(([, text]) => text === PERSON)![0]
    .toLowerCase();
  vault.carry(taken.find((path) => `${own}/`.startsWith(`${path.normalize("NFC").toLowerCase()}/`))!, "Mine/aside");
}

/** Other files, whose app ends at a call. */
export function stopping(files: VaultFiles, stop?: Stop) {
  const written: number[] = [];
  const call =
    <Given extends unknown[], Answer>(name: keyof VaultFiles, content?: number) =>
    async (...given: Given): Promise<Answer> => {
      const action = files[name] as unknown as (...given: unknown[]) => Promise<Answer>;
      const number = written.push(content === undefined ? 0 : (given[content] as Uint8Array).length) - 1;
      if (stop && number >= stop.at) {
        if (number === stop.at && stop.cut !== undefined && content !== undefined)
          await action(...given.map((one, index) => (index === content ? (one as Uint8Array).subarray(0, stop.cut) : one)));
        throw new Stopped("the app was ended");
      }
      return action(...given);
    };
  const own: VaultFiles = {
    list: call("list"),
    read: call("read"),
    stat: call("stat"),
    create: call("create", 1),
    replace: call("replace", 2),
    move: call("move"),
    remove: call("remove"),
    removeFolder: call("removeFolder"),
    makeFolder: call("makeFolder"),
  };
  return { files: own, written };
}
