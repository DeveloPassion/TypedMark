import type { CollectionFiles } from "./collection-files";
import type { CollectionModel } from "./collection-model";
import type { NoteCache } from "./note-cache";
import type { SchemaRegistry } from "./schema-registry";
import { type ModelOptions, readModel } from "./validator";

/** What a plan is made from. The files can be on a disk or in memory, and no planner asks for anything else. */
export interface Reading {
  files: CollectionFiles;
  registry: SchemaRegistry;
  /** The work on each note that an earlier reading did. No answer depends on it. */
  notes: NoteCache;
  /** Whether the disk of the files finds a name in another case. */
  ignoresCase: boolean;
  /** Whether Windows keeps the files: some names are not possible there, and a caller can write `\` between two names. */
  windows: boolean;
  /** The path of the collection. A canvas or a base in a larger vault can name a note from above the collection. */
  folder: string;
  /** Why no write can start now: another one is running, or was interrupted. */
  interrupted?: string;
}

/** The model of a reading, or of what a plan makes of it. */
export const modelOf = ({ files, registry, notes }: Reading, options: Omit<ModelOptions, "notes"> = {}): CollectionModel =>
  readModel(files, registry, { ...options, notes });
