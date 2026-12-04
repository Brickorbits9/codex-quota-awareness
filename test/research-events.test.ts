import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deleteResearchData, exportResearchEvents, recordResearchEvent, startResearchRun, stopResearchRun } from "../src/research-events.ts";

test("research events require opt-in, validate payloads, preserve provenance and can be deleted", t =>
{
  const root = mkdtempSync(join(tmpdir(), "quota-research-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "state");
  const read = { type: "quota_read", path: "live", outcome: "ok", elapsedMs: 13 } as const;
  const decision = { type: "quota_decision", status: "continue", effort: "high" } as const;
  const run = { source: "fixture", commit: "0123456789abcdef".repeat(2) + "01234567" } as const;

  recordResearchEvent(directory, read);
  assert.equal(existsSync(directory), false);
  assert.deepEqual([...exportResearchEvents(directory)], []);

  const runId = startResearchRun(directory, run);
  assert.throws(() => startResearchRun(directory, run), /已有科研采集运行/);
  recordResearchEvent(directory, read);
  const extra = { ...decision, note: "private task context" };
  recordResearchEvent(directory, extra);
  recordResearchEvent(directory, decision);
  assert.equal(stopResearchRun(directory), true);
  assert.equal(stopResearchRun(directory), false);
  recordResearchEvent(directory, read);
  const rows = [...exportResearchEvents(directory)];
  assert.equal(rows.length, 3);
  assert.partialDeepStrictEqual(rows[0], { type: "run", id: runId, source: "fixture", schemaVersion: 1, commit: run.commit });
  assert.partialDeepStrictEqual(rows[1], { ...read, runId, source: "fixture", schemaVersion: 1 });
  assert.partialDeepStrictEqual(rows[2], { ...decision, runId, source: "fixture", schemaVersion: 1 });
  assert.equal(statSync(join(directory, "quota-research.sqlite")).mode & 0o777, 0o600);

  deleteResearchData(directory);
  assert.deepEqual([...exportResearchEvents(directory)], []);
});
