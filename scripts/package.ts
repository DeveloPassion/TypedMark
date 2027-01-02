import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import root from "../package.json";

/*
 * The package that a person installs: the command `typedmark` for Node, in `dist/package/`, and the
 * same as one file in `dist/typedmark-<version>.tgz`, which is what goes on npm.
 */

const repository = resolve(import.meta.dirname, "..");
const dist = join(repository, "dist");
/** The first version with long-term support of the oldest line of Node that gets corrections. CI runs the package with it. */
const [NODE, MINOR] = [22, 11];

/** The package of an import: `ajv` for `ajv/dist/2020.js`. */
const packageOf = (path: string) =>
  path
    .split("/")
    .slice(0, path.startsWith("@") ? 2 : 1)
    .join("/");

/** Run npm, which is a script of the shell on Windows. So no argument can have a character that means something there. */
export function npm(...args: string[]): string {
  const windows = process.platform === "win32";
  const wrong = args.find((arg) => /["%!^&|<>\r\n]/u.test(arg));
  if (wrong !== undefined) throw new Error(`npm cannot get this argument safely: ${wrong}`);
  const given = windows ? args.map((arg) => `"${arg}"`) : args;
  const { status, stdout, stderr, error } = spawnSync("npm", given, { cwd: dist, encoding: "utf8", shell: windows, windowsHide: true });
  if (error || status !== 0) throw new Error(`npm ${args.join(" ")} failed: ${error ?? stderr}`);
  return stdout;
}

/** The command. It looks at the version first, because an older Node stops at an import, with an error that does not name the reason. */
const COMMAND = `#!/usr/bin/env node
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < ${NODE} || (major === ${NODE} && minor < ${MINOR})) {
  console.error("typedmark needs Node ${NODE}.${MINOR} or newer, and this is Node " + process.versions.node);
  process.exitCode = 1;
} else await import("./program.js");
`;

/** Build the package, and give the path of its archive. */
export async function makePackage(): Promise<string> {
  const target = join(dist, "package");
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  const { metafile } = await build({
    absWorkingDir: repository,
    entryPoints: { program: "src/cli.ts", "sandbox-process": "src/mcp/sandbox-process.ts" },
    outdir: join(target, "lib"),
    bundle: true,
    format: "esm",
    platform: "node",
    target: `node${NODE}`,
    charset: "utf8",
    // The dependencies come from npm, each with its license.
    packages: "external",
    define: { TYPEDMARK_PACKAGE: "true" },
    metafile: true,
    logLevel: "warning",
  });
  const imports = Object.values(metafile.outputs).flatMap((output) => output.imports.filter(({ external }) => external));
  const names = [...new Set(imports.map(({ path }) => path).filter((path) => !path.startsWith("node:")))].map(packageOf);
  const versions: Record<string, string> = root.dependencies;
  const dependencies = Object.fromEntries(
    [...new Set(names)].sort().map((name) => {
      const version = versions[name];
      if (!version || !/^\d+\.\d+\.\d+$/u.test(version)) throw new Error(`package.json has no exact version of ${name}`);
      return [name, version];
    }),
  );
  writeFileSync(join(target, "lib/cli.js"), COMMAND);
  const manifest = {
    name: "typedmark",
    version: root.version,
    description: "Read, check, and change collections of TypedMark notes",
    keywords: ["typedmark", "markdown", "notes", "frontmatter", "validation", "obsidian", "mcp"],
    license: root.license,
    author: "Sébastien Dubois (https://dsebastien.net)",
    homepage: "https://github.com/DeveloPassion/TypedMark#readme",
    repository: { type: "git", url: "git+https://github.com/DeveloPassion/TypedMark.git" },
    bugs: "https://github.com/DeveloPassion/TypedMark/issues",
    type: "module",
    bin: { typedmark: "lib/cli.js" },
    engines: { node: `>=${NODE}.${MINOR}` },
    dependencies,
  };
  writeFileSync(join(target, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  cpSync(join(repository, "docs/package.md"), join(target, "README.md"));
  cpSync(join(repository, "LICENSE"), join(target, "LICENSE"));
  cpSync(join(repository, "schemas"), join(target, "schemas"), { recursive: true });
  for (const name of readdirSync(dist)) if (name.endsWith(".tgz")) rmSync(join(dist, name));
  npm("pack", target, "--pack-destination", dist);
  return join(dist, `typedmark-${root.version}.tgz`);
}

if (import.meta.main) console.log(await makePackage());
