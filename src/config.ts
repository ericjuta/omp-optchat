import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

export const DEFAULTS = Object.freeze({
  enabled: true,
  model: "@smol",
  nodeBytes: 512,
  viewBytes: 128_000,
  jobs: 8,
  tries: 5,
  toolCap: 30_000,
  childView: true,
  childPack: true,
  decisions: true,
  workDiscovery: true,
  evidence: true,
  extract: true,
  extractNull: 0.5,
  rules: true,
  prefetch: true,
  valueScore: true,
  recall: true,
  ruleAdd: 0.8,
  prefetchK: 8,
  prefetchMin: 0.5,
  recallMin: 0.5,
  recallK: 1,
  recallSeeds: 8,
});

export interface OptChatConfig {
  enabled: boolean;
  directory: string;
  model: string;
  nodeBytes: number;
  viewBytes: number;
  jobs: number;
  tries: number;
  toolCap: number;
  childView: boolean;
  childPack: boolean;
  decisions: boolean;
  workDiscovery: boolean;
  /** Explicit aliases for external read-only stores; no discovery or implicit rule sharing. */
  projectStores: Readonly<Record<string, string>>;
  /** Whether `chat_evidence` is registered, in the chat and in its child views. It never resolves a judge. */
  evidence: boolean;
  /** Whether `chat_evidence` asks OpenRouter's Clairic for an unverified candidate occurrence. No resolved key adds nothing. */
  extract: boolean;
  /** A candidate occurrence is considered only below this null probability, in (0, 1]. This is not truth confidence. */
  extractNull: number;
  gates: GateConfig;
}

/** System One gates (Jev judgments through the host judge role), on by default. Every gate opted out means no judge is ever resolved. */
export interface GateConfig {
  rules: boolean;
  prefetch: boolean;
  valueScore: boolean;
  /** Whether the recall tool may judge the view; off means the tool is not registered. */
  recall: boolean;
  /** Minimum P(rule) to add or replace a rule, in (0, 1]. */
  ruleAdd: number;
  /** Prefetch lines zoomed per turn, from 1 to 32. */
  prefetchK: number;
  /** Minimum P(relevant) for a prefetch line, in (0, 1]. */
  prefetchMin: number;
  /** Minimum P(answer) for a line or message that recall scans or answers from, in (0, 1]. */
  recallMin: number;
  /** How many of the top lines at or above recallMin the recall tool scans (always at least 4), from 1 to 8; above 1 it lists the messages that lost. */
  recallK: number;
  /** How many raw-log matches for the question are added as single-message recall candidates, from 0 to 32. */
  recallSeeds: number;
}

type FlagReader = Pick<ExtensionAPI, "getFlag">;
type FlagRegistrar = Pick<ExtensionAPI, "registerFlag">;
type FlagValue = boolean | string | undefined;

