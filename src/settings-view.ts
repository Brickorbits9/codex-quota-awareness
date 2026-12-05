import { readFileSync } from "node:fs";
import { defaultQuotaSettings } from "./settings.ts";

export const settingsLogo = `data:image/png;base64,${readFileSync(new URL(import.meta.resolve("#quota-awareness-logo"))).toString("base64")}`;
export const settingsHtml = readFileSync(new URL(import.meta.resolve("#quota-settings-panel")), "utf8")
  .replace("__QUOTA_LOGO_DATA_URL__", settingsLogo)
  .replace("__QUOTA_DEFAULT_SETTINGS__", JSON.stringify(defaultQuotaSettings));
