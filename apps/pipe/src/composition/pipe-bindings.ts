import { describeConnectionFailure } from "@seatd/client/connection-failure";
import { connectToDaemon } from "@seatd/client/fleet-connection";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { privateKeyText } from "@seatd/host/private-channel";
import { err, type Result } from "@seatd/protocol/protocol-result";
import type { Environment } from "@seatd/protocol/variable-names";
import { controlCancelRequest, controlError, controlOk } from "../acp/acp-control-frames.policy.ts";
import { errorResultFrame, sessionStateChangedFrame } from "../acp/acp-frames.policy.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { runAcpLaunchStart } from "../acp/acp-launch-start.adapter.ts";
import { runAcpLaunchHook } from "../acp/acp-launch-witness.adapter.ts";
import { runAcp } from "../acp/acp-process.adapter.ts";
import { hasTranscript, sessionIdOfPid } from "../acp/acp-session-lookup.adapter.ts";
import { runSyncAgy } from "../acp/agy-mirror.adapter.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import { runCodex } from "../codex/codex-process.adapter.ts";
import { launcherConnections } from "../pipe/launcher-channel.service.ts";
import type { PipeCommandBindings } from "../pipe/pipe-launch.port.ts";
import { hostWatchesSeeWrites } from "./platform.ts";

const bindLauncher = launcherConnections();

/** The shared connection (@seatd/client), its failure said in the one line the launcher logs. */
async function connectForPipe(input: {
  readonly env: Environment;
  readonly rootFlag: string | undefined;
}): Promise<Result<SeatdClient, { readonly reason: string }>> {
  const initial = privateKeyText();
  const connected = await connectToDaemon({ ...input, launcherKey: initial });
  if (connected.ok) {
    return { ok: true, value: bindLauncher(connected.value, initial) };
  }
  return err({ reason: describeConnectionFailure(connected.error) });
}

/**
 * What `seatd-pipe` runs with: the launcher's ports (`pipe-launch.port.ts`, `pipe-desktop.port.ts`) filled with this
 * app's own translators, its Desktop frame encoders and the shared daemon connection. The one program holds the
 * launcher, the `agy` translator and the Codex translator, and nothing of another app (37-splice-bundled-seatd.md
 * 4.1).
 */
const pipeBindings: PipeCommandBindings = {
  runAcp: (argv: readonly string[]): Promise<number> =>
    runAcp(argv, { canSeeWrites: hostWatchesSeeWrites() }),
  runAcpLaunchHook,
  runAcpLaunchStart,
  runCodex,
  runSyncAgy: (argv: readonly string[]): Promise<void> =>
    runSyncAgy(argv, { canSeeWrites: hostWatchesSeeWrites() }),
  process: {
    appendRecordLine: appendFileTextSync,
    connectToDaemon: connectForPipe,
    hasTranscript,
    sessionIdOfPid,
    desktop: {
      frames: { controlCancelRequest, controlError, controlOk, errorResultFrame, sessionStateChangedFrame },
      startSession: { isJsonRecord, recordField, stringField, wireObject },
    },
  },
};

export { pipeBindings };
