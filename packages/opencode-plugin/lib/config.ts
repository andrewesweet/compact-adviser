// User-owned preferences, outside project and plugin configuration.

import { readFileSync } from "node:fs";

export type Mode = "hint" | "off";
export const MODES: readonly Mode[] = ["hint", "off"];
export const DEFAULT_MINIMUM = 40000;

import { parseProfile } from "./profile.ts";

export interface Settings {
  version: 1;
  mode: Mode;
  minContextTokens: number;
  /** Tokens at which the hint floor is fully relaxed; 0 uses the model's window. */
  contextBudgetTokens: number;
  logRequests: boolean;
  /** Saved TypeSafe key; a non-empty `TYPESAFE_API_KEY` in the environment still wins. */
  typesafeApiKey: string;
  profile?: string;
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  version: 1,
  mode: "hint",
  minContextTokens: DEFAULT_MINIMUM,
  contextBudgetTokens: 0,
  logRequests: false,
  typesafeApiKey: "",
});

export class SettingsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsError";
  }
}

/**
 * A stored record is either usable or reported. A field of the wrong kind is never silently
 * replaced: the hook then does nothing at all, which is the contract's "leave context alone".
 */
export function parseSettings(value: unknown): Settings {
  if (value === undefined) return { ...DEFAULT_SETTINGS };
  const s = value as Partial<Settings> | null;
  if (!s || typeof s !== "object" || Array.isArray(s) || s.version !== 1) {
    throw new SettingsError("Cannot read the compact-adviser settings file; no action is taken.");
  }
  const mode = s.mode ?? DEFAULT_SETTINGS.mode;
  if (typeof mode !== "string" || !MODES.includes(mode as Mode)) {
    throw new SettingsError("Cannot read the compact-adviser mode setting; no action is taken.");
  }
  const minimum = s.minContextTokens ?? DEFAULT_MINIMUM;
  if (typeof minimum !== "number" || !Number.isSafeInteger(minimum) || minimum <= 0) {
    throw new SettingsError(
      "Cannot read the compact-adviser minimum context setting; no action is taken.",
    );
  }
  const budget = s.contextBudgetTokens ?? 0;
  if (typeof budget !== "number" || !Number.isSafeInteger(budget) || budget < 0) {
    throw new SettingsError(
      "Cannot read the compact-adviser context budget setting; no action is taken.",
    );
  }
  const logRequests = s.logRequests ?? false;
  if (typeof logRequests !== "boolean") {
    throw new SettingsError(
      "Cannot read the compact-adviser request-log setting; no action is taken.",
    );
  }
  const key = s.typesafeApiKey ?? "";
  if (typeof key !== "string") {
    throw new SettingsError(
      "Cannot read the compact-adviser TypeSafe key setting; no action is taken.",
    );
  }
  parseProfile(s.profile);
  return {
    version: 1,
    mode: mode as Mode,
    ...(s.profile !== undefined ? { profile: s.profile } : {}),
    minContextTokens: minimum,
    contextBudgetTokens: budget,
    logRequests,
    typesafeApiKey: key,
  };
}

export function readSettings(path: string): Settings {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return parseSettings(undefined);
    throw new SettingsError("Cannot read the compact-adviser settings file; no action is taken.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new SettingsError(
      "The compact-adviser settings file is not valid JSON; no action is taken.",
    );
  }
  return parseSettings(parsed);
}
