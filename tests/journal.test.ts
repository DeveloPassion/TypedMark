import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { digest, type FileChange, interruption, recoverFiles, WORK, writeFiles } from "../src/journal";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function folder(files: Record<string, string> = {}): string {
  const root = fs.mkdtempSync(join(tmpdir(), "typedmark-journal-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) put(root, path, content);
  return root;
}
function put(root: string, path: string, content: string) {
  fs.mkdirSync(dirname(join(root, path)), { recursive: true });
  fs.writeFileSync(join(root, path), content);
}
/** Each file with its content, and each folder. */
function state(root: string): Record<string, string> {
  const entries = fs.readdirSync(root, { recursive: true, withFileTypes: true }).map((entry): [string, string] => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(root.length + 1).replaceAll("\\", "/"), entry.isFile() ? fs.readFileSync(path, "utf8") : entry.isDirectory() ? "folder" : "link"];
  });
  // A process that stops while it takes or gives back the lock can leave a folder beside it. The next write removes that one.
  const own = entries.filter(([path]) => !path.startsWith(`${WORK}-`));
  return Object.fromEntries(own.sort(([left], [right]) => (left < right ? -1 : 1)));
}

const OLD = { "a.md": "a", "b.md": "b", "P/P.md": "p", "P/one.png": "1", "P/two.png": "2", "P/In/three.png": "3", "Q/Q.md": "q" };
/** A note changes in place, one moves to a new folder, one goes away; two images swap places and one moves along. */
const change = (): FileChange => ({
  files: [
    { path: "a.md", content: Buffer.from("a2"), before: digest(Buffer.from("a")) },
    { path: "b.md", content: Buffer.from("b2"), before: digest(Buffer.from("b")) },
    { path: "N/Deep/P.md", content: Buffer.from("p2") },
  ],
  removed: [
    { path: "P/P.md", before: digest(Buffer.from("p")) },
    { path: "Q/Q.md", before: digest(Buffer.from("q")) },
  ],
  moved: [
    { from: "P/one.png", to: "P/two.png" },
    { from: "P/two.png", to: "P/one.png" },
    { from: "P/In/three.png", to: "N/Deep/In/three.png" },
  ],
});
const NEW = {
  N: "folder",
  "N/Deep": "folder",
  "N/Deep/In": "folder",
  "N/Deep/In/three.png": "3",
  "N/Deep/P.md": "p2",
  P: "folder",
  "P/one.png": "2",
  "P/two.png": "1",
  "a.md": "a2",
  "b.md": "b2",
};

const CLEAN = { kept: [], missing: [], lost: [] };

/** Run `action` while the calls that change the disk fail: only call `at`, or each call from there, as when the process stops. */
function failing(at: number, how: "once" | "stop", action: () => void): { calls: number; failed: boolean } {
  let calls = 0;
  const names = ["writeFileSync", "renameSync", "mkdirSync", "unlinkSync", "rmdirSync", "chmodSync"] as const;
  const spies = names.map((name) => {
    const real = fs[name] as (...args: unknown[]) => unknown;
    return spyOn(fs, name).mockImplementation(((...args: unknown[]) => {
      const call = calls++;
      if (how === "once" ? call === at : call >= at) throw new Error("no write");
      return real(...args);
    }) as never);
  });
  try {
    action();
    return { calls, failed: false };
  } catch {
    return { calls, failed: true };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

test("a change is written, and nothing else stays", () => {
  const root = folder(OLD);
  fs.chmodSync(join(root, "a.md"), 0o444);
  writeFiles(root, change());
  expect(state(root)).toEqual(NEW);
  expect(fs.statSync(join(root, "a.md")).mode & 0o200).toBe(0);
  fs.chmodSync(join(root, "a.md"), 0o644);
});

test("each write can fail, and the old files are back (ER-14)", () => {
  const before = state(folder(OLD));
  for (let at = 0; ; at++) {
    const root = folder(OLD);
    const { failed, calls } = failing(at, "once", () => writeFiles(root, change()));
    // A failure after the commit only leaves an empty folder or the work folder.
    if (failed) expect({ at, state: state(root) }).toEqual({ at, state: before });
    else expect(state(root)).toMatchObject(NEW);
    if (calls <= at) break;
  }
});

test("the process can stop at each write, also twice, and a recovery brings the old files back", () => {
  const before = state(folder(OLD));
  for (let at = 0; ; at++) {
    const stop = () => {
      const root = folder(OLD);
      return { root, ...failing(at, "stop", () => writeFiles(root, change())) };
    };
    const { root, failed, calls } = stop();
    if (calls <= at) {
      expect(at).toBeGreaterThan(20);
      break;
    }
    if (!fs.existsSync(join(root, WORK))) {
      expect(state(root)).toMatchObject(failed ? before : NEW);
      continue;
    }
    expect(() => writeFiles(root, change())).toThrow("--recover");
    const committed = !failed;
    expect(recoverFiles(root)).toEqual(CLEAN);
    if (committed) expect(state(root)).toMatchObject(NEW);
    else expect({ at, state: state(root) }).toEqual({ at, state: before });
    // The recovery stops too. These steps meet each phase of it.
    for (const again of committed ? [] : [0, 1, 2, 3, 5, 8, 11, 14]) {
      const { root } = stop();
      failing(again, "stop", () => recoverFiles(root));
      if (fs.existsSync(join(root, WORK))) expect(recoverFiles(root)).toEqual(CLEAN);
      expect({ at, again, state: state(root) }).toEqual({ at, again, state: before });
    }
  }
});

test("nothing is written when a file is not as the plan read it", () => {
  const stops = (edit: (root: string) => void, reason: string) => {
    const root = folder(OLD);
    edit(root);
    const before = state(root);
    expect(() => writeFiles(root, change())).toThrow(`${reason}; nothing was written`);
    expect(state(root)).toEqual(before);
  };
  stops((root) => put(root, "b.md", "mine"), "b.md changed after the plan");
  stops((root) => put(root, "Q/Q.md", "mine"), "Q/Q.md changed after the plan");
  stops((root) => fs.rmSync(join(root, "P/P.md")), "P/P.md changed after the plan");
  stops((root) => fs.rmSync(join(root, "P/two.png")), "P/two.png is gone since the plan");
  stops((root) => put(root, "N/Deep/P.md", "mine"), "N/Deep/P.md is taken");
  stops((root) => put(root, "N/typedmark.md", ""), "N/Deep/P.md cannot be written: N is a collection of its own");
  stops((root) => put(root, "N", ""), "N/Deep/P.md cannot be written: N is a file");
  stops((root) => fs.symlinkSync(folder(), join(root, "N"), "junction"), "N/Deep/P.md cannot be written: N is a link to another folder");
});

/** Write the change while another program acts just before the rename to a name that ends in `at`. */
function during(at: string, act: (root: string) => void): { root: string; error: string } {
  const root = folder(OLD);
  const real = fs.renameSync;
  let error = "";
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).replaceAll("\\", "/").endsWith(at)) {
      act(root);
      act = () => undefined;
    }
    real(from, to);
  });
  try {
    writeFiles(root, change());
  } catch (failure) {
    error = (failure as Error).message;
  } finally {
    spy.mockRestore();
  }
  return { root, error };
}

