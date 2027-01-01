import { oneLine } from "./field-values";
import { PROGRAM, VERSION } from "./program";
import { editDistance } from "./suggest-types";

/*
 * What each command takes and does, once: the check of the arguments and the help both come from here.
 * `[...]` can be left out, `...` can be given again, and `a|b` without spaces are the only values.
 * Each command but `capabilities` takes `--schemas` too, so the table does not repeat it.
 */
const FORMS: ReadonlyArray<readonly [command: string, syntax: string, about: string, more?: string]> = [
  ["capabilities", "", "Show the versions, extensions, and operations of this tool"],
  [
    "validate",
    "<collection> [--mode system_definition|instantiated_collection|both] [--scope core|full] [--note <note> | --summary]",
    "Check a collection, and report each finding",
  ],
  ["describe", "<collection> [--language <tag>]", "Say what a collection holds: its types, views, and findings in numbers"],
  ["read", "<collection> <note>", "Show one note with its values, links, and findings"],
  ["view", "<collection> <view-id> [--format text|json] [--language <tag>]", "Show a saved view"],
  ["query", "<collection> --query <descriptor.json> --query-version <exact-version>", "Find notes with a query from a file"],
  ["effective-schema", "<collection> <note-type>", "Show the complete schema of a note type"],
  ["translations", "<collection> --language <tag>", "List what a language does not translate yet"],
  ["mcp", "<collection> [--write]", "Serve a collection to an AI assistant over MCP"],
  ["create", "<collection> <note-type> [--set <field=yaml>]... [--name <name>] [--write]", "Create a note from its type"],
  [
    "edit",
    "<collection> <note-path> [--set <field=yaml>]... [--unset <field>]... [--add <field=item>]... [--remove <field=item>]... [--only-note] [--write]",
    "Change values of a note",
  ],
  [
    "rename",
    "<collection> <note-path> <new-path> [--set <field=yaml>]... [--unset <field>]... [--add <field=item>]... [--remove <field=item>]... [--only-note] [--write]",
    "Give a note another path, and rewrite the links to it",
  ],
  [
    "retype",
    "<collection> <note-path> --to <note-type> [--map <source=target>]... [--set <field=yaml>]... [--accept <other-note>]... [--write]",
    "Give a note another type",
  ],
  [
    "set-item",
    "<collection> <note-path> --line <line> --digest <digest> [--status <character>] [--checked true|false] [--write]",
    "Change the status of a checklist item",
  ],
  [
    "move",
    "<collection> <view-id> <note-path> --digest <digest> [--column <value>] [--lane <value>] [--before <note>] [--after <note>] [--first] [--last] [--under <note>] [--from <note>] [--root] [--dimension <column>] [--day <day>] [--backlog] [--shift <days>] [--start <day>] [--end <day>] [--write]",
    "Move a row of a view that a person can change",
  ],
  [
    "capture",
    "<collection> <note-path> [--text <text> | --file <markdown-file>] [--heading <heading>] [--add-heading] [--digest <digest>] [--write]",
    "Add text to a note, at the end of a section",
    "Without --heading, the text goes under the heading that the type of the note names with capture_h2. --add-heading adds a heading that the type does\nnot name. A text that starts with two dashes is written --text=<text>. <digest> is digest in the answer without --write: give it back, and only the\ntext of the note that you saw gets the new one.",
  ],
  [
    "delete",
    "<collection> <note-path> [--digest <digest>] [--accept <list>] [--write]",
    "Remove the file of a note for good; `edit --set deleted=true` only marks it",
    "<list> is left.accept in the answer without --write. It names the links and the files that stay behind, and the text of the note. <digest> is digest\nin that answer: give it back when nothing stays behind, and only the text that you saw goes away.",
  ],
  [
    "repair",
    "<collection> [--note <note>] [--type <note-type>] [--rule <rule-id>]... [--field <field>] [--tag <tag>] [--skip <note-path>]... [--write]",
    "Apply the fixes that validate shows",
  ],
  ["refresh", "<collection> [--note <note>] [--expansion <id>] [--write]", "Bring outdated expansions up to date"],
  ["suggest-types", "<collection> [--write]", "Suggest a type for each note without one"],
  ["rename-metadata", "<collection> <new-name> [--write]", "Give the metadata directory another name"],
  ["adopt", "<folder> --system <system>... --name <collection-name> --description <text> [--starters] [--write]", "Make a folder of notes a collection"],
  ["instantiate", "<system> <target> --name <collection-name> [--description <text>]", "Make a new collection from a system"],
  ["compose", "<target> --name <collection-name> --description <text> --source <system> --source <system>...", "Make a new collection from several systems"],
  [
    "add",
    "<collection> --system <system> [--starters] [--keep <path>]... [--take <path>]... [--replace <file=reviewed-file>]... [--apply-set <property-set>]... [--exclude-set <property-set>]... [--write]",
    "Add a system to a collection",
  ],
  [
    "update",
    "<collection> --from <old-system> --to <new-system> [--source <other-system>]... [--keep <file>]... [--take <file>]... [--replace <file=reviewed-file>]... [--drop <type.field>]... [--value <type.field=yaml>]... [--write]",
    "Move a collection to a newer release of its system",
  ],
  // It reads no system, so an option of the plan beside it is a mistake.
  ["update", "<collection> --recover", "Put the old files back after a write that stopped"],
  ["upgrade", "<collection-or-system> [--write]", "Raise a collection or a system to the latest line of the specification"],
  ["migration-readiness", "<system> --from <version>", "Say whether the history of a system is enough for an automatic update"],
  ["run-vector", "<vector> [--edition <version>]", "Compare a conformance vector with its expected report"],
];
const syntaxOf = (command: string, syntax: string) => (command === "capabilities" ? syntax : `${syntax} [--schemas <directory>]`);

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
const formsOf = (command: string) => FORMS.filter(([name]) => name === command).map(([, syntax]) => formOf(command, syntaxOf(command, syntax)));

