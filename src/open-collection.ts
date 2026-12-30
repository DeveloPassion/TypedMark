import { type FolderState, MemoryFiles } from "./collection-files";
import type { CollectionModel } from "./collection-model";
import { ignoresCase } from "./names";
import { NoteCache } from "./note-cache";
import type { Reading } from "./reading";
import type { SchemaRegistry } from "./schema-registry";
import { type Presentation, presentView } from "./present";
import { readModel } from "./validator";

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

  /**
   * A file that is new or that changed, by its path as the folders list it. The content can be left out when the
   * configuration excludes the file, and when it is no Markdown, no canvas, and no base. A plan reads each canvas and
   * each base, to name those that have the old place of a note, so it stops at one without content.
   */
  set(path: string, content?: Uint8Array): void {
    this.#refuseLoaded();
    if (this.#files.holds(path, content)) return;
    // A copy, because the caller can use its bytes again. `slice` of a Buffer is no copy.
    this.#files.set(path, content && new Uint8Array(content));
    this.#model = undefined;
  }

  /**
   * What is at a path that has no file here, for a plan: a folder, one of which nobody gives the content,
   * such as an excluded one, or a link. A plan needs a call for each folder that is there: one without a call
   * goes with its last file, and on a disk it stays.
   */
  mark(path: string, kind: "folder" | "unlisted" | "link"): void {
    this.#refuseLoaded();
    this.#files.mark(path, kind);
    this.#model = undefined;
  }

  /** A file or a link that is gone, or a folder with everything in it. */
  delete(path: string): void {
    this.#refuseLoaded();
    if (this.#files.delete(path)) this.#model = undefined;
  }

  model(): CollectionModel {
    const { registry, notes } = this.reuse;
    return (this.#model ??= readModel(this.#files, registry, { notes, blockedPaths: this.#blockedPaths }));
  }

  /**
   * What a planner needs, for the files as they are now. The caller says what it knows of their folder: whether Windows
   * has it, its complete path, and why no write can start.
   */
  reading({ windows, folder, interrupted }: Pick<Reading, "windows" | "folder" | "interrupted">): Reading {
    // `load` leaves out excluded files, links, and empty folders, and a plan must see that a place is taken.
    this.#refuseLoaded();
    return { files: this.#files, ...this.reuse, ignoresCase: ignoresCase(this.#files), windows, folder, interrupted };
  }

  /** One saved view of the collection as it is now. */
  present(viewId: string, language?: string, notice?: (message: string) => void): Presentation {
    return presentView({ files: this.#files, registry: this.reuse.registry, model: this.model() }, viewId, language, notice);
  }

  #refuseLoaded(): void {
    if (this.#fingerprint !== undefined) throw new Error("This collection comes from a folder. Use load again, or give all files one by one");
  }
}
