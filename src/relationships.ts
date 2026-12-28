import type { CollectionModel } from "./collection-model";
import { onCycle } from "./cycles";
import { buildRelationshipGraph } from "./note-links";
import { matchesNoteType } from "./reuse";
import { followsLine02 } from "./specification-lines";
import { RELATIONSHIP_KINDS, type ValidationResult } from "./types";

/** A finding on a bound also says how far the count is outside of it. */
export type RelationshipFinding = ValidationResult & { bound?: { target: string; excess: number } };

export function validateRelationships(model: CollectionModel): RelationshipFinding[] {
  const results: RelationshipFinding[] = [];
  const graph = buildRelationshipGraph(model, (actual, requested) => matchesNoteType(model.schemas, actual, requested));
  const notes = new Map(model.notes.map((note) => [note.path, note]));
  for (const note of model.notes) {
    const failures = graph.failures.get(note.path);
    for (const failure of failures ?? [])
      if (!failure.schemaIssue)
        results.push({
          code: failure.rule_id === "FDR-160" ? "invalid_field_value" : "invalid_note_link",
          severity: "error",
          path: note.path,
          note_type: note.noteType,
          ...(failure.field ? { field: failure.field } : {}),
          rule_id: failure.rule_id,
          message: failure.message,
        });
    // A missing schema model prevents cardinality evaluation. Ordinary invalid
    // links contribute no instance and do not hide unsatisfied minimums.
    if (failures?.some((failure) => failure.schemaIssue)) continue;
    const schema = model.schemas.get(note.noteType)!;
    for (const kind of RELATIONSHIP_KINDS) {
      const declarations = schema.relationships?.[kind]?.allowed_note_types ?? {};
      const counts = new Map<string, number>(Object.keys(declarations).map((target) => [target, 0]));
      for (const path of graph.targets.get(note.path)![kind]) {
        let type: string | undefined = notes.get(path)!.noteType;
        const seen = new Set<string>();
        while (type && !seen.has(type)) {
          if (counts.has(type)) {
            counts.set(type, counts.get(type)! + 1);
            break;
          }
          seen.add(type);
          type = model.schemas.get(type)?.extends;
        }
      }
      for (const [target, count] of counts) {
        const range = declarations[target];
        if (count < (range.min ?? 0) || count > (range.max ?? Infinity))
          results.push({
            code: "invalid_relationship_instance",
            severity: "error",
            path: note.path,
            note_type: note.noteType,
            relationship: kind,
            rule_id: "RHT-31",
            message: `${kind} target ${target} has ${count} resolved instances`,
            bound: { target, excess: Math.max(Number(range.min ?? 0) - count, count - Number(range.max ?? Infinity)) },
          });
      }
    }
  }
  for (const finding of inverseMismatches(model, graph, notes)) results.push(finding);
  for (const path of dependencyCycles(graph)) {
    results.push({
      code: "invalid_relationship_instance",
      severity: "error",
      path,
      note_type: notes.get(path)!.noteType,
      relationship: "depends_on",
      rule_id: "RHT-294",
      message: "depends_on instances form a cycle through this note",
    });
  }
  for (const path of containmentCycles(model, graph, notes)) {
    results.push({
      code: "invalid_relationship_instance",
      severity: "error",
      path,
      note_type: notes.get(path)!.noteType,
      relationship: "belongs_to",
      rule_id: "RHT-304",
      message: "belongs_to and contains instances form a cycle through this note",
    });
  }
  return results;
}

/**
 * One-sided links between inverse fields (RHT-299), reported on the target
 * that lacks the back-link. Deleted notes neither require nor supply links
 * (RHT-300); the graph already omits deleted targets.
 */
function inverseMismatches(
  model: CollectionModel,
  graph: ReturnType<typeof buildRelationshipGraph>,
  notes: Map<string, CollectionModel["notes"][number]>,
): ValidationResult[] {
  const results: ValidationResult[] = [];
  for (const note of model.notes) {
    if (note.values.deleted === true || model.schemaIssues?.has(note.noteType)) continue;
    for (const [field, targets] of graph.fieldTargets.get(note.path) ?? []) {
      const inverse = note.fields[field]?.inverse;
      if (inverse === undefined) continue;
      for (const path of targets) {
        const target = notes.get(path)!;
        if (model.schemaIssues?.has(target.noteType) || !Object.hasOwn(target.fields, inverse)) continue;
        if (graph.fieldTargets.get(path)?.get(inverse)?.has(note.path)) continue;
        results.push({
          code: "inverse_mismatch",
          severity: "warn",
          path,
          note_type: target.noteType,
          field: inverse,
          rule_id: "RHT-299",
          message: `${inverse} does not link back to ${note.path} (inverse of ${field})`,
        });
      }
    }
  }
  return results;
}

/** Notes on a cycle of depends_on links (RHT-294), including self-dependencies, in collection order. */
const dependencyCycles = (graph: ReturnType<typeof buildRelationshipGraph>) =>
  onCycle([...graph.targets.keys()], (path) => [...(graph.targets.get(path)?.depends_on ?? [])]);

/**
 * Notes on a cycle of belongs_to links and of contains links read backwards, in
 * collection order. The rule came with line 0.2, and the version of its note type
 * decides for each note (RHT-304, FND-96), so a cycle can have notes without a finding.
 * The graph has no link to a deleted note, and one from such a note does not count either (RHT-305).
 */
function containmentCycles(model: CollectionModel, graph: ReturnType<typeof buildRelationshipGraph>, notes: Map<string, CollectionModel["notes"][number]>) {
  if (![...model.schemas.values()].some((schema) => followsLine02(schema.specification_version))) return [];
  const deleted = (path: string) => notes.get(path)!.values.deleted === true;
  const owners = new Map([...graph.targets].map(([path, edges]) => [path, new Set(deleted(path) ? [] : edges.belongs_to)]));
  for (const [path, edges] of graph.targets) if (!deleted(path)) for (const part of edges.contains) owners.get(part)?.add(path);
  const above = new Map([...owners].map(([path, found]) => [path, [...found]]));
  return onCycle([...above.keys()], (path) => above.get(path)!).filter((path) =>
    followsLine02(model.schemas.get(notes.get(path)!.noteType)?.specification_version),
  );
}
