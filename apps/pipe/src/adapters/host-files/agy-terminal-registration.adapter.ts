import { existsSync, lstatSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";

import { writePrivateFile } from "@seatd/host/files/private-file";

import { join } from "./agy-folder.policy.ts";

const OWNER_PERMISSIONS = 0o100;

function writeMarker(path: string, name: string): void {
  const written = writePrivateFile(path, new TextEncoder().encode(JSON.stringify({ name })), {
    mode: 0o600,
    unique: crypto.randomUUID(),
    isHidden: true,
  });
  if (!written.ok) {
    throw new Error("Cannot register private native plugin", { cause: written.error });
  }
}

function owned(plugins: string): boolean {
  return (
    existsSync(plugins) && realpathSync(plugins) === plugins && statSync(plugins).uid === process.getuid?.()
  );
}
/** A read-only MCP bundle visible to one owner. Only the SDK loopback relay
 * belongs here. Never open the user's global MCP configuration for writing. */
function sameSlot(privateDir: string, target: string): boolean {
  if (!(existsSync(privateDir) && existsSync(target))) {
    return false;
  }
  return realpathSync(privateDir) === privateDir && realpathSync(target) === target;
}
function registerBundle(
  source: string,
  { plugins, profile }: { plugins: string; profile: string },
  namespace: string[],
  name: "ccd" | "seatd-desktop" = "seatd-desktop",
): (() => void) | undefined {
  const target = join(plugins, name);
  const folder = join(source, ".agents");
  if (!owned(plugins)) {
    return;
  }
  if (namespace.length > 0) {
    try {
      lstatSync(target);
      return; // includes a dangling link
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
        return;
      }
    }
    writeMarker(join(folder, "plugin.json"), name);
    if (!namespace.some((option, i) => option === "--tmp-overlay" && namespace[i + 1] === plugins)) {
      namespace.push("--overlay-src", plugins, "--tmp-overlay", plugins);
    }
    namespace.push("--ro-bind", folder, target);
    return () => undefined; // mount dies with owner, registration owns its private folder
  }
  // A confined launcher may already supply the namespace. No nested user
  // namespace, writes through the global path, or trust in a path string.
  // Require the identical private slot mounted from the disposable AGY home.
  const privateDir = join(profile, name);
  if (!sameSlot(privateDir, target)) {
    return;
  }
  const local = lstatSync(privateDir);
  const visible = lstatSync(target);
  if (
    !local.isDirectory() ||
    local.uid !== process.getuid?.() ||
    local.mode % OWNER_PERMISSIONS !== 0 ||
    local.dev !== visible.dev ||
    local.ino !== visible.ino
  ) {
    return;
  }
  const marker = join(privateDir, "plugin.json");
  const config = join(privateDir, "mcp_config.json");
  symlinkSync(join(folder, "mcp_config.json"), config);
  try {
    writeMarker(marker, name);
  } catch (error) {
    rmSync(config, { force: true });
    throw error;
  }
  return () => {
    rmSync(marker, { force: true });
    rmSync(config, { force: true });
  };
}

export { registerBundle };
