import type { ProcessIdentity, Read } from "@seatd/host/process-facts.port";
import { hostProcesses } from "../composition/platform.ts";
import type { ClaudeLaunchArgs } from "./acp.types.ts";
import type { AcpBridgeConfig } from "./acp-bridge-config.policy.ts";
import { provenanceOf } from "./acp-carried-launches.policy.ts";
import { type ConnectionWitnesses, createConnectionWitnesses } from "./acp-connection-witnesses.adapter.ts";
import { type LauncherLife, launcherLifeOf } from "./acp-launcher-identity.policy.ts";

/*
 * The launch witnesses of a `seatd-pipe --acp` process as it starts (`acp-process.adapter.ts`), and the host's
 * answer for the launcher it was told of.
 *
 * What a starting translator may take over of the sessions before it is said by its own arguments and by the host
 * (`provenanceOf`), never by its environment: Desktop's id for a session is a variable every process started under
 * that session inherits, a translator of another session nested in it among them, so it names nobody.
 */

/** One read of the host for a pid; unreadable where the host has no process reads. */
function readLauncherIdentity(pid: number): Read<ProcessIdentity> {
  return hostProcesses()?.identity(pid) ?? { kind: "unreadable", reason: "no process reads on this host" };
}

/** What the host answers now for the launcher this translator was told of; none when it was told of none. */
function launcherLifeNow(bridge: Pick<AcpBridgeConfig, "launcher">): LauncherLife | undefined {
  if (bridge.launcher === undefined) {
    return undefined;
  }
  return launcherLifeOf(bridge.launcher, readLauncherIdentity(bridge.launcher.pid));
}

/**
 * The witnesses of the session this translator runs, having taken over the commands an earlier translator of that
 * session left running: they are this one's to account for.
 */
function startedWitnessesOf(
  bridge: AcpBridgeConfig,
  started: { readonly launch: ClaudeLaunchArgs; log(line: string): void },
): ConnectionWitnesses {
  const { launch } = started;
  const { session, asked } = provenanceOf({
    resume: launch.resume,
    sessionId: launch.sessionId,
    argv: bridge.restArgv,
    said: bridge,
    life: launcherLifeNow(bridge),
  });
  const witnesses = createConnectionWitnesses({
    env: Bun.env,
    isScheduleDenied: bridge.isScheduleOwner === true,
    session,
    log: (line: string): void => started.log(line),
  });
  witnesses.takeOver(asked);
  return witnesses;
}

export { readLauncherIdentity, startedWitnessesOf };
