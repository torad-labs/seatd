import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";

import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";
import { claudeProjectFolderOf } from "../../acp/acp-args.policy.ts";
import type { AcpBridgeConfig } from "../../acp/acp-bridge-config.policy.ts";
import {
  claudeConfigDirOf,
  claudeSessionsDirOf,
  claudeTranscriptPathOf,
} from "../../acp/acp-files.adapter.ts";
import { arrayField, parseJsonRecordLine, stringField } from "../../acp/acp-json.policy.ts";
import { dirname, FULL_TRANSCRIPT_NAME, join } from "./agy-folder.policy.ts";

const CONVERSATION = /^[a-f0-9-]{36}$/u;
const OWNER_PERMISSIONS = 0o100;
const TRAILING_SLASHES = /\/+$/u;

function resolveTrustedWorkspace(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0) {
    return undefined;
  }
  const trimmed = raw.replace(TRAILING_SLASHES, "");
  if (trimmed.length === 0) {
    return "/";
  }
  if (!existsSync(trimmed)) {
    return trimmed;
  }
  try {
    return realpathSync(trimmed);
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return trimmed;
  }
}

function isWorkspaceTrusted(trustedWorkspaces: readonly unknown[], cwd: string): boolean {
  for (const raw of trustedWorkspaces) {
    const resolved = resolveTrustedWorkspace(raw);
    if (resolved !== undefined && (resolved === "/" || resolved === cwd || cwd.startsWith(`${resolved}/`))) {
      return true;
    }
  }
  return false;
}

interface DesktopOwner {
  folder: string;
  library: string;
  namespace: string[];
  mode?: string;
  isBypassPermissions?: boolean;
  trustedWorkspaces?: readonly string[];
  nativeConversation?: string;
}

interface ResolvedResume {
  readonly isAllowed: boolean;
  readonly nativeConversation?: string;
}

function hasAgyConversation(folder: string, id: string): boolean {
  return (
    CONVERSATION.test(id) &&
    existsSync(join(folder, "brain", id, ".system_generated/logs", FULL_TRANSCRIPT_NAME))
  );
}

function mappedAgyConversationOf(folder: string, resumeId: string): string | undefined {
  const sessionsDir = claudeSessionsDirOf(claudeConfigDirOf(Bun.env));
  if (sessionsDir === undefined) {
    return undefined;
  }
  const mapPath = join(sessionsDir, `acp-map-${resumeId}.json`);
  if (!existsSync(mapPath) || realpathSync(mapPath) !== mapPath) {
    return undefined;
  }
  const record = parseJsonRecordLine(readFileSync(mapPath, "utf8"));
  const mapped = stringField(record, "agySessionId");
  if (mapped !== undefined && hasAgyConversation(folder, mapped)) {
    return mapped;
  }
  return undefined;
}

function hasClaudeTranscript(cwdPaths: readonly string[], resumeId: string): boolean {
  const configDir = claudeConfigDirOf(Bun.env);
  for (const dir of cwdPaths) {
    const path = claudeTranscriptPathOf(configDir, {
      projectSlug: claudeProjectFolderOf(dir),
      sessionId: resumeId,
    });
    if (path !== undefined && existsSync(path) && realpathSync(path) === path) {
      return true;
    }
  }
  return false;
}

function resolveResume(
  folder: string,
  cwdPaths: readonly string[],
  resume: string | undefined,
): ResolvedResume {
  if (resume === undefined || resume === "") {
    return { isAllowed: true };
  }
  if (!CONVERSATION.test(resume)) {
    return { isAllowed: false };
  }
  if (hasAgyConversation(folder, resume)) {
    return { isAllowed: true, nativeConversation: resume };
  }
  const mapped = mappedAgyConversationOf(folder, resume);
  if (mapped !== undefined) {
    return { isAllowed: true, nativeConversation: mapped };
  }
  if (hasClaudeTranscript(cwdPaths, resume)) {
    return { isAllowed: true };
  }
  return { isAllowed: false };
}

function verifiedWorkingPaths(cwd: string): readonly string[] {
  const paths = [cwd];
  const logical = Bun.env.PWD;
  if (
    logical?.startsWith("/") === true &&
    logical !== cwd &&
    existsSync(logical) &&
    realpathSync(logical) === cwd
  ) {
    paths.push(logical);
  }
  return paths;
}