export function registerFlags(api: FlagRegistrar): void {
  api.registerFlag("optchat", {
    type: "boolean",
    default: DEFAULTS.enabled,
    description: "Enable persistent OptChat memory (default; --no-optchat takes precedence)",
  });
  api.registerFlag("no-optchat", {
    type: "boolean",
    default: false,
    description: "Disable OptChat memory for this session, even when --optchat is present",
  });
  api.registerFlag("optchat-disposable", {
    type: "boolean",
    default: false,
    description: "Skip OptChat for this run, even with --optchat. Also pass --no-session to skip OMP session files.",
  });
  api.registerFlag("optchat-dir", {
    type: "string",
    description: "Private memory directory (default: one per git worktree under optchat-worktrees, else optchat, or one per working directory under optchat-dirs while optchat is in use; all under the OMP agent directory)",
  });
  api.registerFlag("optchat-model", {
    type: "string",
    default: DEFAULTS.model,
    description: "Compressor selector: provider/model or @role (default: @smol)",
  });
  api.registerFlag("optchat-node-bytes", {
    type: "string",
    default: String(DEFAULTS.nodeBytes),
    description: "Integer UTF-8 byte target for each summary; a reply up to a sixteenth longer is accepted (minimum: 64)",
  });
  api.registerFlag("optchat-view-bytes", {
    type: "string",
    default: String(DEFAULTS.viewBytes),
    description: "Integer UTF-8 byte budget for the history view (at least the summary target)",
  });
  api.registerFlag("optchat-jobs", {
    type: "string",
    default: String(DEFAULTS.jobs),
    description: "Maximum simultaneous compaction jobs, from 1 to 64",
  });
  api.registerFlag("optchat-tries", {
    type: "string",
    default: String(DEFAULTS.tries),
    description: "Shortening attempts per summary, from 1 to 100",
  });
  api.registerFlag("optchat-tool-cap", {
    type: "string",
    default: String(DEFAULTS.toolCap),
    description: "Integer character cap for ordinary tool results (minimum: 128)",
  });
  api.registerFlag("optchat-child-view", {
    type: "boolean",
    default: DEFAULTS.childView,
    description: "Give subagents a read-only frozen snapshot of this chat: zoom, date, work and chat_search, plus chat_evidence while it is on (default: on; --no-optchat-child-view takes precedence)",
  });
  api.registerFlag("no-optchat-child-view", {
    type: "boolean",
    default: false,
    description: "Give subagents no snapshot of this chat, even when --optchat-child-view is present",
  });
  for (const [flag, description] of [
    ["optchat-child-pack", "Attach bounded task-specific deterministic evidence to child snapshots"],
    ["optchat-decisions", "Register read-only decision history and project-state queries"],
    ["optchat-work-discovery", "Register trusted captured-report discovery"],
  ] as const) {
    api.registerFlag(flag, { type: "boolean", default: true, description: `${description} (default: on; --no-${flag} wins)` });
    api.registerFlag(`no-${flag}`, { type: "boolean", default: false, description: `Disable ${flag}, even when its enable flag is present` });
  }
  api.registerFlag("optchat-project-stores", {
    type: "string",
    description: "Explicit read-only external stores as a JSON object of alias:absolute-path, at most 8; default none. No standing rules are imported.",
  });
  api.registerFlag("optchat-evidence", {
    type: "boolean",
    default: DEFAULTS.evidence,
    description: "Register chat_evidence: exact passages of the stored chat that bear on a question, found by word overlap without a model (default: on; --no-optchat-evidence takes precedence)",
  });
  api.registerFlag("no-optchat-evidence", {
    type: "boolean",
    default: false,
    description: "Register no chat_evidence tool, even when --optchat-evidence is present",
  });
  api.registerFlag("optchat-extract", {
    type: "boolean",
    default: DEFAULTS.extract,
    description: "Send chat_evidence passages to OpenRouter's cloudflare/clairic for candidate occurrences, not verified answers; use OMP's openrouter credential cascade, no key means no call (default: on; --no-optchat-extract wins)",
  });
  api.registerFlag("no-optchat-extract", {
    type: "boolean",
    default: false,
    description: "Never call the extractor, even when --optchat-extract is present",
  });
  api.registerFlag("optchat-extract-null", {
    type: "string",
    default: String(DEFAULTS.extractNull),
    description: "Consider an extracted occurrence only below this null probability, in (0, 1] (default: 0.5); a located span does not prove an answer",
  });
  for (const gate of GATE_FLAGS) {
    api.registerFlag(gate.flag, {
      type: "boolean",
      default: DEFAULTS[gate.key],
      description: `System One: ${gate.what}, judged by the judge role (default: on; --no-${gate.flag} takes precedence)`,
    });
    api.registerFlag(`no-${gate.flag}`, {
      type: "boolean",
      default: false,
      description: `Turn off the System One ${gate.name} for this session, even when --${gate.flag} is present`,
    });
  }
  api.registerFlag("optchat-rule-add", {
    type: "string",
    default: String(DEFAULTS.ruleAdd),
    description: "System One: minimum probability (0, 1] for a rule to be added or replaced (default: 0.8)",
  });
  api.registerFlag("optchat-prefetch-k", {
    type: "string",
    default: String(DEFAULTS.prefetchK),
    description: "System One: view lines zoomed per turn, from 1 to 32 (default: 8)",
  });
  api.registerFlag("optchat-prefetch-min", {
    type: "string",
    default: String(DEFAULTS.prefetchMin),
    description: "System One: minimum probability (0, 1] for a prefetched line (default: 0.5)",
  });
  api.registerFlag("optchat-recall-min", {
    type: "string",
    default: String(DEFAULTS.recallMin),
    description: "System One: minimum probability (0, 1] for recall's first line (default: 0.5)",
  });
  api.registerFlag("optchat-recall-k", {
    type: "string",
    default: String(DEFAULTS.recallK),
    description:
      "System One: widens recall's scan beyond the top 4 view lines at or above recall-min, and above 1 lists the losing candidates, from 1 to 8 (default: 1)",
  });
  api.registerFlag("optchat-recall-seeds", {
    type: "string",
    default: String(DEFAULTS.recallSeeds),
    description: "System One: raw-log matches for the question added as recall candidates, from 0 to 32 (default: 8)",
  });
}

