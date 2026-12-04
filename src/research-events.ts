import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openReadOnlyStateDatabase, openStateDatabase } from "./state-database.ts";

export const researchSources = z.enum(["live", "replay", "simulation", "fixture", "user-authorized"]);
const researchEvent = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("quota_read"),
    path: z.enum(["live", "cache", "cooldown", "coalesced"]),
    outcome: z.enum(["ok", "unavailable", "rate_limited"]),
    elapsedMs: z.number().min(0).max(86_400_000),
  }),
  z.strictObject({
    type: z.literal("quota_decision"),
    status: z.enum(["continue", "short", "checkpoint", "unavailable", "rate_limited", "disabled"]),
    effort: z.enum(["low", "medium", "high"]),
  }),
  z.strictObject({
    type: z.literal("task_transition"),
    to: z.enum(["checkpoint", "quota_wait", "resumed", "completed", "needs_attention", "failed"]),
  }),
]);
const researchRun = z.strictObject({
  source: researchSources,
  commit: z.string().regex(/^[0-9a-f]{40}$/),
});
const researchSession = researchRun.extend({
  schemaVersion: z.literal(1),
  id: z.uuid(),
  startedAt: z.iso.datetime(),
  stoppedAt: z.iso.datetime().nullable(),
  node: z.string(),
  platform: z.string(),
  architecture: z.string(),
});
const databaseName = "quota-research.sqlite";
const retentionMs = 30 * 24 * 60 * 60 * 1000;
const maximumEvents = 50_000;

export function startResearchRun(directory: string, input: z.input<typeof researchRun>)
{
  const run = researchRun.parse(input);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const database = openStateDatabase(join(directory, databaseName), 1500);
  try
  {
    database.exec(`PRAGMA secure_delete = ON;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS research_run (
        id TEXT PRIMARY KEY, started_ms INTEGER NOT NULL, stopped_ms INTEGER,
        source TEXT NOT NULL, commit_sha TEXT NOT NULL, schema_version INTEGER NOT NULL,
        node TEXT NOT NULL, platform TEXT NOT NULL, arch TEXT NOT NULL,
        event_count INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS research_single_run ON research_run ((1)) WHERE stopped_ms IS NULL;
      CREATE TABLE IF NOT EXISTS research_event (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL REFERENCES research_run(id) ON DELETE CASCADE,
        recorded_ms INTEGER NOT NULL, event_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS research_event_run ON research_event(run_id);
      CREATE TRIGGER IF NOT EXISTS research_event_count AFTER INSERT ON research_event
      BEGIN
        UPDATE research_run SET event_count = event_count + 1 WHERE id = NEW.run_id;
      END;
      BEGIN IMMEDIATE;`);
    const now = Date.now();
    database.prepare("DELETE FROM research_run WHERE started_ms < ?").run(now - retentionMs);
    if (database.prepare("SELECT 1 FROM research_run WHERE stopped_ms IS NULL").get())
    {
      throw new Error("已有科研采集运行。");
    }
    const id = randomUUID();
    database.prepare(`INSERT INTO research_run
      (id, started_ms, stopped_ms, source, commit_sha, schema_version, node, platform, arch)
      VALUES (?, ?, NULL, ?, ?, 1, ?, ?, ?)`)
      .run(id, now, run.source, run.commit, process.version, process.platform, process.arch);
    database.exec("COMMIT");
    return id;
  }
  finally
  {
    database.close();
  }
}

export function recordResearchEvent(directory: string, input: z.input<typeof researchEvent>)
{
  try
  {
    const path = join(directory, databaseName);
    if (!lstatSync(path, { throwIfNoEntry: false })) return;
    const event = researchEvent.parse(input);
    const database = openStateDatabase(path, 10);
    try
    {
      const now = Date.now();
      database.prepare(`INSERT INTO research_event (run_id, recorded_ms, event_json)
        SELECT id, ?, ? FROM research_run
        WHERE stopped_ms IS NULL AND started_ms BETWEEN ? AND ? AND event_count < ?`)
        .run(now, JSON.stringify(event), now - retentionMs, now, maximumEvents);
    }
    finally
    {
      database.close();
    }
  }
  catch
  {
    return;
  }
}

export function stopResearchRun(directory: string)
{
  const path = join(directory, databaseName);
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  const database = openStateDatabase(path, 1500);
  try
  {
    return Number(database.prepare("UPDATE research_run SET stopped_ms = max(?, started_ms) WHERE stopped_ms IS NULL")
      .run(Date.now()).changes) > 0;
  }
  finally
  {
    database.close();
  }
}

export function* exportResearchEvents(directory: string)
{
  const path = join(directory, databaseName);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const database = openReadOnlyStateDatabase(path, 1500);
  try
  {
    const iso = (value: unknown) => new Date(z.number().int().parse(value)).toISOString();
    database.exec("BEGIN");
    const runs = database.prepare("SELECT * FROM research_run ORDER BY started_ms, id");
    const events = database.prepare("SELECT * FROM research_event WHERE run_id = ? ORDER BY sequence");
    for (const row of runs.iterate())
    {
      const run = researchSession.parse({
        id: row.id, startedAt: iso(row.started_ms), stoppedAt: row.stopped_ms === null ? null : iso(row.stopped_ms),
        schemaVersion: row.schema_version, source: row.source, commit: row.commit_sha, node: row.node,
        platform: row.platform, architecture: row.arch,
      });
      yield { type: "run", ...run };
      for (const entry of events.iterate(run.id))
      {
        const event = researchEvent.parse(JSON.parse(z.string().parse(entry.event_json)));
        yield { schemaVersion: 1, runId: run.id, source: run.source, recordedAt: iso(entry.recorded_ms), ...event };
      }
    }
  }
  finally
  {
    database.close();
  }
}

export function deleteResearchData(directory: string)
{
  const path = join(directory, databaseName);
  if (!lstatSync(path, { throwIfNoEntry: false })) return;
  const database = openStateDatabase(path, 1500);
  try
  {
    database.exec(`PRAGMA secure_delete = ON;
      PRAGMA foreign_keys = ON;
      DELETE FROM research_run;`);
  }
  finally
  {
    database.close();
  }
}
