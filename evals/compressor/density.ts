/** Offline proposal #894. No model, store, or runtime registration. */
import type { CompactionRequest } from "../../src/memory.ts";
import { RULER } from "../../src/prompts.ts";

const LIMIT = 512;
const encoder = new TextEncoder();
const bytesOf = (text: string) => encoder.encode(text).byteLength;
const BASE = "(about 70 words), the length of this ruler:";
const LEADS = {
  free: BASE,
  ordinary: BASE,
  long: "Combine repeated facts first. Keep distinct decisions, directives and source tags. Use this byte ruler:",
  unicode: "Count UTF-8 bytes, not characters. Shorten surrounding prose before names or directives. Use this byte ruler:",
  identifiers: "Reserve space for exact names, paths, IDs and directives. Condense repeated prose first. Use this byte ruler:",
  mixed: "Count UTF-8 bytes. Keep names, paths, IDs and directives exact. Condense repeated prose first. Use this byte ruler:",
};

/** Count distinct literal-like spans once: repeating one path is not many facts. */
function identifierBytes(source: string): number {
  const seen = new Set<string>();
  let bytes = 0;
  for (const match of source.matchAll(/[\p{L}\p{M}\p{N}_./\\#-]+/gu)) {
    const word = match[0].replace(/\.$/, "");
    if (!/[\p{L}\p{N}]/u.test(word) || !/[\p{N}_/\\.]|^--|[a-z][A-Z]/u.test(word) || seen.has(word)) continue;
    seen.add(word);
    bytes += bytesOf(word);
  }
  return bytes;
}

/** Source is the two flattened child texts joined by one LF, not the context or envelope. */
export function mergeDensity(source: string) {
  const sourceBytes = bytesOf(source);
  const nonAsciiBytes = bytesOf(source.replace(/[\x00-\x7f]/g, ""));
  const literalBytes = identifierBytes(source);
  // Independent signals: a path can also be multibyte. Never add their shares.
  const unicode = nonAsciiBytes * 4 >= sourceBytes;
  const identifiers = literalBytes * 4 >= sourceBytes;
  const mode = sourceBytes <= LIMIT ? "free"
    : unicode && identifiers ? "mixed"
    : unicode ? "unicode"
    : identifiers ? "identifiers"
    : sourceBytes >= LIMIT * 1.75 ? "long"
    : "ordinary";
  return { sourceBytes, nonAsciiBytes, literalBytes, mode, lead: LEADS[mode] } as const;
}

/** Replace only the word estimate on an ordinary 512-byte two-child merge.
 * Keep the same instruction on retries; feedback is a separate, untouched field. */
export function adaptiveMergeInstruction({ meta, instruction }: Pick<CompactionRequest, "meta" | "instruction">): string {
  if (meta.node !== "merge") return instruction;
  const lines = instruction.split("\n");
  if (lines.length !== 9 ||
      !/^Compaction: merge lines \d+\+\d+ and \d+\+\d+, adjacent, into one line of at most 512 bytes$/.test(lines[0]!) ||
      lines[1] !== BASE || lines[2] !== RULER ||
      !/^<chat> may hold their messages, \d+ to \d+, in more detail: take details$/.test(lines[3]!) ||
      lines[4] !== "of them from there too." || lines[5] !== "<input>" || lines[8] !== "</input>") {
    return instruction;
  }
  lines[1] = mergeDensity(`${lines[6]}\n${lines[7]}`).lead;
  return lines.join("\n");
}