const GATE_FLAGS = [
  { key: "rules", flag: "optchat-rules", name: "rules gate", what: "keep standing user rules from messages" },
  { key: "prefetch", flag: "optchat-prefetch", name: "prefetch gate", what: "zoom view lines relevant to each new user message" },
  { key: "valueScore", flag: "optchat-value-score", name: "value-score gate", what: "give the compressor a one-sentence importance hint per leaf" },
  { key: "recall", flag: "optchat-recall", name: "recall gate", what: "answer questions from stored history by scanning the best view lines for one message (chat_recall tool)" },
] as const;

/** One gate, System One or not: its opt-out wins over its flag; a malformed value of either fails closed. */
function gate(
  api: FlagReader,
  flag: (typeof GATE_FLAGS)[number]["flag"] | "optchat-child-view" | "optchat-child-pack" | "optchat-decisions" | "optchat-work-discovery" | "optchat-evidence" | "optchat-extract",
  fallback: boolean,
): boolean {
  if (boolean(api.getFlag(`no-${flag}`), `no-${flag}`, false)) return false;
  return boolean(api.getFlag(flag), flag, fallback);
}

function invalid(flag: string, requirement: string): never {
  // Flag names and requirements are static: never retain user input in diagnostics.
  throw new Error(`OptChat --${flag} ${requirement}`);
}

function boolean(value: FlagValue, flag: string, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  if (value === true || value === "true") return true;
  if (value === false || value === "false") return false;
  return invalid(flag, "must be true or false");
}

/** Read activation alone so opted-out sessions never initialize memory or model work. */
export function readEnabled(api: FlagReader): boolean {
  if (boolean(api.getFlag("no-optchat"), "no-optchat", false)) return false;
  if (boolean(api.getFlag("optchat-disposable"), "optchat-disposable", false)) return false;
  return boolean(api.getFlag("optchat"), "optchat", DEFAULTS.enabled);
}

function integer(api: FlagReader, flag: string, fallback: number, minimum = 1, maximum = Number.MAX_SAFE_INTEGER): number {
  const value = api.getFlag(flag);
  if (value === undefined) return fallback;
  if (typeof value !== "string" || value.length === 0 || /[^0-9]/.test(value)) {
    return invalid(flag, `must be a decimal integer from ${minimum} to ${maximum}`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    return invalid(flag, `must be a decimal integer from ${minimum} to ${maximum}`);
  }
  return parsed;
}

function directory(value: FlagValue, fallback: string): string {
  const path = value === undefined ? fallback : value;
  if (typeof path !== "string" || !path.trim() || /[\u0000-\u001f\u007f-\u009f]/.test(path) || !path.isWellFormed()) {
    return invalid("optchat-dir", "must be a nonempty filesystem path without control characters or invalid Unicode");
  }
  return resolve(path);
}

function compressor(value: FlagValue): string {
  if (value === undefined) return DEFAULTS.model;
  // The host splits a selector at its first slash only; model ids may hold "/", "@" and ":" (workers-ai/@cf/...).
  if (typeof value !== "string" || !/^(?:@[A-Za-z][A-Za-z0-9_-]*|[A-Za-z0-9][A-Za-z0-9._-]*\/[^\s\u0000-\u001f\u007f-\u009f]+)$/.test(value)) {
    return invalid("optchat-model", "must be an explicit provider/model selector or @role");
  }
  return value;
}

/** A probability in (0, 1] written as a plain decimal; anything else fails closed. */
function probability(api: FlagReader, flag: string, fallback: number): number {
  const value = api.getFlag(flag);
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !/^(?:\d+\.?\d*|\.\d+)$/.test(value)) {
    return invalid(flag, "must be a decimal probability greater than 0 and at most 1");
  }
  const parsed = Number(value);
  if (!(parsed > 0 && parsed <= 1)) return invalid(flag, "must be a decimal probability greater than 0 and at most 1");
  return parsed;
}

function gates(api: FlagReader): GateConfig {
  return {
    rules: gate(api, "optchat-rules", DEFAULTS.rules),
    prefetch: gate(api, "optchat-prefetch", DEFAULTS.prefetch),
    valueScore: gate(api, "optchat-value-score", DEFAULTS.valueScore),
    recall: gate(api, "optchat-recall", DEFAULTS.recall),
    ruleAdd: probability(api, "optchat-rule-add", DEFAULTS.ruleAdd),
    prefetchK: integer(api, "optchat-prefetch-k", DEFAULTS.prefetchK, 1, 32),
    prefetchMin: probability(api, "optchat-prefetch-min", DEFAULTS.prefetchMin),
    recallMin: probability(api, "optchat-recall-min", DEFAULTS.recallMin),
    recallK: integer(api, "optchat-recall-k", DEFAULTS.recallK, 1, 8),
    recallSeeds: integer(api, "optchat-recall-seeds", DEFAULTS.recallSeeds, 0, 32),
  };
}

