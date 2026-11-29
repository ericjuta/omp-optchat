/**
 * OptChat v1 conformance: the shared fixture generated from the companyos-durable
 * reference port (`docs/company-os/optchat.v1.conformance.json`). It pins the
 * tiling, rendered view bytes and batch target for 95 append/build steps, and the
 * most-due sibling-pair ranking on five views.
 *
 * The fixture builds every node explicitly, so the compressor is out of scope:
 * a build step saves the node and republishes through the same private commit
 * path `Memory.build()` uses. `pump` is muted so no scheduled job can add nodes
 * between steps.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Memory, mostDuePair, utf8Bytes, type ViewPart } from "../src/memory.ts";
import { Store } from "../src/store.ts";

interface Fixture {
  scenario: {
    limits: { node_bytes: number; view_bytes: number };
    steps: Array<{
      append?: { kind: "user" | "talk" | "tool" | "echo" | "note" | "work"; text: string };
      build?: [number, number, string];
      view: Array<[number, number]>;
      bytes: number;
      target: number | null;
    }>;
  };
  ranking: Array<{ name: string; total: number; view: Array<[number, number]>; expected: number }>;
}

/** TS-private members the fixture needs to replay explicit build events. */
interface Internals {
  pump(): void;
  commit(proposed: ViewPart[], preserveMain?: boolean, preserveCompactor?: boolean): void;
  readonly compacting: boolean;
}

const FIXTURE: Fixture = JSON.parse(
  readFileSync(join(import.meta.dir, "fixtures", "optchat.v1.conformance.json"), "utf8"),
);

test("replays the shared OptChat v1 scenario step by step", async () => {
  const root = await mkdtemp(join(tmpdir(), "optchat-conformance-"));
  const store = await Store.open(join(root, "chat"));
  const limits = FIXTURE.scenario.limits;
  const memory = new Memory(
    store,
    async () => {
      throw new Error("the fixture builds every node explicitly");
    },
    { nodeBytes: limits.node_bytes, viewBytes: limits.view_bytes, report: () => {} },
  );
  const internals = memory as unknown as Internals;
  internals.pump = () => {};
  try {
    const wrong: string[] = [];
    FIXTURE.scenario.steps.forEach((step, n) => {
      if (step.append) {
        memory.append(step.append.kind, step.append.text, new Date(0));
      } else if (step.build) {
        const [l, i, text] = step.build;
        store.saveNode({ l, i, text, size: utf8Bytes(text) });
        internals.commit([...memory.viewParts()], false, false);
      }
      const got = {
        view: memory.viewParts().map(({ l, i }) => [l, i]),
        bytes: memory.status().viewBytes,
        target: internals.compacting ? Math.floor(limits.view_bytes / 2) : null,
      };
      const want = { view: step.view, bytes: step.bytes, target: step.target };
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        const event = step.append ? JSON.stringify(step.append) : JSON.stringify(step.build);
        wrong.push(`step ${n} ${event}: want ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
      }
    });
    expect(wrong).toEqual([]);
  } finally {
    await memory.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("picks the most due sibling pair the fixture pins", () => {
  const wrong = FIXTURE.ranking
    .map(({ name, total, view, expected }) => ({
      name,
      expected,
      got: mostDuePair(view.map(([l, i]) => ({ l, i })), total, () => true),
    }))
    .filter(({ expected, got }) => expected !== got);
  expect(wrong).toEqual([]);
});
