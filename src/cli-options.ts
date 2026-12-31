import { oneLine } from "./field-values";
import { editDistance } from "./suggest-types";

/*
 * What each command takes, once: the check of the arguments and the usage text both come from
 * here. `[...]` can be left out, `...` can be given again, and `a|b` without spaces are the only values.
 */
const FORMS: ReadonlyArray<readonly [command: string, syntax: string]> = [
  ["capabilities", ""],
  ["query", "<collection> --query <descriptor.json> --query-version <exact-version> --schemas <directory>"],
  ["validate", "<collection> --schemas <directory> [--mode system_definition|instantiated_collection|both] [--scope core|full] [--note <note> | --summary]"],
  ["describe", "<collection> --schemas <directory> [--language <tag>]"],
  ["read", "<collection> <note> --schemas <directory>"],
  ["mcp", "<collection> --schemas <directory> [--write]"],
  ["run-vector", "<vector> --schemas <directory> [--edition <version>]"],
  ["instantiate", "<system> <target> --name <collection-name> [--description <text>] --schemas <directory>"],
  ["compose", "<target> --name <collection-name> --description <text> --source <system> --source <system>... --schemas <directory>"],
  ["migration-readiness", "<system> --from <version> --schemas <directory>"],
  [
    "update",
    "<collection> --from <old-system> --to <new-system> --schemas <directory> [--source <other-system>]... [--keep <file>]... [--take <file>]... [--replace <file=reviewed-file>]... [--drop <type.field>]... [--value <type.field=yaml>]... [--write]",
  ],
  ["adopt", "<folder> --system <system>... --name <collection-name> --description <text> --schemas <directory> [--starters] [--write]"],
  // It reads no system, so an option of the plan beside it is a mistake. A caller can give the schemas to every command.
  ["update", "<collection> --recover [--schemas <directory>]"],
  [
    "add",
    "<collection> --system <system> --schemas <directory> [--starters] [--keep <path>]... [--take <path>]... [--replace <file=reviewed-file>]... [--apply-set <property-set>]... [--exclude-set <property-set>]... [--write]",
  ],
  ["upgrade", "<collection-or-system> --schemas <directory> [--write]"],
  ["effective-schema", "<collection> <note-type> --schemas <directory>"],
  ["suggest-types", "<collection> --schemas <directory> [--write]"],
  ["view", "<collection> <view-id> --schemas <directory> [--format text|json] [--language <tag>]"],
  ["translations", "<collection> --language <tag> --schemas <directory>"],
  [
    "retype",
    "<collection> <note-path> --to <note-type> --schemas <directory> [--map <source=target>]... [--set <field=yaml>]... [--accept <other-note>]... [--write]",
  ],
  ["create", "<collection> <note-type> [--set <field=yaml>]... [--name <name>] --schemas <directory> [--write]"],
  [
    "edit",
    "<collection> <note-path> [--set <field=yaml>]... [--unset <field>]... [--add <field=item>]... [--remove <field=item>]... --schemas <directory> [--only-note] [--write]",
  ],
  [
    "rename",
    "<collection> <note-path> <new-path> [--set <field=yaml>]... [--unset <field>]... [--add <field=item>]... [--remove <field=item>]... --schemas <directory> [--only-note] [--write]",
  ],
  ["set-item", "<collection> <note-path> --line <line> --digest <digest> [--status <character>] [--checked true|false] --schemas <directory> [--write]"],
  [
    "move",
    "<collection> <view-id> <note-path> --digest <digest> [--column <value>] [--lane <value>] [--before <note>] [--after <note>] [--first] [--last] [--under <note>] [--from <note>] [--root] [--dimension <column>] [--day <day>] [--backlog] [--shift <days>] [--start <day>] [--end <day>] --schemas <directory> [--write]",
  ],
  ["refresh", "<collection> --schemas <directory> [--note <note>] [--expansion <id>] [--write]"],
  ["rename-metadata", "<collection> <new-name> --schemas <directory> [--write]"],
  [
    "repair",
    "<collection> --schemas <directory> [--note <note>] [--type <note-type>] [--rule <rule-id>]... [--field <field>] [--tag <tag>] [--skip <note-path>]... [--write]",
  ],
];

interface Option {
  /** The value is a path that a caller can write with `./`. */
  path: boolean;
  /** It takes a value; `values` are the only ones. */
  valued: boolean;
  values?: string[];
  required: boolean;
  many: boolean;
}
interface Form {
  /** The command, with the flag that chooses this form of it. */
  name: string;
  syntax: string;
  places: number;
  options: Map<string, Option>;
}

/** The arguments are wrong. The message is one line for the caller. */
export class UsageError extends Error {}

export interface Call {
  command: string;
  /** The arguments without an option, in their order. */
  places: string[];
  has(option: string): boolean;
  /** The value of an option; undefined when it is not given. */
  option(name: string): string | undefined;
  /** The value of an option that the command cannot go without. */
  needed(name: string): string;
  /** Every value of an option that can be given more than once. */
  all(name: string): string[];
}

function formOf(command: string, syntax: string): Form {
  const options = new Map<string, Option>();
  const pattern = /(\[|\| )?(--[a-z-]+)(?: (<[^>]+>|[a-z_]+(?:\|[a-z_]+)+))?\]?(\.\.\.)?/gu;
  for (const [, optional, name, value, more] of syntax.matchAll(pattern))
    options.set(name!, {
      path: /note>|directory>|system>|\.json>/u.test(value ?? ""),
      valued: value !== undefined,
      ...(value?.includes("|") ? { values: value.split("|") } : {}),
      required: !optional,
      many: more !== undefined || options.has(name!),
    });
  const mark = [...options].find(([, { valued, required }]) => required && !valued)?.[0];
  const places = syntax.replace(pattern, "").match(/<[^>]+>/gu)?.length ?? 0;
  return { name: mark ? `${command} ${mark}` : command, syntax, places, options };
}
const formsOf = (command: string) => FORMS.filter(([name]) => name === command).map(([, syntax]) => formOf(command, syntax));

