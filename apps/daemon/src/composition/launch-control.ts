import { resolveFolder } from "#adapters/transcripts/transcript-files.ts";
import { parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { LauncherBinding } from "#kernel/launcher.repository.ts";
import type { LaunchControl } from "#server/launch-lineage.service.ts";
import type { RootBase } from "./daemon-base.ts";

/** `path` with its links followed, or undefined for text that is no path: it is read off the wire before the parse. */
function resolvedPathOf(path: string): string | undefined {
  if (!parseAbsolutePath(path).ok) {
    return undefined;
  }
  return resolveFolder(path);
}

export function launchControlOf(base: RootBase): LaunchControl {
  const { facts, machine } = base.host;
  function tokenBinding(token: string): LauncherBinding | undefined {
    const seat = base.access.identify(token);
    if (seat === undefined) {
      return undefined;
    }
    const row = base.storage.launchers.get(seat);
    if (row === undefined || row.tokenDigest !== Bun.SHA256.hash(token, "hex")) {
      return undefined;
    }
    return row;
  }
  return {
    bindings: base.storage.launchers,
    tokenBinding,
    resolvePath: resolvedPathOf,
    facts,
    ids: base.ids,
    boot: machine.bootId() ?? null,
  };
}
