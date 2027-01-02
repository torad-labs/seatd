import {
  existsSync,
  type FSWatcher,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
  watch,
} from "node:fs";

import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";

import { arrayField, isJsonRecord, parseJsonRecordLine } from "../../acp/acp-json.policy.ts";

import type { JsonRecord } from "../../acp/acp-json.types.ts";

import { type DesktopOwner, isWorkspaceTrusted } from "./agy-desktop-owner.adapter.ts";

import { join } from "./agy-folder.policy.ts";

const OWNER_PERMISSIONS = 0o100;

interface Profile {
  profile: string;
  folder: string;
  cwd: string;
  home: string;
  isMounted: boolean;
  settings: JsonRecord | undefined;
}
function checkDirectory({
  profile,
  folder,
  cwd,
  standard,
  model,
}: {
  profile: string;
  folder: string;
  cwd: string;
  standard: DesktopOwner | undefined;
  model: string | undefined;
}): Stats {
  const stat = statSync(profile);
  if (
    !standard &&
    (profile === realpathSync(folder) ||
      profile.startsWith(`${folder}/`) ||
      folder.startsWith(`${profile}/`) ||
      profile === cwd ||
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      stat.mode % OWNER_PERMISSIONS !== 0 ||
      !(model !== undefined && model !== ""))
  ) {
    throw new Error("Dedicated interactive profile and model required");
  }
  return stat;
}
function ownerProfile(
  standard: DesktopOwner | undefined,
  model: string | undefined,
  profileName: string,
): Profile {
  const environmentHome = Bun.env.HOME;
  const interactive = Bun.env[SEATD_VARIABLE.agyInteractiveDir.current] ?? "";
  if (!(environmentHome && (standard || interactive))) {
    throw new Error("Missing AGY home");
  }
  const home = realpathSync(environmentHome);

  const profile = standard?.folder ?? realpathSync(interactive);
  const folder = join(home, profileName);
  const cwd = realpathSync(process.cwd());
  const stat = checkDirectory({ profile, folder, cwd, standard, model });
  // A supervisor can already have mounted this exact dedicated profile
  // as the CLI home. Nested user namespaces are unavailable on some hosts.
  // A symlink, environment toggle or ordinary personal directory is insufficient.
  const resident = statSync(folder);
  const isMounted = resident.dev === stat.dev && resident.ino === stat.ino;
  if (
    !standard &&
    isMounted &&
    (realpathSync(folder) !== folder ||
      !readFileSync("/proc/self/mountinfo", "utf8")
        .split("\n")
        .some((line) => {
          const fields = line.split(" ");
          return fields[4] === folder && (fields[3] === profile || fields[3]?.endsWith(profile));
        }))
  ) {
    throw new Error("No verified isolated terminal mount");
  }

  const path = join(profile, "settings.json");
  if (realpathSync(path) !== path || realpathSync(join(profile, "brain")) !== join(profile, "brain")) {
    throw new Error("Profile link");
  }
  const settings = parseJsonRecordLine(readFileSync(path, "utf8"));
  if (!isWorkspaceTrusted(arrayField(settings, "trustedWorkspaces"), cwd)) {
    throw new Error("Workspace not trusted by interactive profile");
  }
  return { profile, folder, cwd, home, isMounted, settings };
}
function ownerEntries(profile: string): string[] {
  return readdirSync(join(profile, "brain"));
}
function watchFolder(path: string, refresh: () => void): FSWatcher {
  return watch(path, { recursive: true }, refresh);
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

export { ownerEntries, ownerProfile, ownerRows, resumeCursor, watchFolder, watchOwner };