test("what another program writes during the write stays, and the old files are back", () => {
  const before = state(folder(OLD));
  const taken = during("/a.md", (root) => put(root, "N/Deep/P.md", "mine"));
  expect(taken.error).toBe("N/Deep/P.md is taken");
  expect(state(taken.root)).toEqual({ ...before, N: "folder", "N/Deep": "folder", "N/Deep/P.md": "mine" });
  const edited = during("/a.md", (root) => put(root, "b.md", "mine"));
  expect(edited.error).toBe("b.md changed during the write");
  expect(state(edited.root)).toEqual({ ...before, "b.md": "mine" });
  // A removed note is looked at once more when it is aside already.
  const removed = during(".gone", (root) => put(root, "P/P.md", "mine"));
  expect(removed.error).toBe("P/P.md changed during the write");
  expect(state(removed.root)).toEqual({ ...before, "P/P.md": "mine" });
});

test("a place that is taken while the disk is busy is not overwritten", () => {
  const root = folder(OLD);
  const real = fs.renameSync;
  let busy = true;
  const spy = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (busy && String(to).endsWith("P.md")) {
      busy = false;
      put(root, "N/Deep/P.md", "mine");
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    real(from, to);
  });
  try {
    expect(() => writeFiles(root, change())).toThrow("N/Deep/P.md is taken");
  } finally {
    spy.mockRestore();
  }
  expect(state(root)).toMatchObject({ "a.md": "a", "b.md": "b", "N/Deep/P.md": "mine", "P/P.md": "p" });
});

test("a file moves with its mode", () => {
  const root = folder(OLD);
  const files = change().files.map((file) => (file.path === "N/Deep/P.md" ? { ...file, mode: 0o444 } : file));
  writeFiles(root, { ...change(), files });
  expect(fs.statSync(join(root, "N/Deep/P.md")).mode & 0o200).toBe(0);
  fs.chmodSync(join(root, "N/Deep/P.md"), 0o644);
});

test.each(["Launch", "Other"])("a folder that changes only its case has its old name again after each stop, with its note as %s", (name) => {
  const files = { "P/launch/launch.md": "l", "P/launch/one.png": "1" };
  const recase = (): FileChange => ({
    files: [{ path: `P/Launch/${name}.md`, content: Buffer.from("l2") }],
    removed: [{ path: "P/launch/launch.md", before: digest(Buffer.from("l")) }],
    moved: [{ from: "P/launch/one.png", to: "P/Launch/one.png" }],
    recased: [{ from: "P/launch", to: "P/Launch" }],
  });
  if (!fs.existsSync(join(folder(files), "p"))) return;
  const before = state(folder(files));
  const after = { P: "folder", "P/Launch": "folder", [`P/Launch/${name}.md`]: "l2", "P/Launch/one.png": "1" };
  let calls = 1;
  for (let at = 0; at < calls; at++) {
    const stopped = folder(files);
    ({ calls } = failing(Number.POSITIVE_INFINITY, "stop", () => writeFiles(folder(files), recase())));
    failing(at, "stop", () => writeFiles(stopped, recase()));
    if (fs.existsSync(join(stopped, WORK))) expect(recoverFiles(stopped)).toEqual(CLEAN);
    expect([before, after]).toContainEqual(state(stopped));
    const once = folder(files);
    failing(at, "once", () => writeFiles(once, recase()));
    if (fs.existsSync(join(once, WORK))) recoverFiles(once);
    expect([before, after]).toContainEqual(state(once));
  }
  expect(calls).toBeGreaterThan(10);
});

