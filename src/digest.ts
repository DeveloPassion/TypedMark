import { createHash } from "node:crypto";

/** The form in which a plan, a journal, and a cache compare the content of a file. */
export const digest = (content: Uint8Array): string => createHash("sha256").update(content).digest("hex");
