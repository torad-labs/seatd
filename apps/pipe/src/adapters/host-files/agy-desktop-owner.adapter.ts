import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";

import type { ClaudeLaunchArgs } from "../../acp/acp.types.ts";

import type { AcpBridgeConfig } from "../../acp/acp-bridge-config.policy.ts";

import { arrayField, parseJsonRecordLine } from "../../acp/acp-json.policy.ts";

import type { JsonRecord } from "../../acp/acp-json.types.ts";

import { agyModes } from "../../acp/agy-mode-names.policy.ts";

import { dirname, join } from "./agy-folder.policy.ts";

/** The screen library, as each system names one. */
const LIBRARIES = ["libseatd_screen.so", "libseatd_screen.dylib"];

/** AGY's own profile, as the person keeps it. AGY runs on it as it is: nothing is mounted over it or copied. */
interface DesktopOwner {
  folder: string;
  library: string;
  mode?: string;
  /** The launch's folder, when AGY's saved settings do not trust it: AGY is told so for this session alone. */
  trust?: string;
  /** The person wants nothing asked at all. */
  isUnasked?: boolean;
  /** What the launch asks for that AGY has no place for. */
  omitted?: readonly string[];
}

// Select exactly once, before reading any Desktop frame or starting AGY. Never
// switch an existing owner. A launch by Desktop, or one that asks for the terminal
// by name (`--agy-wire=interactive`), gets it, whatever else it asks for: what AGY
// has no place for is named in the opening. Only the ACP wires have another way in.
function resolveDesktopOwner(
  bridge: AcpBridgeConfig,
  launch: ClaudeLaunchArgs,
  profileName: string,
): DesktopOwner | undefined {
  if (
    !(bridge.isLaunched || bridge.isInteractive === true) ||
    bridge.isRecorded === true ||
    bridge.hasExplicitWire === true ||
    !Bun.env.HOME
  ) {
    return;
  }
  const { permissionMode, fork } = launch;
  const mode = agyModes.get(permissionMode) ?? "default";
  const isUnasked = permissionMode === "bypassPermissions";
  const omitted: string[] = [];
  if (!(isUnasked || agyModes.has(permissionMode))) {
    omitted.push(`permissionMode.${permissionMode}`);
  }
  if (fork?.through !== undefined) {
    omitted.push("resumeSessionAt");
  }
  try {
    const files = desktopFiles(realpathSync(Bun.env.HOME), profileName);
    return (
      files && {
        ...files,
        ...(mode !== "default" && { mode }),
        ...(isUnasked && { isUnasked }),
        ...(omitted.length > 0 && { omitted }),
      }
    );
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
function desktopFiles(home: string, profileName: string): DesktopOwner | undefined {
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
  return { folder, library, ...(!isSaved && { trust: cwd }) };
}

export { type DesktopOwner, resolveDesktopOwner, savedSettings };
