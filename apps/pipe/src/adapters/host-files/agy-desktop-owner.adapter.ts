import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";

import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";

import type { AcpBridgeConfig } from "../../acp/acp-bridge-config.policy.ts";

import { arrayField, parseJsonRecordLine } from "../../acp/acp-json.policy.ts";

import type { JsonRecord } from "../../acp/acp-json.types.ts";

import { dirname, join } from "./agy-folder.policy.ts";

const CONVERSATION = /^[a-f0-9-]{36}$/u;
/** The screen library, as each system names one. */
const LIBRARIES = ["libseatd_screen.so", "libseatd_screen.dylib"];

/** AGY's own profile, as the person keeps it. AGY runs on it as it is: nothing is mounted over it or copied. */
interface DesktopOwner {
  folder: string;
  library: string;
  mode?: string;
  /** The launch's folder, when AGY's saved settings do not trust it: AGY is told so for this session alone. */
  trust?: string;
}

// Select exactly once, before reading any Desktop frame or starting AGY. Never
// switch an existing owner. A launch by Desktop, or one that asks for the terminal
// by name (`--agy-wire=interactive`), gets it. The ACP wires, forks and sessions
// with no native address retain their existing entry points.
function resolveDesktopOwner(
  bridge: AcpBridgeConfig,
  launch: ClaudeLaunchArgs,
  profileName: string,
): DesktopOwner | undefined {
  if (
    !(bridge.isLaunched || bridge.isInteractive === true) ||
    bridge.isRecorded === true ||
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
  ]).get(launch.permissionMode);
  if (mode === undefined) {
    return;
  }
  try {
    return desktopFiles(realpathSync(Bun.env.HOME), profileName, { mode, resume: launch.resume });
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
  }
}
/** What AGY has saved in its profile. One it has saved nothing in yet, as after a first sign-in, is an empty one. */
function savedSettings(folder: string): JsonRecord | undefined {
  const path = join(folder, "settings.json");
  if (!existsSync(path)) {
    return {};
  }
  if (realpathSync(path) !== path) {
    throw new Error("Profile link");
  }
  return parseJsonRecordLine(readFileSync(path, "utf8"));
}
function desktopFiles(
  home: string,
  profileName: string,
  options: { mode: string; resume: string | undefined },
): DesktopOwner | undefined {
  const { mode } = options;
  const folder = join(home, profileName);
  const library = [dirname(process.execPath), join(home, ".local/lib/seatd")]
    .flatMap((place) => LIBRARIES.map((name) => join(place, name)))
    .find(existsSync);
  if (!library || realpathSync(folder) !== folder || statSync(folder).uid !== process.getuid?.()) {
    return;
  }
  const config = savedSettings(folder);
  // Desktop starts its agent in the folder the person opened the session in and asks nothing more there: the launch
  // is their word for that folder. AGY is told so for this one session, and nothing is written to its settings. No
  // question on AGY's screen is answered for them.
  const cwd = realpathSync(process.cwd());
  const isSaved = arrayField(config, "trustedWorkspaces").includes(cwd);
  if (
    options.resume !== undefined &&
    options.resume !== "" &&
    !(
      CONVERSATION.test(options.resume) &&
      existsSync(join(folder, "brain", options.resume, ".system_generated/logs/transcript_full.jsonl"))
    )
  ) {
    return;
  }

  return { folder, library, ...(mode !== "" && { mode }), ...(!isSaved && { trust: cwd }) };
}

export { type DesktopOwner, resolveDesktopOwner, savedSettings };
