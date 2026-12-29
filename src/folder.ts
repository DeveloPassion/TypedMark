import { readdirSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { CollectionFiles } from "./collection-files";
import type { CollectionModel } from "./collection-model";
import { diskFiles } from "./disk-files";
import { ignoresCase } from "./names";
import { NoteCache } from "./note-cache";
import type { Reading } from "./reading";
import { SchemaRegistry } from "./schema-registry";
import { stableFiles } from "./snapshot";
import type { ValidateCollectionInput, ValidationReport } from "./types";
import { readJson } from "./utf8";
import { type ModelOptions, readModel, validationMode } from "./validator";
import { interruption } from "./work-folder";

/*
 * A collection in a folder on the disk, for the command line, the server, and the writers. What is
 * behind `engine.ts` knows no folder.
 */

/** The compiled JSON Schemas of a folder. */
export const schemasIn = (directory: string): SchemaRegistry =>
  new SchemaRegistry(
    readdirSync(directory)
      .filter((name) => name.endsWith(".schema.json"))
      .map((name) => [name, readJson(join(directory, name))] as const),
    directory,
  );

/** What a caller that reads a collection more than once keeps between two readings. No answer depends on it. */
export interface Reuse {
  /** The compiled schemas of `schemaDirectory`. */
  registry?: SchemaRegistry;
  /** The work on each note, which stays right as long as the note and its type do not change. */
  notes?: NoteCache;
}
/** For an operation that reads several times: what the caller keeps, and the rest for this operation alone. */
export const reusing = (schemaDirectory: string, { registry, notes }: Reuse = {}): Required<Reuse> => ({
  registry: registry ?? schemasIn(schemaDirectory),
  notes: notes ?? new NoteCache(),
});

export const validateCollection = (input: ValidateCollectionInput): ValidationReport => validatedModel(input).report;

/** The model behind a validation report, read from one state of the files. `reuse` is for a caller that reads more than once. */
export function validatedModel(input: ValidateCollectionInput, reuse: Reuse = {}): CollectionModel {
  const mode = validationMode(input.mode);
  const { files, blockedPaths } = stableFiles(input.collectionRoot, {
    artifactsOnly: mode === "system_definition",
    rejectMetadataLinks: mode !== "instantiated_collection",
  });
  return readCollectionModel({ ...input, mode }, { ...reuse, files: files(), blockedPaths });
}

/** The model of the files as they are on the disk at each question, or of `files` in their place. */
export function readCollectionModel(
  { collectionRoot, schemaDirectory, ...input }: ValidateCollectionInput,
  { files, registry, ...options }: Reuse & Omit<ModelOptions, "mode" | "referenceEdition" | "supportedExtensions"> & { files?: CollectionFiles } = {},
): CollectionModel {
  return readModel(files ?? diskFiles(collectionRoot), registry ?? schemasIn(schemaDirectory), { ...input, ...options });
}

/** What a planner needs of a folder. Its files are the ones on the disk at each question. */
export function readingOf(collectionRoot: string, schemaDirectory: string, reuse: Reuse = {}): Reading {
  const files = diskFiles(collectionRoot);
  return {
    files,
    interrupted: interruption(collectionRoot),
    ...reusing(schemaDirectory, reuse),
    ignoresCase: ignoresCase(files),
    windows: sep === "\\",
    folder: resolve(collectionRoot),
  };
}
