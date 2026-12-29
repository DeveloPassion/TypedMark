/*
 * The engine for a program that has no Node and no folder, such as an editor on a phone. It gets the
 * files of a collection as bytes, and the JSON Schemas as data. No module behind this one may use
 * Node: `scripts/check-engine.ts` bundles it for a browser and runs the golden vectors through it.
 */

export { type CollectionFiles, type Entry, type EntryKind, type FolderState, MemoryFiles } from "./collection-files";
export type { CollectionModel, CollectionNote, ManagedNote, PlannedFiles } from "./collection-model";
export { InputError, reasonOf } from "./errors";
export { NoteCache } from "./note-cache";
export { OpenCollection } from "./open-collection";
export { type Presentation, type PresentedRow, type ReadCollection, presentView, renderPresentation, viewAnswer, ViewPresentationError } from "./present";
export * from "./read";
export { SchemaRegistry } from "./schema-registry";
export type { ExtensionMap, FixAction, ValidationMode, ValidationReport, ValidationResult } from "./types";
export { type ModelOptions, readModel } from "./validator";
