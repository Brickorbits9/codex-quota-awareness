import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { stateDirectory } from "./state.ts";
import { openReadOnlyStateDatabase, openStateDatabase } from "./state-database.ts";

const percent = z.number().int().min(0).max(100);
export const quotaSettings = z.strictObject(
{
  enabled: z.boolean(),
  fiveHourPercent: percent,
  sevenDayPercent: percent,
  autoResume: z.boolean(),
});
export const quotaSettingsPatch = quotaSettings.partial().refine(change => Object.keys(change).length > 0);
export type QuotaSettings = z.infer<typeof quotaSettings>;
export const defaultQuotaSettings: Readonly<QuotaSettings> = Object.freeze(
{
  enabled: true,
  fiveHourPercent: 8,
  sevenDayPercent: 8,
  autoResume: true,
});

function rowSettings(row: Record<string, unknown> | undefined): QuotaSettings
{
  if (!row) return { ...defaultQuotaSettings };
  return quotaSettings.parse(
  {
    enabled: row.enabled === 1,
    fiveHourPercent: row.five_hour,
    sevenDayPercent: row.seven_day,
    autoResume: row.auto_resume === undefined ? defaultQuotaSettings.autoResume : row.auto_resume === 1,
  });
}

export function readQuotaSettings(directory = stateDirectory()): QuotaSettings
{
  const file = join(directory, "quota-settings.sqlite");
  if (!existsSync(file)) return { ...defaultQuotaSettings };
  const database = openReadOnlyStateDatabase(file, 500);
  try
  {
    const table = database.prepare("SELECT name FROM sqlite_schema WHERE name = 'quota_settings'").get();
    return rowSettings(table && database.prepare("SELECT * FROM quota_settings WHERE id = 1").get());
  }
  finally
  {
    database.close();
  }
}

export function patchQuotaSettings(input: Partial<QuotaSettings>, directory = stateDirectory()): QuotaSettings
{
  const change = quotaSettingsPatch.parse(input);
  const enabled = change.enabled === undefined ? null : Number(change.enabled);
  const fiveHour = change.fiveHourPercent ?? null;
  const sevenDay = change.sevenDayPercent ?? null;
  const autoResume = change.autoResume === undefined ? null : Number(change.autoResume);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const database = openStateDatabase(join(directory, "quota-settings.sqlite"), 3000);
  try
  {
    database.exec("BEGIN IMMEDIATE");
    database.exec(`CREATE TABLE IF NOT EXISTS quota_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL,
      five_hour INTEGER NOT NULL, seven_day INTEGER NOT NULL,
      auto_resume INTEGER NOT NULL DEFAULT 1 CHECK (auto_resume IN (0, 1))
    ) STRICT`);
    if (!database.prepare("PRAGMA table_info(quota_settings)").all().some(column => column.name === "auto_resume"))
    {
      database.exec("ALTER TABLE quota_settings ADD COLUMN auto_resume INTEGER NOT NULL DEFAULT 1 CHECK (auto_resume IN (0, 1))");
    }
    const defaults = defaultQuotaSettings;
    const settings = rowSettings(database.prepare(`
      INSERT INTO quota_settings (id, enabled, five_hour, seven_day, auto_resume) VALUES (1, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET enabled = COALESCE(?, enabled),
        five_hour = COALESCE(?, five_hour), seven_day = COALESCE(?, seven_day), auto_resume = COALESCE(?, auto_resume)
      RETURNING enabled, five_hour, seven_day, auto_resume
    `).get(enabled ?? Number(defaults.enabled), fiveHour ?? defaults.fiveHourPercent,
      sevenDay ?? defaults.sevenDayPercent, autoResume ?? Number(defaults.autoResume), enabled, fiveHour, sevenDay, autoResume));
    database.exec("COMMIT");
    return settings;
  }
  finally
  {
    database.close();
  }
}
