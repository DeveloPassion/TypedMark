/*
 * The paths of a collection: names between forward slashes, on each platform. The functions give
 * the answers of `posix` in `node:path`, which an editor on a phone does not have.
 */

/** The last name of a path, without `suffix` when more than that is left. */
export function basename(path: string, suffix = ""): string {
  if (suffix && path === suffix) return "";
  const name = path.replace(/\/+$/u, "");
  const last = name.slice(name.lastIndexOf("/") + 1);
  return suffix && last !== suffix && last.endsWith(suffix) ? last.slice(0, -suffix.length) : last;
}

/** The path of the folder that has the last name: `.` for a name alone. */
export function dirname(path: string): string {
  const end = path.replace(/\/+$/u, "").lastIndexOf("/");
  if (end < 0) return path.startsWith("/") ? "/" : ".";
  // Two slashes at the start stay, because some systems give them a meaning.
  if (end <= 1 && path.startsWith("/")) return path.slice(0, end + 1);
  return path.slice(0, end);
}

/** The path without `.`, without empty names, and with each `..` applied. */
export function normalize(path: string): string {
  if (!path) return ".";
  const absolute = path.startsWith("/");
  const names: string[] = [];
  for (const name of path.split("/")) {
    if (name === "" || name === ".") continue;
    if (name !== "..") names.push(name);
    else if (names.length && names.at(-1) !== "..") names.pop();
    else if (!absolute) names.push(name);
  }
  const own = names.join("/");
  const end = own && path.endsWith("/") ? "/" : "";
  if (absolute) return `/${own}${end}`;
  return own ? `${own}${end}` : path.endsWith("/") ? "./" : ".";
}

export const join = (...parts: string[]): string => normalize(parts.filter(Boolean).join("/"));

/** The way from one folder to another one, both by their paths from the root. */
export function relative(from: string, to: string): string {
  const [source, target] = [from, to].map((path) =>
    normalize(path)
      .split("/")
      .filter((name) => name && name !== "."),
  );
  let shared = 0;
  while (shared < source!.length && source![shared] === target![shared]) shared++;
  return [...source!.slice(shared).map(() => ".."), ...target!.slice(shared)].join("/");
}
