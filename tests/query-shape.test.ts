import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { join, resolve } from "node:path";
import { parseQuery } from "../src/query-engine";
import { withChoices } from "../src/schema-choices";
import { schemaMessage } from "../src/schema-messages";
import { SchemaRegistry } from "../src/schema-registry";
import { readJson } from "../src/utf8";

const schemaDirectory = resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema");
const registry = new SchemaRegistry(schemaDirectory);
const leaf = { kind: "field", field: "status", operator: "equals", value: "open" };
const query = (where: unknown) => ({ specification_version: "0.4.0", select: [{ kind: "path", as: "path" }], where });
const nested = (levels: number, inner: unknown) => {
  let where = inner;
  for (let level = 0; level < levels; level++) where = { kind: level % 2 ? "all" : "any", predicates: [where] };
  return where;
};
const refusal = (input: unknown): string => {
  try {
    parseQuery(input, registry);
  } catch (error) {
    return (error as Error).message;
  }
  return "accepted";
};

describe("the shape of a query", () => {
  test("many levels take a short time, with a right and with a wrong predicate at the end", () => {
    const started = performance.now();
    expect(refusal(query(nested(100, leaf)))).toBe("accepted");
    const wrong = refusal(query(nested(100, { ...leaf, value: undefined, operator: "in" })));
    expect(performance.now() - started).toBeLessThan(2000);
    expect(wrong).toEndWith(
      'operator is "in", and must be one of exists, equals, less_than, less_than_or_equal, greater_than, greater_than_or_equal, regex, contains_any, contains_all',
    );
  });

  test("a query inside a view, a dataset, or an expansion has the same check", () => {
    const wrong = query(nested(40, { ...leaf, operator: "in" }));
    const artifacts: Array<[schema: string, value: unknown]> = [
      ["view.schema.json", { specification_version: "0.4.0", view: "open", query: wrong, presentation: { layout: "table" } }],
      ["dataset.schema.json", { specification_version: "0.4.0", dataset: "open", query: wrong }],
      [
        "expansion.schema.json",
        { id: "open", mode: "auto", state: "pending", source: { kind: "query", query: wrong, column: "path" }, render: { item: "{value}" } },
      ],
    ];
    const started = performance.now();
    for (const [schema, value] of artifacts) {
      const message = schemaMessage(registry.explain(schema, value), value);
      expect(message).toContain('operator is "in", and must be one of exists, equals');
      expect(message.length).toBeLessThan(1200);
    }
    expect(performance.now() - started).toBeLessThan(2000);
  });

  test("a wrong query gives one short message with the place and the allowed values", () => {
    const messages: Array<[unknown, string]> = [
      [nested(3, { kind: "field", field: "a", operator: "equals" }), "where.predicates[0].predicates[0].predicates[0] needs value"],
      [{ kind: "and", predicates: [leaf] }, 'where.kind is "and", and must be one of all, any, not, path, field, relationship, item'],
      [{ all: [leaf] }, "where needs kind, which is one of all, any, not, path, field, relationship, item"],
      [{ kind: "all", predicates: [] }, "where.predicates must not be an empty list"],
      [{ ...leaf, name: 1 }, "where has no key name"],
      [
        { kind: "path", operator: "under", value: "Projects" },
        'where.value is "Projects", and must be a folder from the root of the collection, with / between names and at the end, such as Projects/',
      ],
      [
        { kind: "path", operator: "equals", value: "Projects/Launch" },
        'where.value is "Projects/Launch", and must be the path of a note from the root of the collection, such as Projects/Launch.md',
      ],
    ];
    for (const [where, message] of messages) expect(refusal(query(where))).toBe(`CM-301: ${message}`);
    expect(refusal({ specification_version: "0.4.0" })).toBe("CM-301: The top level needs select");
    expect(refusal({ ...query(leaf), select: ["path"], limit: -1, a: 1, b: 2 })).toBe(
      'CM-301: The top level has no key a; The top level has no key b; select[0] is "path", and must be object; and 1 more',
    );
  });

  test("a message is true for a choice of forms, for the name of a key, and for odd texts", () => {
    const said = (schema: string, value: unknown) => schemaMessage(registry.explain(schema, value), value);
    const view = { specification_version: "0.4.0", view: "a", description: "A", presentation: { layout: "table", fields: [{ column: "path" }] } };
    expect(said("view.schema.json", view)).toBe("The top level needs query or dataset");
    expect(said("view.schema.json", { ...view, dataset: "b", query: query(leaf) })).toBe("The top level must have only one of query, dataset");
    expect(said("view.schema.json", { ...view, dataset: "b", description: Symbol("<<") })).toBe(
      "description is Symbol(<<), and must be a text that is not empty",
    );
    const mapped = (definition: unknown) => ({
      ...query(leaf),
      select: [{ kind: "mapped_field", as: "a", definition, sources: [{ note_types: ["a"], field: "a" }] }],
    });
    expect(said("query.schema.json", mapped({ type: "text", generated: "auto" }))).toBe(
      'select[0].definition.generated is "auto", and must be false, or must be one of now, now_on_write, uuid, ulid, or must be object',
    );
    const definitions: Array<[definition: unknown, message: string]> = [
      [{ type: "text", generated: { random: 0 } }, "definition.generated.random is 0, and must be >= 1"],
      [{ type: "text", items: { type: "text" } }, "definition must not have items here"],
      [{ type: "text", allowed_values: ["a"], allowed_values_from: "b" }, "definition must not have allowed_values and allowed_values_from here"],
      [{ type: "list", items: { type: "text", nullable: true } }, "definition.items.nullable is true, and is not allowed here"],
    ];
    for (const [definition, message] of definitions) expect(said("query.schema.json", mapped(definition))).toBe(`select[0].${message}`);
    expect(refusal(query({ kind: "item", operator: "equals", value: 1 }))).toBe(
      "CM-301: where needs property, which is one of text, status, checked, line, depth, parent_line, heading, links",
    );
    expect(refusal({ ...query(leaf), specification_version: "0.4" })).toBe(
      'CM-301: specification_version is "0.4", and must be a version with three numbers, such as 0.4.0',
    );
    const odd = said("query.schema.json", mapped({ type: "object", fields: { [`my\n\u202e${"x".repeat(3000)}`]: { type: "text" } } }));
    expect(odd).toStartWith('select[0].definition.fields has the key "my\\n\\u202e');
    expect(odd.length).toBeLessThan(250);
    expect(said("query.schema.json", query(nested(98, { kind: "field", x: 1, y: 2 }))).length).toBeLessThan(900);
    // The same mistake at places that look the same when they lose their middle.
    const far = [1, 2, 3, 4].map((wide) => nested(40, { kind: "all", predicates: [...Array(wide).fill(leaf), nested(40, { ...leaf, operator: "x" })] }));
    expect(said("query.schema.json", query({ kind: "all", predicates: [{ kind: "all", predicates: far }] }))).toEndWith("; and 1 more");
    const columns = Array.from({ length: 1000 }, (_, index) => ({ ...mapped({ type: "text", generated: "auto" }).select[0], as: `a${index}` }));
    const errors = registry.explain("query.schema.json", { ...query(leaf), select: columns });
    const started = performance.now();
    expect(schemaMessage(errors, { select: columns })).toEndWith("; and 997 more");
    expect(performance.now() - started).toBeLessThan(2000);
    expect(refusal(query({ kind: "path", value: "a" }))).toBe("CM-301: where needs operator, which is one of equals, under, regex");
  });

  test("the choice accepts the same values as the published schema", () => {
    const published = readJson(join(schemaDirectory, "query.schema.json")) as Record<string, unknown>;
    const accepts = (schema: Record<string, unknown>) => {
      const ajv = new Ajv2020({ strict: false, validateFormats: false });
      ajv.addSchema(readJson(join(schemaDirectory, "defs.schema.json")) as Record<string, unknown>);
      return ajv.compile(schema);
    };
    const [before, after] = [accepts(published), accepts(withChoices(published))];
    let state = 7;
    const next = (count: number) => (state = (state * 48271) % 2147483647) % count;
    const pick = <T>(values: readonly T[]): T => values[next(values.length)]!;
    const operators = ["exists", "equals", "under", "regex", "less_than", "contains_any", "in", 3];
    const values = [true, null, "a", "A/", "A/b.md", "/", ["x"], [], 4, { a: 1 }];
    const predicate = (level: number): unknown => {
      const kind = pick(level ? ["all", "any", "not", "relationship", "field", "path"] : ["field", "path", "item"]);
      const made: Record<string, unknown> =
        kind === "all" || kind === "any"
          ? { kind, predicates: Array.from({ length: next(3) + 1 }, () => predicate(level - 1)) }
          : kind === "not"
            ? { kind, predicate: predicate(level - 1) }
            : kind === "relationship"
              ? { kind, relationship: pick(["contains", "belongs_to"]), where: predicate(level - 1) }
              : {
                  kind,
                  operator: pick(operators),
                  value: pick(values),
                  ...(kind === "field" ? { field: "a.b" } : kind === "item" ? { property: "text" } : {}),
                };
      if (!next(12)) delete made[pick(Object.keys(made))];
      if (!next(12)) made[pick(["kind", "extra", "operator"])] = pick(["all", "path", "field", null]);
      return next(25) ? made : pick(values);
    };
    const selections = [{ kind: "path", as: "a" }, { kind: "field", as: "a" }, { kind: "item", as: "a", property: "text" }, { kind: "x", as: "a" }, "a"];
    const seen = { true: 0, false: 0 };
    for (let round = 0; round < 3000; round++) {
      const input = { ...query(predicate(next(4))), select: [pick(selections.slice(0, next(4) ? 1 : 5))] };
      const expected = before(input);
      expect({ input, accepted: after(input) }).toEqual({ input, accepted: expected });
      seen[`${expected}`]++;
    }
    expect(Math.min(seen.true, seen.false)).toBeGreaterThan(300);
  });
});