// Select exactly once, before reading any Desktop frame or starting AGY. Never
// switch an existing owner. Other programs, explicit transports, legacy forks
// and sessions with no native address retain their existing entry points.
function resolveDesktopOwner(
  bridge: AcpBridgeConfig,
  launch: ClaudeLaunchArgs,
  profileName: string,
): DesktopOwner | undefined {
  if (
    !bridge.isLaunched ||
    bridge.isRecorded === true ||
    bridge.isDirect === true ||
    bridge.isInteractive === true ||
    bridge.hasExplicitWire === true ||
    launch.fork ||
    !Bun.env.HOME
  ) {
    return;
  }
  const mode = new Map([
    ["default", ""],
    ["acceptEdits", "accept-edits"],
    ["auto", "auto"],
    ["plan", "plan"],
    ["bypassPermissions", ""],
  ]).get(launch.permissionMode);
  if (mode === undefined) {
    return;
  }
  const isBypassPermissions = launch.permissionMode === "bypassPermissions";
  try {
    return desktopFiles(realpathSync(Bun.env.HOME), profileName, {
      mode,
      isBypassPermissions,
      resume: launch.resume,
    });
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
  }
}
function desktopFiles(
  home: string,
  profileName: string,
  options: { mode: string; isBypassPermissions: boolean; resume: string | undefined },
): DesktopOwner | undefined {
  const { mode, isBypassPermissions } = options;
  const folder = join(home, profileName);
  const library = [
    join(dirname(process.execPath), "libseatd_screen.so"),
    join(home, ".local/lib/seatd/libseatd_screen.so"),
  ].find(existsSync);
  if (!library || realpathSync(folder) !== folder || statSync(folder).uid !== process.getuid?.()) {
    return;
  }
  const settings = join(folder, "settings.json");
  if (realpathSync(settings) !== settings) {
    return;
  }
  const config = parseJsonRecordLine(readFileSync(settings, "utf8"));
  // A process wrapper cannot answer an AGY project trust question for the user.
  const cwd = realpathSync(process.cwd());
  const savedWorkspaces = arrayField(config, "trustedWorkspaces").filter(
    (entry): entry is string => typeof entry === "string" && entry.length > 0,
  );
  if (!isWorkspaceTrusted(savedWorkspaces, cwd)) {
    return;
  }
  const cwdPaths = verifiedWorkingPaths(cwd);
  const missingExact = cwdPaths.filter((dir) => !savedWorkspaces.includes(dir));
  const resumed = resolveResume(folder, cwdPaths, options.resume);
  if (!resumed.isAllowed) {
    return;
  }

  const namespace = mount(folder);
  if (!namespace) {
    return;
  }
  return {
    folder,
    library,
    namespace,
    ...(mode !== "" && { mode }),
    ...(isBypassPermissions && { isBypassPermissions: true }),
    ...(missingExact.length > 0 && { trustedWorkspaces: [...savedWorkspaces, ...missingExact] }),
    ...(resumed.nativeConversation !== undefined && { nativeConversation: resumed.nativeConversation }),
  };
}
function mount(folder: string): string[] | undefined {
  // A supervisor may already have provided a separate private native home.
  // Otherwise the picker's preferences go into a disposable overlay. Only
  // native conversation data is shared back. No settings or token copies.
  const isolated =
    statSync(folder).mode % OWNER_PERMISSIONS === 0 &&
    readFileSync("/proc/self/mountinfo", "utf8")
      .split("\n")
      .some((line) => {
        const fields = line.split(" ");
        return fields[4] === folder && fields[3] !== folder && fields[3] !== "/";
      });
  const namespace: string[] = [];
  if (!isolated) {
    if (!existsSync("/usr/bin/bwrap")) {
      return;
    }
    namespace.push(
      "/usr/bin/bwrap",
      "--bind",
      "/",
      "/",
      "--die-with-parent",
      "--overlay-src",
      folder,
      "--tmp-overlay",
      folder,
    );
    for (const name of ["brain", "conversations", "annotations", "presence"]) {
      const dir = join(folder, name);
      if (existsSync(dir) && realpathSync(dir) === dir) {
        namespace.push("--bind", dir, dir);
      } else if (name === "brain" || name === "conversations") {
        return;
      }
    }
  }
  return namespace;
}

export { type DesktopOwner, isWorkspaceTrusted, resolveDesktopOwner };
