import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { stateDirectory } from "./state.ts";
import { openStateDatabase } from "./state-database.ts";

const percent = z.number().int().min(0).max(100);
export const quotaSettings = z.strictObject(
{
  enabled: z.boolean(),
  fiveHourPercent: percent,
  sevenDayPercent: percent,
});
export const quotaSettingsPatch = quotaSettings.partial().refine(change => Object.keys(change).length > 0);
export type QuotaSettings = z.infer<typeof quotaSettings>;
export const defaultQuotaSettings: Readonly<QuotaSettings> = Object.freeze(
{
  enabled: true,
  fiveHourPercent: 8,
  sevenDayPercent: 8,
});

function rowSettings(row: Record<string, unknown> | undefined): QuotaSettings
{
  if (!row) return { ...defaultQuotaSettings };
  return quotaSettings.parse(
  {
    enabled: row.enabled === 1,
    fiveHourPercent: row.five_hour,
    sevenDayPercent: row.seven_day,
  });
}

export function readQuotaSettings(directory = stateDirectory()): QuotaSettings
{
  const file = join(directory, "quota-settings.sqlite");
  if (!existsSync(file)) return { ...defaultQuotaSettings };
  const database = new DatabaseSync(file, { readOnly: true, timeout: 500 });
  try
  {
    const table = database.prepare("SELECT name FROM sqlite_schema WHERE name = 'quota_settings'").get();
    return rowSettings(table && database.prepare("SELECT enabled, five_hour, seven_day FROM quota_settings WHERE id = 1").get());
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
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const database = openStateDatabase(join(directory, "quota-settings.sqlite"), 3000);
  try
  {
    database.exec(`CREATE TABLE IF NOT EXISTS quota_settings (
      id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL,
      five_hour INTEGER NOT NULL, seven_day INTEGER NOT NULL
    ) STRICT`);
    const defaults = defaultQuotaSettings;
    return rowSettings(database.prepare(`
      INSERT INTO quota_settings VALUES (1, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET enabled = COALESCE(?, enabled),
        five_hour = COALESCE(?, five_hour), seven_day = COALESCE(?, seven_day)
      RETURNING enabled, five_hour, seven_day
    `).get(enabled ?? Number(defaults.enabled), fiveHour ?? defaults.fiveHourPercent,
      sevenDay ?? defaults.sevenDayPercent, enabled, fiveHour, sevenDay));
  }
  finally
  {
    database.close();
  }
}
