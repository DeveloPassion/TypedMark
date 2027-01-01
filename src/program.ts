import { dirname, join } from "node:path";
import { version } from "../package.json";

/*
 * What this program is on the machine: the command `typedmark` of an installed package, or the source
 * files of a clone. Only this module knows it: how a person calls the program, and where its other files are.
 */

/** `scripts/package.ts` puts a value here. A clone has none. */
declare const TYPEDMARK_PACKAGE: true | undefined;
const installed = typeof TYPEDMARK_PACKAGE !== "undefined";

export const VERSION = version;

/** How a person calls the program. In a clone, the folder of the clone is the current one. */
export const PROGRAM = installed ? "typedmark" : "bun src/cli.ts";

// `src/` in a clone and `lib/` in the package stand at the same place beside `schemas/`.
const here = import.meta.dirname;
/** The JSON Schemas that come with the program. */
export const SCHEMAS = join(here, "../schemas");
/** The program of the sandbox process. */
export const SANDBOX = installed ? join(here, "sandbox-process.js") : join(here, "mcp/sandbox-process.ts");

const slash = (path: string) => path.replaceAll("\\", "/");
/** The command that puts the old files of a collection back. It works from each folder. */
export function recoveryCommand(collectionRoot: string): string {
  // Bun reads settings from the folder where it starts, and that one can be the collection. Node reads none.
  const program = installed ? PROGRAM : `bun --cwd ${JSON.stringify(slash(dirname(here)))} src/cli.ts`;
  return `${program} update ${JSON.stringify(slash(collectionRoot))} --recover`;
}
