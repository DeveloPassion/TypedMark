import { digitsOfInteger } from "./exact-reading";
import Ajv2020, { type ErrorObject, type SchemaObject, type ValidateFunction } from "ajv/dist/2020";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { InputError } from "./errors";
import { isMapping } from "./field-values";
import { withChoices } from "./schema-choices";
import { readJson } from "./utf8";

/** The schemas whose `oneOf` can hold themselves again, or name many kinds that an author chooses from. */
const CHOICES = ["query.schema.json", "expansion.schema.json"];

export class SchemaRegistry {
  readonly #ajv: Ajv2020;
  readonly #validators = new Map<string, ValidateFunction>();
  readonly #schemaIds = new Map<string, string>();
  readonly #schemas: SchemaObject[];
  #explaining?: Ajv2020;

  constructor(schemaDirectory: string) {
    this.#ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });
    const schemas = readdirSync(schemaDirectory)
      .filter((name) => name.endsWith(".schema.json"))
      .map((name) => {
        const path = join(schemaDirectory, name);
        const schema = readJson(path);
        if (!isMapping(schema)) throw new InputError(`${path} is not a JSON Schema`);
        return CHOICES.includes(name) ? withChoices(schema as SchemaObject) : (schema as SchemaObject);
      });
    this.#schemas = schemas;
    const accepted = <T>(register: () => T): T => {
      try {
        return register();
      } catch (error) {
        // AJV refuses a schema with a plain error, or with one about a reference. A wrong pattern is a SyntaxError.
        const refused = error instanceof Error && [Error, SyntaxError, Ajv2020.MissingRefError].includes(error.constructor as ErrorConstructor);
        if (!refused) throw error;
        throw new InputError(`${schemaDirectory}: ${error.message}`, {}, { cause: error });
      }
    };
    for (const schema of schemas) accepted(() => this.#ajv.addSchema(schema));
    for (const schema of schemas) {
      const name = String(schema.$id).split("/").at(-1);
      const validate = accepted(() => this.#ajv.getSchema(String(schema.$id)));
      if (name && validate) {
        this.#validators.set(name, validate);
        this.#schemaIds.set(name, String(schema.$id));
      }
    }
  }

  validate(schemaName: string, value: unknown): ErrorObject[] {
    let validate = this.#validators.get(schemaName);
    if (!validate && schemaName.includes("#")) {
      const separator = schemaName.indexOf("#");
      const id = this.#schemaIds.get(schemaName.slice(0, separator));
      // getSchema resolves registered references locally, including fragments.
      // https://ajv.js.org/api.html (getSchema)
      if (id) validate = this.#ajv.getSchema(id + schemaName.slice(separator));
      if (validate) this.#validators.set(schemaName, validate);
    }
    if (!validate) throw new InputError(`Unknown TypedMark schema: ${schemaName}`);
    return validate(shapeValue(value)) ? [] : [...(validate.errors ?? [])];
  }

  /** The values that a key can have, also when its definition stands in another place under one name. */
  #choices(definition: unknown): unknown[] | undefined {
    if (!isMapping(definition)) return undefined;
    if (Array.isArray(definition.enum)) return definition.enum;
    const name = typeof definition.$ref === "string" ? /#\/\$defs\/([^/]+)$/u.exec(definition.$ref)?.[1] : undefined;
    const named = this.#schemas.flatMap(({ $defs }) => (name !== undefined && isMapping($defs) && Object.hasOwn($defs, name) ? [$defs[name]] : []));
    return named.length === 1 && isMapping(named[0]) && Array.isArray(named[0].enum) ? named[0].enum : undefined;
  }

  /** The errors with the part of the schema that each one comes from, for a message. Its validator takes long to make, so only a wrong value makes it. */
  explain(schemaName: string, value: unknown): ErrorObject[] {
    if (!this.#explaining) {
      this.#explaining = new Ajv2020({ allErrors: true, verbose: true, strict: false, validateFormats: false });
      for (const schema of this.#schemas) this.#explaining.addSchema(schema);
    }
    const id = this.#schemaIds.get(schemaName);
    const validate = id === undefined ? undefined : this.#explaining.getSchema(id);
    if (!validate) throw new InputError(`Unknown TypedMark schema: ${schemaName}`);
    if (validate(shapeValue(value))) return [];
    return (validate.errors ?? []).map((error) => {
      if (error.keyword !== "required") return error;
      const properties: unknown = error.parentSchema?.properties;
      const choices = isMapping(properties) ? this.#choices(properties[error.params.missingProperty]) : undefined;
      return choices ? { ...error, params: { ...error.params, choices } } : error;
    });
  }
}

/** The numbers of a value that are integers above 2^53, such as `1e23`. */
function largeDecimals(value: unknown): Set<number> {
  const found = new Set<number>();
  const seen = new Set<unknown>();
  const pending = [value];
  while (pending.length) {
    const part = pending.pop();
    if (typeof part === "number" && Number.isInteger(part) && !Number.isSafeInteger(part)) found.add(part);
    if (part === null || typeof part !== "object" || seen.has(part)) continue;
    seen.add(part);
    for (const child of Object.values(part)) pending.push(child);
  }
  return found;
}

/** AJV's JavaScript object test also accepts native YAML containers as maps.
 * Validate their shape without changing the original model or opaque values.
 * A symbol matches no JSON type, but remains accepted by an unconstrained {}.
 */
function shapeValue(value: unknown): unknown {
  const seen = new WeakMap<object, unknown>();
  const pending: Array<{ source: object; target: object }> = [];
  // AJV has no bigint. Two integers must stay different there, and equal to the same decimal, because a list can ask for that.
  let numbers: Map<bigint, number> | undefined;
  /** For a number that an integer has, where to look for a free one. */
  const taken = new Map<number, number>();
  const take = (number: number) =>
    // Away from zero, so that it never gets the number of a small integer. Only the largest ones go back.
    void taken.set(number, number * (Math.abs(number) > 1e300 ? 1 - Number.EPSILON : 1 + Number.EPSILON));
  const free = (number: number): number => {
    const passed: number[] = [];
    for (let next = taken.get(number); next !== undefined; next = taken.get(number)) {
      passed.push(number);
      number = next;
    }
    for (const other of passed) taken.set(other, number);
    return number;
  };
  const numberOf = (integer: bigint): number => {
    if (!numbers) {
      numbers = new Map();
      for (const decimal of largeDecimals(value)) {
        numbers.set(digitsOfInteger(decimal), decimal);
        take(decimal);
      }
    }
    let number = numbers.get(integer);
    if (number === undefined) {
      number = free(Math.max(-Number.MAX_VALUE, Math.min(Number.MAX_VALUE, Number(integer))));
      numbers.set(integer, number);
      take(number);
    }
    return number;
  };
  const project = (item: unknown): unknown => {
    if (typeof item === "bigint") return numberOf(item);
    if (item === null || typeof item !== "object") return item;
    if (seen.has(item)) return seen.get(item);
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    if (!array && prototype !== null && prototype !== Object.prototype) {
      const marker = Symbol("non-JSON YAML value");
      seen.set(item, marker);
      return marker;
    }
    // Retain ordinary-object prototypes for AJV's deep equality helpers.
    const target = array ? new Array(item.length) : Object.create(prototype);
    seen.set(item, target);
    pending.push({ source: item, target });
    return target;
  };
  const result = project(value);
  // Avoid a call-stack limit on deep opaque metadata.
  while (pending.length) {
    const { source, target } = pending.pop()!;
    for (const [key, child] of Object.entries(source)) {
      Object.defineProperty(target, key, {
        value: project(child),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return result;
}
