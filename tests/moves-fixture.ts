import { resolve } from "node:path";
import { stringify } from "yaml";
import { bytesOf, textOf } from "../src/bytes";
import { changeOf } from "../src/change";
import { digest } from "../src/digest";
import { type EditPlan, planEdit } from "../src/edits";
import { schemasIn } from "../src/folder";
import { type Move, type MovePlan, planMove } from "../src/moves";
import { OpenCollection } from "../src/open-collection";
import type { Presentation, PresentedRow, PresentedTreeNode } from "../src/present";

const registry = schemasIn(resolve(import.meta.dir, "../../TypedMarkSpecification/schema/json-schema"));
export const NOW = "2027-01-02T03:04:05Z";
export const WRITTEN = "2027-01-02T03:04:05+00:00";
const runtime = { instant: () => NOW, uuid: () => "" };
export type Files = Record<string, string | object>;

/** A collection in memory in which a test moves rows, as a program with a view does. */
export class Moving {
  readonly #open = new OpenCollection(registry);
  readonly files = new Map<string, string>();
  constructor(files: Files) {
    for (const [path, content] of Object.entries(files)) this.write(path, typeof content === "string" ? content : `---\n${stringify(content)}---\n`);
  }
  write(path: string, content: string) {
    this.files.set(path, content);
    this.#open.set(path, bytesOf(content));
  }
  delete(path: string) {
    this.files.delete(path);
    this.#open.delete(path);
  }
  reading = (interrupted?: string) => this.#open.reading({ windows: false, folder: "", ...(interrupted ? { interrupted } : {}) });
  view = (id: string): Presentation => this.#open.present(id);
  read = (path: string) => this.files.get(path)!;
  /** The value of a key as the file has it, without the key. */
  stored = (path: string, key: string) => new RegExp(`^${key}:(.*(?:\\n(?: |- ).*)*)$`, "mu").exec(this.read(path))?.[1]!.trimStart();
  findings = () => this.#open.model().report.results.map(({ code, path }) => `${code} ${path}`);
  move = (view: string, path: string, move: Move, seen?: string): MovePlan =>
    planMove(this.reading(), { view, path, digest: seen ?? digest(bytesOf(this.files.get(path) ?? "")), move, runtime });
  edit = (request: Parameters<typeof planEdit>[1]) => planEdit(this.reading(), { ...request, runtime });
  apply(plan: EditPlan) {
    const { files, removed } = changeOf(this.reading(), plan);
    for (const { path } of removed) this.delete(path);
    for (const { path, content } of files) this.write(path, textOf(content));
  }
  /** Plan and write a move. It gives the reasons when there are some, and else the paths that changed. */
  do(view: string, path: string, move: Move): string[] {
    const plan = this.move(view, path, move);
    if (plan.unresolved.length) return plan.unresolved.map(({ rule }) => rule);
    this.apply(plan);
    return plan.files.map((file) => file.path);
  }
}

const name = (row: PresentedRow) => row.path.replace(/^.*\/|\.md$/gu, "");
/** The cards of each column, lane by lane. */
export const cards = ({ lanes }: Presentation): Record<string, string> =>
  Object.fromEntries(
    lanes!.flatMap((lane) => lane.columns.map((column) => [`${lane.label ? `${lane.label}/` : ""}${column.label}`, column.rows.map(name).join(" ")])),
  );
/** A tree as `A(B C(D))`, with a context row in brackets. */
export const outline = ({ tree }: Presentation): string => {
  const show = (node: PresentedTreeNode): string =>
    `${node.context ? `[${name(node)}]` : name(node)}${node.children.length ? `(${node.children.map(show).join(" ")})` : ""}`;
  return tree!.map(show).join(" ");
};
export const days = ({ days }: Presentation): Record<string, string> =>
  Object.fromEntries(days!.map(({ day, entries }) => [day, entries.map((entry) => `${name(entry)}:${entry.column}`).join(" ")]));

export const LINE = "0.5.0";
const extensions = {
  "typedmark:reuse": "0.1.0",
  "typedmark:queries": "0.1.0",
  "typedmark:views": "0.1.0",
  "typedmark:expressions": "0.1.0",
  "typedmark:expansion": "0.1.0",
};
export const config = (more: object = {}, line = LINE) => ({ specification_version: line, name: "moves", description: "Moves.", extensions, ...more });
export const schema = (folder: string, frontmatter: object, more: object = {}, line = LINE) => ({
  specification_version: line,
  description: "A type.",
  storage: { folder_pattern: folder, note_name_pattern: "{title}" },
  frontmatter,
  ...more,
});
/** A view with a column for each field, in the order of the titles. */
export const view = (id: string, types: string[], fields: string[], presentation: object, query: object = {}, line = LINE) => ({
  specification_version: line,
  view: id,
  description: "A view.",
  query: {
    specification_version: line,
    note_types: types,
    select: ["title", ...fields].map((field) => ({ kind: "field", field, as: field })),
    order_by: [{ column: "title" }],
    ...query,
  },
  presentation: { fields: [{ column: "title" }], ...presentation },
});
export const note = (title: string, values: object = {}, type = "task") => ({ note_type: type, title, updated_at: "2026-01-01T00:00:00+00:00", ...values });
