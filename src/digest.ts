import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

/** The form in which a plan, a journal, and a cache compare the content of a file. The one of a browser is asynchronous. */
export const digest = (content: Uint8Array): string => bytesToHex(sha256(content));
export const digestOfText = (text: string): string => digest(new TextEncoder().encode(text));