function projectStores(value: FlagValue): Readonly<Record<string, string>> {
  if (value === undefined) return Object.freeze({});
  const fail = (): never => invalid("optchat-project-stores", "must be a JSON object with at most 8 safe aliases and absolute paths (at most 8192 characters)");
  if (typeof value !== "string" || value.length > 8192) return fail();
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { return fail(); }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return fail();
  const entries = Object.entries(parsed);
  if (entries.length > 8) return fail();
  for (const [alias, path] of entries) {
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(alias) || ["__proto__", "constructor", "prototype"].includes(alias) ||
      typeof path !== "string" || !isAbsolute(path) || /[\u0000-\u001f\u007f-\u009f]/.test(path) || !path.isWellFormed()) return fail();
  }
  return Object.freeze(Object.fromEntries(entries));
}

/** Only absent flags take defaults; malformed supplied values always fail closed. */
export function readConfig(api: FlagReader, defaultDirectory: string): OptChatConfig {
  const enabled = readEnabled(api);
  const nodeBytes = integer(api, "optchat-node-bytes", DEFAULTS.nodeBytes, 64);
  const viewBytes = integer(api, "optchat-view-bytes", DEFAULTS.viewBytes);
  if (viewBytes < nodeBytes) {
    return invalid("optchat-view-bytes", "must be at least --optchat-node-bytes");
  }
  return {
    enabled,
    directory: directory(api.getFlag("optchat-dir"), defaultDirectory),
    model: compressor(api.getFlag("optchat-model")),
    nodeBytes,
    viewBytes,
    jobs: integer(api, "optchat-jobs", DEFAULTS.jobs, 1, 64),
    tries: integer(api, "optchat-tries", DEFAULTS.tries, 1, 100),
    toolCap: integer(api, "optchat-tool-cap", DEFAULTS.toolCap, 128),
    childView: gate(api, "optchat-child-view", DEFAULTS.childView),
    childPack: gate(api, "optchat-child-pack", DEFAULTS.childPack),
    decisions: gate(api, "optchat-decisions", DEFAULTS.decisions),
    workDiscovery: gate(api, "optchat-work-discovery", DEFAULTS.workDiscovery),
    projectStores: projectStores(api.getFlag("optchat-project-stores")),
    evidence: gate(api, "optchat-evidence", DEFAULTS.evidence),
    extract: gate(api, "optchat-extract", DEFAULTS.extract),
    extractNull: probability(api, "optchat-extract-null", DEFAULTS.extractNull),
    gates: gates(api),
  };
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** Nearest ancestor (or cwd itself) holding a `.git` entry: a directory, or a file for linked worktrees and submodules. */
function gitRoot(cwd: string): string | undefined {
  let directory = canonical(cwd);
  for (;;) {
    if (existsSync(join(directory, ".git"))) return directory;
    const parent = dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
}

/**
 * Default memory directory when --optchat-dir is absent: one per git worktree, keyed by the canonical
 * root, so concurrent worktrees never contend for one writer lease. Outside git, the global store.
 * Pure apart from filesystem lookups, runs no subprocess and never throws.
 */
export function defaultStoreDirectory(agentDirectory: string, cwd: string): string {
  const root = gitRoot(cwd);
  if (root === undefined) return globalStoreDirectory(agentDirectory);
  return join(agentDirectory, "optchat-worktrees", keyedName(root, "repo"));
}

/** The shared store of sessions outside git when --optchat-dir is absent. */
export function globalStoreDirectory(agentDirectory: string): string {
  return join(agentDirectory, "optchat");
}

/**
 * Store of a session outside git that found the global store held by another session: one per working
 * directory under optchat-dirs, keyed by the canonical cwd, so the session keeps a memory instead of
 * running without one. Pure apart from filesystem lookups, runs no subprocess and never throws.
 */
export function fallbackStoreDirectory(agentDirectory: string, cwd: string): string {
  return join(agentDirectory, "optchat-dirs", keyedName(canonical(cwd), "dir"));
}

// The sanitized, bounded basename of a canonical path plus the first 16 hex digits of its SHA-256.
function keyedName(path: string, empty: string): string {
  const slug = basename(path).toLowerCase().replace(/[^a-z0-9._-]/g, "-").slice(0, 40) || empty;
  const key = createHash("sha256").update(path).digest("hex").slice(0, 16);
  return `${slug}-${key}`;
}