export const usage = (): string => `Usage: bun src/cli.ts ${FORMS.map(([command, syntax]) => `${command} ${syntax}`.trim()).join(" | ")}`;

/** The option that a caller can have meant: one with a typing mistake, or the start of its name. */
function near(name: string, known: Iterable<string>): string | undefined {
  const plain = (text: string) => text.toLowerCase().replace(/[^a-z]/gu, "");
  const given = plain(name);
  const found = [...known].flatMap((option) => {
    const own = plain(option);
    const distance = given.length > 2 && own.startsWith(given) ? 0 : editDistance(given, own);
    return distance <= Math.max(1, Math.floor(own.length / 3)) && distance < given.length ? [{ option, distance }] : [];
  });
  return found.sort((left, right) => left.distance - right.distance)[0]?.option;
}

/**
 * Read the arguments of a call. Each one must be known to the command: one that is left out
 * without a word can change what is written. After a separate `--`, each argument is a place, so
 * a path can start with two dashes. Undefined for an unknown command.
 */
export function parseCall([command = "", ...args]: readonly string[]): Call | undefined {
  const [plain, ...others] = formsOf(command);
  if (!plain) return undefined;
  const end = args.indexOf("--");
  const given = end < 0 ? args : args.slice(0, end);
  const form = others.find(({ name }) => given.includes(name.slice(command.length + 1))) ?? plain;
  const known = new Set([plain, ...others].flatMap(({ options }) => [...options.keys()]));
  const nearby = (name: string) => near(name, form === plain ? known : form.options.keys());
  const takes = `It takes ${form.syntax || "no argument"}`;
  const values = new Map<string, string[]>();
  const places: string[] = [];
  for (let index = 0; index < given.length; index++) {
    const argument = given[index]!;
    if (!argument.startsWith("--")) {
      places.push(argument);
      continue;
    }
    const option = form.options.get(argument) ?? refuseOption(argument);
    const earlier = values.get(argument);
    if (!option.valued) {
      values.set(argument, []);
      continue;
    }
    const value = given[++index];
    // Another option is no value. The value of a field can start with two dashes, after its `=`.
    if (!value || value === "--" || form.options.has(value)) return refuse(`${form.name}: ${argument} needs a value`);
    if (value.startsWith("--")) return refuseDashes(argument, option, value);
    if (option.values && !option.values.includes(value)) refuse(`${form.name}: ${argument} must be ${listed(option.values)}`);
    if (earlier && !option.many) refuse(`${form.name} takes ${argument} only once`);
    values.set(argument, [...(earlier ?? []), value]);
  }
  if (end >= 0) places.push(...args.slice(end + 1));
  if (places.length > form.places) {
    const surplus = places[form.places]!;
    const late = end < 0 ? undefined : args.slice(end + 1).find((argument) => form.options.has(argument));
    if (late) refuse(`${form.name}: ${late} is after the separate --, where each argument is a path or a name. Options go before it`);
    const meant = surplus.startsWith("-") ? nearby(surplus) : undefined;
    const why = meant ? `Did you mean ${meant}?` : "A value with a space needs quotes around it";
    refuse(`${form.name} does not take the argument ${JSON.stringify(oneLine(surplus))}. ${form.places ? why : takes}`);
  }
  const incomplete = places.length < form.places || places.includes("") || [...form.options].some(([name, { required }]) => required && !values.has(name));
  if (incomplete) refuse(`${command} requires ${form.syntax}`);
  const read = (name: string): string[] | undefined => {
    // A command that asks for an option which its syntax does not have is a defect of this tool.
    if (!known.has(name)) throw new Error(`The syntax of ${command} has no ${name}`);
    return values.get(name);
  };
  return {
    command,
    places,
    has: (name) => read(name) !== undefined,
    option: (name) => read(name)?.[0],
    needed: (name) => read(name)![0]!,
    all: (name) => read(name) ?? [],
  };

  function refuseDashes(name: string, { path }: Option, value: string): never {
    return refuse(`${form.name}: the value of ${name} cannot start with two dashes${path ? `. Write the path as ${oneLine(`./${value}`)}` : ""}`);
  }
  function refuseOption(argument: string): never {
    const [name, value] = argument.split(/=(.*)/su) as [string, string | undefined];
    const option = form.options.get(name);
    if (option?.valued && value!.startsWith("--")) return refuseDashes(name, option, value!);
    if (option?.valued) return refuse(`${form.name}: ${name} takes its value as the next argument: ${name} ${JSON.stringify(oneLine(value!))}`);
    if (option) return refuse(`${form.name}: ${name} takes no value`);
    const meant = nearby(name);
    const path = /[./\\]/u.test(name) && form.places ? " A path that starts with -- goes at the end, after a separate --." : "";
    return refuse(`${form.name} has no option ${oneLine(name)}.${path} ${meant ? `Did you mean ${meant}?` : takes}`);
  }
}

function refuse(message: string): never {
  throw new UsageError(message);
}
const listed = (values: readonly string[]) => (values.length < 3 ? values.join(" or ") : `${values.slice(0, -1).join(", ")}, or ${values.at(-1)}`);
