import { type FolderState, MemoryFiles } from "./collection-files";
import type { CollectionModel } from "./collection-model";
import { NoteCache } from "./note-cache";
import type { SchemaRegistry } from "./schema-registry";
import { type Presentation, presentView } from "./present";
import { readModel } from "./validator";

const same = (left: Uint8Array, right: Uint8Array) => left.length === right.length && left.every((byte, index) => byte === right[index]);

/**
 * A collection that stays open, for a server or an editor that asks about it again and again. It
 * has the files in memory, and its model is always the one that a fresh reading of these files
 * gives. After a change of one note, only that note is parsed and checked by itself again; the
 * rules about several notes run on what is known of all of them.
 *
 * The files come from a folder with `load`, or one by one with `set` and `delete` from a caller that
 * hears of each change, and never from both: `load` leaves out what the configuration of that moment
 * excludes, so a later change of one file could need a file that is not here. A model belongs to one state: a change gives a new one, and nobody may
 * change what is in it.
 */
export class OpenCollection {
  /** For a function that reads the folder itself, such as a planner. */
  readonly reuse: { registry: SchemaRegistry; notes: NoteCache };
  #files: MemoryFiles;
  #blockedPaths: ReadonlySet<string> = new Set();
  #fingerprint: string | undefined;
  #model: CollectionModel | undefined;

  /** It takes `files` over, so a later change goes through `set` and `delete` here. */
  constructor(registry: SchemaRegistry, files = new MemoryFiles()) {
    this.reuse = { registry, notes: new NoteCache() };
    this.#files = files;
  }

  /** Take the files of a folder, as `stableFiles` read them. */
  load({ files, blockedPaths, fingerprint }: FolderState): this {
    if (fingerprint === this.#fingerprint) return this;
    this.#files = files();
    this.#blockedPaths = blockedPaths;
    this.#fingerprint = fingerprint;
    this.#model = undefined;
    return this;
  }

  /** A file that is new or that changed, by its path as the folders list it. The content of a file that is no Markdown can be left out. */
  set(path: string, content: Uint8Array = new Uint8Array()): void {
    this.#refuseLoaded();
    if (this.#files.has(path) && same(this.#files.read(path), content)) return;
    // A copy, because the caller can use its bytes again. `slice` of a Buffer is no copy.
    this.#files.set(path, new Uint8Array(content));
    this.#model = undefined;
  }

  /** A file that is gone, or a folder with everything in it. */
  delete(path: string): void {
    this.#refuseLoaded();
    if (this.#files.delete(path)) this.#model = undefined;
  }

  model(): CollectionModel {
    const { registry, notes } = this.reuse;
    return (this.#model ??= readModel(this.#files, registry, { notes, blockedPaths: this.#blockedPaths }));
  }

  /** One saved view of the collection as it is now. */
  present(viewId: string, language?: string, notice?: (message: string) => void): Presentation {
    return presentView({ files: this.#files, registry: this.reuse.registry, model: this.model() }, viewId, language, notice);
  }

  #refuseLoaded(): void {
    if (this.#fingerprint !== undefined) throw new Error("This collection comes from a folder. Use load again, or give all files one by one");
  }
}
