import type { Change } from "../src/change";
import { MemoryFiles } from "../src/collection-files";
import { collectionState } from "../src/collection-state";
import { isWork } from "../src/paths";
import { type Device, type Seen, type VaultFiles, vaultName } from "../src/vault-write";

export const bytes = (text: string) => new TextEncoder().encode(text);
export const text = (content: Uint8Array) => new TextDecoder().decode(content);
export const DEVICE: Device = { id: "phone-1", name: "Pixel" };

/** The app was ended. */
export class Stopped extends Error {}
export interface Stop {
  /** The call at which the app ends. With `cut`, the bytes of a text that this call still writes. */
  at: number;
  cut?: number;
}
interface Item {
  content?: Uint8Array;
  mtime: number;
}
const parentOf = (path: string) => path.slice(0, Math.max(path.lastIndexOf("/"), 0));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const under = (folder: string, name: string) => (folder ? `${folder}/${name}` : name);

/**
 * A vault as decision 086 describes the one of Obsidian. A file has its name on the disk, and the app shows it in
 * NFC with normal spaces. A rename refuses a target that is there, and on a phone also the file itself in another case. A
 * text is written in place. The call for a folder takes everything in it on a phone, and always fails on a desktop.
 */
export class Vault implements VaultFiles {
  /** By the names on the disk. A folder has no content. */
  readonly items = new Map<string, Item>([["", { mtime: 0 }]]);
  calls = 0;
  /** The bytes that each call writes. */
  readonly written: number[] = [];
  /** Folders with something in them that the writer asked to remove. Nothing may depend on what a phone does then. */
  readonly wrong: string[] = [];
  stop: Stop | undefined;
  /** One call fails, before or after it did its work. */
  failure: { at: number; done: boolean } | undefined;
  /** Runs before a call. */
  before: ((call: number, name: string, path: string) => void) | undefined;
  #clock = 1;

  constructor(
    files: Record<string, string> = {},
    readonly options: { ignoresCase?: boolean; desktop?: boolean } = {},
  ) {
    for (const [path, content] of Object.entries(files)) this.put(path, content);
  }

  /** What a person or another program does. */
  put(path: string, content: string | Uint8Array): void {
    this.#folder(parentOf(path));
    const known = this.find(path);
    this.items.set(known ?? under(this.find(parentOf(path))!, nameOf(path)), {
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
    for (const other of [...this.items.keys()]) if (other === found || other.startsWith(`${found}/`)) this.items.delete(other);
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
    for (const [path, item] of this.items) other.items.set(path, { ...item });
    other.#clock = this.#clock;
    return other;
  }

  /** The name on the disk of what a path finds. */
  find(path: string): string | undefined {
    if (this.items.has(path)) return path;
    let folder = "";
    for (const name of path ? path.split("/") : []) {
      const names = [...this.items.keys()].filter((other) => other && parentOf(other) === folder).map(nameOf);
      const found =
        names.find((other) => other === name) ??
        names.find((other) => vaultName(other) === vaultName(name)) ??
        (this.options.ignoresCase ? names.find((other) => vaultName(other).toLowerCase() === vaultName(name).toLowerCase()) : undefined);
      if (found === undefined) return undefined;
      folder = under(folder, found);
    }
    return folder;
  }
  #folder(path: string): string {
    const found = this.find(path);
    if (found !== undefined) return found;
    const own = under(this.#folder(parentOf(path)), vaultName(nameOf(path)));
    this.items.set(own, { mtime: this.#clock++ });
    return own;
  }
  #rename(found: string, to: string): void {
    const target = under(this.find(parentOf(to))!, vaultName(nameOf(to)));
    for (const [path, item] of [...this.items])
      if (path === found || path.startsWith(`${found}/`)) {
        this.items.delete(path);
        this.items.set(target + path.slice(found.length), item);
      }
  }

  /** One call of the writer. `write` gets the number of bytes that it may still write. */
  async #call<T>(name: string, path: string, action: () => T, write?: { length: number; part: (length: number) => void }): Promise<T> {
    await undefined;
    const call = this.calls++;
    this.written[call] = write?.length ?? 0;
    this.before?.(call, name, path);
    if (this.stop && call >= this.stop.at) {
      if (call === this.stop.at && this.stop.cut !== undefined) write?.part(this.stop.cut);
      throw new Stopped("the app was ended");
    }
    if (this.failure?.at === call && !this.failure.done) throw new Error("no write");
    const answer = action();
    if (this.failure?.at === call) throw new Error("no answer");
    return answer;
  }
  list(folder: string) {
    return this.#call("list", folder, () => {
      const found = this.find(folder);
      if (found === undefined) return undefined;
      if (this.items.get(found)!.content) throw new Error(`${folder} is no folder`);
      return [...this.items]
        .filter(([path]) => path && parentOf(path) === found)
        .map(([path, { content }]) => ({ name: vaultName(nameOf(path)), kind: content ? ("file" as const) : ("folder" as const) }));
    });
  }
  read(path: string) {
    return this.#call("read", path, () => {
      const found = this.find(path);
      if (found === undefined) return undefined;
      const { content } = this.items.get(found)!;
      if (!content) throw new Error(`${path} is a folder`);
      return new Uint8Array(content);
    });
  }
  stat(path: string) {
    return this.#call("stat", path, (): Seen | undefined => {
      const found = this.find(path);
      const item = found === undefined ? undefined : this.items.get(found);
      return item && { mtime: item.mtime, size: item.content?.length ?? 0 };
    });
  }
  create(path: string, content: Uint8Array) {
    const taken = () => this.find(path) !== undefined;
    const write = (part: Uint8Array) => {
      const folder = this.find(parentOf(path));
      if (folder === undefined) throw new Error(`there is no folder for ${path}`);
      this.items.set(under(folder, vaultName(nameOf(path))), { content: new Uint8Array(part), mtime: this.#clock++ });
    };
    return this.#call("create", path, () => !taken() && (write(content), true), {
      length: content.length,
      part: (length) => void (taken() || write(content.subarray(0, length))),
    });
  }
  replace(path: string, old: Uint8Array, next: Uint8Array) {
    const same = () => {
      const found = this.find(path);
      const now = found === undefined ? undefined : this.items.get(found)!.content;
      return now !== undefined && Buffer.compare(now, old) === 0;
    };
    const write = (part: Uint8Array) => void this.items.set(this.find(path)!, { content: new Uint8Array(part), mtime: this.#clock++ });
    return this.#call("replace", path, () => same() && (write(next), true), {
      length: next.length,
      part: (length) => void (same() && write(next.subarray(0, length))),
    });
  }
  move(from: string, to: string) {
    return this.#call("move", from, () => {
      const found = this.find(from);
      if (this.find(to) !== undefined && !(this.options.desktop && this.options.ignoresCase && from.toLowerCase() === to.toLowerCase())) return false;
      if (found === undefined) throw new Error(`${from} does not exist`);
      if (this.find(parentOf(to)) === undefined) throw new Error(`there is no folder for ${to}`);
      this.#rename(found, to);
      return true;
    });
  }
  remove(path: string) {
    return this.#call("remove", path, () => {
      const found = this.find(path);
      if (found === undefined || !this.items.get(found)!.content) throw new Error(`${path} is no file`);
      this.items.delete(found);
    });
  }
  removeFolder(path: string) {
    return this.#call("removeFolder", path, () => {
      const found = this.find(path)!;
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
      const own = vaultName(path);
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
