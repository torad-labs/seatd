import { existsSync, type FSWatcher, readFileSync, realpathSync, watch } from "node:fs";

import { isJsonRecord, parseJsonRecordLine } from "../../acp/acp-json.policy.ts";

import type { JsonRecord } from "../../acp/acp-json.types.ts";

import type { DesktopOwner } from "./agy-desktop-owner.adapter.ts";

import { join } from "./agy-folder.policy.ts";

interface Profile {
  profile: string;
  cwd: string;
  settings: JsonRecord | undefined;
}
/** The person's own AGY profile: its folder, and the settings AGY reads there. */
function ownerProfile(standard: DesktopOwner): Profile {
  const profile = standard.folder;
  const path = join(profile, "settings.json");
  if (realpathSync(path) !== path || realpathSync(join(profile, "brain")) !== join(profile, "brain")) {
    throw new Error("Profile link");
  }
  return {
    profile,
    cwd: realpathSync(process.cwd()),
    settings: parseJsonRecordLine(readFileSync(path, "utf8")),
  };
}
function watchOwner(path: string, refresh: () => void): FSWatcher {
  return watch(path, refresh);
}
function ownerRows(path: string): JsonRecord[] | undefined {
  if (!existsSync(path) || realpathSync(path) !== path) {
    return;
  }
  return readFileSync(path, "utf8").split("\n").slice(0, -1).map(parseJsonRecordLine).filter(isJsonRecord);
}
function resumeCursor(profile: string, owner: string): number {
  const rows = ownerRows(join(profile, "brain", owner, ".system_generated/logs/transcript_full.jsonl"));
  if (!rows) {
    throw new Error("Resume transcript outside owner");
  }
  return rows.length;
}

export { ownerProfile, ownerRows, resumeCursor, watchOwner };