/** What `--help` and `--version` print. Undefined for a call that does something else. */
export function informationOf([command = "", ...args]: readonly string[]): string | undefined {
  if (command === "--version") return VERSION;
  if (command === "--help") return overview();
  // No value starts with two dashes, so before a separate `--` this can only be the option.
  const end = args.indexOf("--");
  const about = FORMS.filter(([name]) => name === command);
  return about.length && (end < 0 ? args : args.slice(0, end)).includes("--help") ? about.map(helpOf).join("\n\n") : undefined;
}
function overview(): string {
  const names = FORMS.map(([command, syntax]) => formOf(command, syntax).name);
  const width = Math.max(...names.map(({ length }) => length));
  return [
    `Usage: ${PROGRAM} <command> ...`,
    "",
    ...FORMS.map(([, , about], index) => `  ${names[index]!.padEnd(width)}  ${about}`),
    "",
    `What a command takes: ${PROGRAM} <command> --help. The version: ${PROGRAM} --version.`,
    "A command that takes --write changes no file without it.",
  ].join("\n");
}
/** One form of a command, with each option on a line of its own. */
function helpOf([command, syntax, about, more]: (typeof FORMS)[number]): string {
  const [places = "", ...options] = syntaxOf(command, syntax).split(/ (?=\[?--)(?<!\| )/u);
  return [`Usage: ${`${PROGRAM} ${command} ${places}`.trim()}`, ...options.map((option) => `         ${option}`), "", about, ...(more ? ["", more] : [])].join(
    "\n",
  );
}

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
 * a path can start with two dashes. The value of an option is the next argument, or it follows a `=`.
 */
export function parseCall([command = "", ...args]: readonly string[]): Call {
  const [plain, ...others] = formsOf(command);
  if (!plain) return refuseCommand(command);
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
    // A value behind the first `=` belongs to the option, whatever it starts with.
    const [name, attached] = argument.split(/=(.*)/su) as [string, string | undefined];
    const option = form.options.get(name) ?? refuseOption(name);
    const earlier = values.get(name);
    if (!option.valued) {
      if (attached !== undefined) refuse(`${form.name}: ${name} takes no value`);
      values.set(name, []);
      continue;
    }
    const value = attached ?? given[++index];
    // Another option is no value. The value of a field can start with two dashes, after its `=`.
    if (!value || (attached === undefined && (value === "--" || form.options.has(value)))) return refuse(`${form.name}: ${name} needs a value`);
    if (value.startsWith("--") && (option.path || attached === undefined)) return refuseDashes(name, option, value);
    if (option.values && !option.values.includes(value)) refuse(`${form.name}: ${name} must be ${listed(option.values)}`);
    if (earlier && !option.many) refuse(`${form.name} takes ${name} only once`);
    values.set(name, [...(earlier ?? []), value]);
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
    const right = path ? `Write the path as ${oneLine(`./${value}`)}` : `Write it as ${JSON.stringify(oneLine(`${name}=${value}`))}`;
    return refuse(`${form.name}: the value of ${name} cannot start with two dashes. ${right}`);
  }
  function refuseOption(name: string): never {
    const meant = nearby(name);
    const path = /[./\\]/u.test(name) && form.places ? ` Write a path that starts with -- as ${oneLine(`./${name}`)}.` : "";
    return refuse(`${form.name} has no option ${oneLine(name)}.${path} ${meant ? `Did you mean ${meant}?` : takes}`);
  }
}

function refuseCommand(given: string): never {
  const all = `${PROGRAM} --help shows all commands`;
  if (!given) return refuse(`This call has no command. ${all}`);
  const names = FORMS.map(([command]) => command);
  const meant = near(given, names);
  return refuse(`There is no command ${JSON.stringify(oneLine(given))}. ${meant ? `Did you mean ${meant}? ` : ""}${all}`);
}
function refuse(message: string): never {
  throw new UsageError(message);
}
const listed = (values: readonly string[]) => (values.length < 3 ? values.join(" or ") : `${values.slice(0, -1).join(", ")}, or ${values.at(-1)}`);
