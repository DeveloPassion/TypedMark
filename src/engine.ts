/*
 * The engine for a program that has no Node and no folder, such as an editor on a phone. It gets the
 * files of a collection as bytes, and the JSON Schemas as data. No module behind this one may use
 * Node: `scripts/check-engine.ts` bundles it for a browser and runs the golden vectors through it.
 */

export { type AddedFinding, findingsOfEdit } from "./added-findings";
export { type CaptureRequest, planCapture } from "./capture";
export { type Change, changeOf, type PlannedWrite } from "./change";
export { type CollectionFiles, type Entry, type EntryKind, type FolderState, MemoryFiles } from "./collection-files";
export type { CollectionModel, CollectionNote, ManagedNote, PlannedFiles } from "./collection-model";
export { type CollectionState, collectionState, refuseChanged } from "./collection-state";
export { type CreatePlan, type CreateRequest, planCreate } from "./create";
export { holdsItself } from "./cycles";
export { type DeletionPlan, type DeletionRequest, planDeletion } from "./deletion";
export { diffOf, type FileDiff, type Part } from "./diff";
export { EffectiveSchemaError, exportEffectiveSchema } from "./effective-schema";
export { EditError, type EditPlan, type EditRequest, planEdit } from "./edits";
export { InputError, reasonOf } from "./errors";
export { CHANGED_ITEM, type ItemStatusRequest, planItemStatus } from "./item-status";
export type { LeftLink, LeftLinks } from "./left-links";
export { type FieldHints, hintsOf } from "./field-needs";
export type { FieldDefinition, Vocabularies } from "./field-values";
export { NoteCache } from "./note-cache";
export { OpenCollection } from "./open-collection";
export { admittedBy, NoteLinkError, type ParsedNoteLink, parseNoteLink, type Resolution, resolveNoteLink } from "./note-links";
export { isWork } from "./paths";
export { type Presentation, type PresentedRow, type ReadCollection, presentView, renderPresentation, viewAnswer, ViewPresentationError } from "./present";
export * from "./read";
export type { GivenItems } from "./list-items";
export type { MaterializationRuntime } from "./materialization";
export {
  compareInventories,
  type Difference,
  inheritedFrom,
  type Inventory,
  type MigratedNote,
  migrateNote,
  type Migration,
  type MigrationOperation,
  type OpenPoint,
  propertySetFields,
  reachedTypes,
  refile,
  type Refiling,
  retitled,
  withMandatoryTags,
} from "./migration";
export { CHANGED_ROW, type Move, type MovePlan, type MoveRequest, planMove } from "./moves";
export { type MetadataPlan, planMetadataDirectory } from "./metadata-directory";
export { isCollection, type Recased } from "./names";
export type { Reading } from "./reading";
export { planRefresh, type RefreshRequest } from "./plan-refresh";
export { planRepair, type RepairPlan, type RepairScope } from "./repair";
export { planRetype, type RetypeIssue, type RetypeOptions, type RetypePlan } from "./retype";
export { SchemaRegistry } from "./schema-registry";
export { type Scope, scopeOf } from "./scope";
export { type AppliedSuggestions, planSuggestions, type SuggestionPlan, suggestTypes, type TypeSuggestion } from "./suggest-types";
export type { ExtensionMap, FixAction, ValidationMode, ValidationReport, ValidationResult } from "./types";
export { type ModelOptions, readModel } from "./validator";
export {
  type Device,
  type InterruptedFile,
  type Interruption,
  type Recovery,
  type RecoveryResult,
  type Seen,
  type VaultFiles,
  VaultWriter,
  type WriteResult,
  type WriterOptions,
} from "./vault-write";