test("no write and no recovery starts while another process writes", async () => {
  const root = folder(OLD);
  put(root, `${WORK}/keep`, "");
  const other = Bun.spawn([process.execPath, "-e", "setTimeout(() => {}, 60000)"]);
  const writer = (pid: number, host = hostname()) => put(root, `${WORK}/writer`, JSON.stringify({ pid, host }));
  writer(other.pid);
  expect(interruption(root)).toContain(`Another write is running in process ${other.pid}`);
  expect(() => writeFiles(root, change())).toThrow("Another write is running");
  expect(() => recoverFiles(root)).toThrow("Another write is running");
  expect(fs.existsSync(join(root, WORK, "keep"))).toBe(true);
  other.kill();
  await other.exited;
  expect(interruption(root)).toContain("--recover");
  expect(recoverFiles(root)).toEqual(CLEAN);
  expect(interruption(root)).toBeUndefined();
});

test("a journal that cannot be read stops the recovery with a reason", () => {
  const root = folder(OLD);
  put(root, `${WORK}/journal.json`, "");
  put(root, `${WORK}/0.old`, "a");
  expect(() => recoverFiles(root)).toThrow("journal.json cannot be read, so nothing was restored");
  expect(fs.existsSync(join(root, WORK, "0.old"))).toBe(true);
});

test("a recovery never replaces a file, and names what it cannot find", () => {
  const before = state(folder(OLD));
  /** The process stops at the first write after which `reached` is true. */
  const stop = (reached: (root: string) => boolean) => {
    for (let at = 0; ; at++) {
      const root = folder(OLD);
      const { calls } = failing(at, "stop", () => writeFiles(root, change()));
      if (reached(root)) return root;
      expect(calls).toBeGreaterThan(at);
    }
  };
  const edited = stop((root) => state(root)["a.md"] === "a2");
  put(edited, "a.md", "mine");
  expect(() => recoverFiles(edited)).toThrow("changed after the interrupted write");
  expect(state(edited)["a.md"]).toBe("mine");
  put(edited, "a.md", "a2");
  expect(recoverFiles(edited)).toEqual(CLEAN);
  expect(state(edited)).toEqual(before);

  // The change had not reached this note, so the edit stays and the rest goes back.
  const early = stop((root) => state(root)["a.md"] === "a2");
  put(early, "b.md", "mine");
  expect(recoverFiles(early)).toEqual({ ...CLEAN, kept: ["b.md"] });
  expect(state(early)).toEqual({ ...before, "b.md": "mine" });

  // A copy that a power loss cut off does not block the other files.
  const cut = stop((root) => state(root)["b.md"] === "b2");
  put(cut, `${WORK}/0.old`, "");
  expect(recoverFiles(cut)).toEqual({ ...CLEAN, lost: ["a.md"] });
  expect(state(cut)).toEqual({ ...before, "a.md": "a2" });

  // A text that was saved at the last moment waits in the work folder while the old note comes back from elsewhere.
  const late = stop((root) => fs.existsSync(join(root, WORK, "4.gone")));
  put(late, `${WORK}/4.gone`, "mine");
  put(late, "Q/Q.md", "q");
  expect(() => recoverFiles(late)).toThrow("Q/Q.md. Move each one out of the collection");
  fs.rmSync(join(late, "Q/Q.md"));
  expect(recoverFiles(late)).toEqual(CLEAN);
  expect(state(late)).toEqual({ ...before, "Q/Q.md": "mine" });

  const taken = stop((root) => fs.existsSync(join(root, WORK, "placing")));
  put(taken, "P/one.png", "mine");
  expect(() => recoverFiles(taken)).toThrow("P/one.png: another file has this place now");
  expect(state(taken)).toMatchObject({ "P/one.png": "mine", "P/two.png": "2", [`${WORK}/0.moved`]: "1" });
  fs.rmSync(join(taken, "P/one.png"));
  expect(recoverFiles(taken)).toEqual(CLEAN);
  expect(state(taken)).toEqual(before);

  const gone = stop((root) => fs.existsSync(join(root, "N/Deep/In/three.png")));
  fs.rmSync(join(gone, "N/Deep/In/three.png"));
  expect(recoverFiles(gone)).toEqual({ ...CLEAN, missing: ["P/In/three.png"] });
  expect(state(gone)).toMatchObject({ "a.md": "a", "P/one.png": "1", "P/two.png": "2" });
});
