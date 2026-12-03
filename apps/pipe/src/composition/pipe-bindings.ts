import { describeConnectionFailure } from "@seatd/client/connection-failure";
import { connectToDaemon } from "@seatd/client/fleet-connection";
import type { SeatdClient } from "@seatd/client/seatd-client";
import { err, type Result } from "@seatd/protocol/protocol-result";
import type { Environment } from "@seatd/protocol/variable-names";
import {
  controlCancelRequest,
  controlError,
  controlOk,
  mcpMessageRequest,
} from "../acp/acp-control-frames.policy.ts";
import { errorResultFrame, sessionStateChangedFrame } from "../acp/acp-frames.policy.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "../acp/acp-json.policy.ts";
import { runAcpLaunchHook } from "../acp/acp-launch-witness.adapter.ts";
import { runAcp } from "../acp/acp-process.adapter.ts";
import { hasTranscript, sessionIdOfPid } from "../acp/acp-session-lookup.adapter.ts";
import { isMcpReplyError, mcpReplyTextOf, pickerModelIdOf } from "../acp/acp-start-session-model.policy.ts";
import { isEnforcerCall } from "../acp/acp-start-session-proposal.policy.ts";
import { createStartSessionEnforcer } from "../acp/acp-start-session-proposals.service.ts";
import { runSyncAgy } from "../acp/agy-mirror.adapter.ts";
import { appendFileTextSync } from "../adapters/host-files/append-file.adapter.ts";
import { runCodex } from "../codex/codex-process.adapter.ts";
import type { PipeCommandBindings } from "../pipe/pipe-launch.port.ts";

/** The shared connection (@seatd/client), its failure said in the one line the launcher logs. */
async function connectForPipe(input: {
  readonly env: Environment;
  readonly rootFlag: string | undefined;
}): Promise<Result<SeatdClient, { readonly reason: string }>> {
  const connected = await connectToDaemon(input);
  if (connected.ok) {
    return connected;
  }
  return err({ reason: describeConnectionFailure(connected.error) });
}

/**
 * What `seatd-pipe` runs with: the launcher's ports (`pipe-launch.port.ts`, `pipe-desktop.port.ts`) filled with this
 * app's own translators, its Desktop frame encoders and the shared daemon connection. The one program holds the
 * launcher, the ACP translator and the Codex translator, and nothing of another app (37-splice-bundled-seatd.md 4.1).
 */
const pipeBindings: PipeCommandBindings = {
  runAcp,
  runAcpLaunchHook,
  runCodex,
  runSyncAgy,
  process: {
    appendRecordLine: appendFileTextSync,
    connectToDaemon: connectForPipe,
    hasTranscript,
    sessionIdOfPid,
    desktop: {
      frames: { controlCancelRequest, controlError, controlOk, errorResultFrame, sessionStateChangedFrame },
      startSession: {
        createStartSessionEnforcer,
        isEnforcerCall,
        isJsonRecord,
        isMcpReplyError,
        mcpMessageRequest,
        mcpReplyTextOf,
        pickerModelIdOf,
        recordField,
        stringField,
        wireObject,
      },
    },
  },
};

export { pipeBindings };
