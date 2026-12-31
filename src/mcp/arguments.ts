import { InputError } from "../errors";
import { integerOf } from "../exact-reading";

type Data = Record<string, unknown>;

/** How a message names the place of a value. */
type Place = string;
const wrong = (place: Place, expected: string): never => {
  throw new InputError(`${place} must be ${expected}`);
};

/** The deepest value that a note or a query can sensibly have. The engine reads a value level by level on its stack. */
const DEPTH = 64;

const isObject = (raw: unknown): raw is Data => raw !== null && typeof raw === "object" && !Array.isArray(raw);
/** The sandbox puts an "s" before each text. See its prelude. */
const isText = (raw: unknown): raw is string => typeof raw === "string" && raw.startsWith("s");
/** The sandbox sends undefined like this. */
export const ABSENT = "u";

function textOf(raw: unknown, place: Place): string {
  if (!isText(raw)) return wrong(place, "a text");
  // A file cannot hold half of a character, so a write would put another one there.
  if (!raw.isWellFormed()) throw new InputError(`${place} has a half of a surrogate pair, which is no character`);
  return raw.slice(1);
}
function entriesOf(raw: unknown, place: Place): Array<[string, unknown]> {
  const entries = Object.entries(isObject(raw) ? raw : wrong(place, "an object"));
  for (const [key] of entries) {
    // The engine copies values from object to object, and there this key is no key.
    if (key === "__proto__") throw new InputError(`${place}: __proto__ cannot be the name of a field`);
    if (!key.isWellFormed()) throw new InputError(`${place}: a name has a half of a surrogate pair, which is no character`);
  }
  return entries;
}

/** A value of JSON, with a bigint for each integer above 2^53. */
function valueOf(raw: unknown, place: Place, depth = 0): unknown {
  if (depth > DEPTH) throw new InputError(`${place} is more than ${DEPTH} levels deep`);
  if (isText(raw)) return textOf(raw, place);
  if (raw === ABSENT) throw new InputError(`${place} is undefined. Give null for an empty value`);
  if (typeof raw === "string") {
    if (!/^n-?[0-9]+$/u.test(raw)) throw new InputError(`${place} is no value of JSON`);
    return integerOf(BigInt(raw.slice(1)));
  }
  if (typeof raw === "number" && Number.isInteger(raw) && !Number.isSafeInteger(raw))
    throw new InputError(`${place}: ${raw} is above 2^53, and JavaScript can have rounded it. Give a BigInt with each digit, such as 9007199254740993n`);
  if (Array.isArray(raw)) return raw.map((item, index) => valueOf(item, `${place}[${index}]`, depth + 1));
  if (!isObject(raw)) return raw;
  return Object.fromEntries(entriesOf(raw, place).map(([key, item]) => [key, valueOf(item, `${place}.${key}`, depth + 1)]));
}
/** The types that a parameter can have: how TypeScript writes them, and how a value from the sandbox is read. */
export const TYPES = {
  text: { typescript: "string", read: textOf },
  flag: { typescript: "boolean", read: (raw: unknown, place: Place) => (typeof raw === "boolean" ? raw : wrong(place, "true or false")) },
  line: {
    typescript: "number",
    read: (raw: unknown, place: Place) => (Number.isSafeInteger(raw) && (raw as number) > 0 ? raw : wrong(place, "the number of a line, from 1")),
  },
  texts: {
    typescript: "string[]",
    read: (raw: unknown, place: Place) =>
      (Array.isArray(raw) ? raw : wrong(place, "a list of texts")).map((item: unknown, index: number) => textOf(item, `${place}[${index}]`)),
  },
  names: {
    typescript: "Record<string, string>",
    read: (raw: unknown, place: Place) => Object.fromEntries(entriesOf(raw, place).map(([key, item]) => [key, textOf(item, `${place}.${key}`)])),
  },
  values: {
    typescript: "Record<string, Value>",
    read: (raw: unknown, place: Place) => Object.fromEntries(entriesOf(raw, place).map(([key, item]) => [key, valueOf(item, `${place}.${key}`)])),
  },
  items: {
    typescript: "Record<string, Value[]>",
    read: (raw: unknown, place: Place) =>
      Object.fromEntries(
        entriesOf(raw, place).map(([key, items]) => {
          const own = `${place}.${key}`;
          return [key, (Array.isArray(items) ? items : wrong(own, "a list of items")).map((item: unknown, index: number) => valueOf(item, `${own}[${index}]`))];
        }),
      ),
  },
  move: {
    typescript: "Move",
    read: (raw: unknown, place: Place) =>
      Object.fromEntries(entriesOf(raw, place).flatMap(([key, item]) => (item === ABSENT ? [] : [[key, valueOf(item, `${place}.${key}`)]]))),
  },
  query: {
    typescript: "Query",
    read: (raw: unknown, place: Place) => {
      if (!isObject(raw)) return wrong(place, "an object");
      return valueOf(raw, place);
    },
  },
};

export interface Parameter {
  name: string;
  type: keyof typeof TYPES;
  about: string;
  optional?: true;
}
export interface Signature {
  name: string;
  /** What the call needs, by its place. */
  parameters: Parameter[];
  /** What it can have, in one object behind them. */
  options?: Parameter[];
  returns: string;
}

const typed = ({ name, type, optional }: Parameter) => `${name}${optional ? "?" : ""}: ${TYPES[type].typescript}`;
export function signatureOf({ name, parameters, options, returns }: Signature): string {
  const all = [...parameters.map(typed), ...(options ? [`options?: { ${options.map((option) => typed({ ...option, optional: true })).join("; ")} }`] : [])];
  return `typedmark.${name}(${all.join(", ")}): ${returns}`;
}

/** The arguments of one call by their names, from the JSON that the sandbox sent. A wrong one is an answer, and never a guess. */
export function readArguments(signature: Signature, given: string): Data {
  const { name, parameters, options = [] } = signature;
  const values = JSON.parse(given) as unknown[];
  const read: Data = {};
  try {
    if (values.length > parameters.length + (options.length ? 1 : 0)) throw new InputError(`${name} got ${values.length} arguments, which are too many`);
    parameters.forEach((parameter, index) => {
      const raw = values[index] ?? ABSENT;
      if (raw === ABSENT) throw new InputError(`${name} needs ${parameter.name}, ${parameter.about}`);
      read[parameter.name] = TYPES[parameter.type].read(raw, parameter.name);
    });
    const more = values[parameters.length] ?? ABSENT;
    for (const [key, raw] of more === ABSENT ? [] : entriesOf(more, "options")) {
      const option = options.find((candidate) => candidate.name === key);
      if (!option) throw new InputError(`${name} has no option ${JSON.stringify(key)}`);
      if (raw !== ABSENT) read[key] = TYPES[option.type].read(raw, key);
    }
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    throw new InputError(`${error.message}. The call is ${signatureOf(signature)}`, error.details, { cause: error });
  }
  return read;
}
