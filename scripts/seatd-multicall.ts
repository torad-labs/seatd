import { runAttachEntry } from "../apps/cli/src/attach-entry.ts";
import { runSeatdEntry } from "../apps/cli/src/cli/seatd-run-entry.ts";
import { runSeatEntry } from "../apps/cli/src/launch/seat-entry.ts";
import { runSendEntry } from "../apps/cli/src/send/send-entry.ts";
import { runDaemonEntry } from "../apps/feature-daemon/src/daemon-entry.ts";
import { runPipeEntry } from "../apps/pipe/src/pipe-entry.ts";
import { runHolderEntry } from "../apps/terminal-holder/src/holder-entry.ts";
import { runWebEntry } from "../apps/web/src/web-entry.ts";
import { runWorkflowsEntry } from "../apps/workflows/src/workflows-entry.ts";
import { resolveMulticallDispatch } from "./multicall-dispatch.ts";

const ARGV_OFFSET = 2;

const dispatch = resolveMulticallDispatch({
  argv0: process.argv0,
  args: Bun.argv.slice(ARGV_OFFSET),
});

switch (dispatch.applet) {
  case "daemon":
    await runDaemonEntry(dispatch.args);
    break;
  case "holder":
    await runHolderEntry(dispatch.args);
    break;
  case "pipe":
    await runPipeEntry(dispatch.args);
    break;
  case "web":
    await runWebEntry(dispatch.args);
    break;
  case "workflows":
    await runWorkflowsEntry(dispatch.args);
    break;
  case "attach":
    await runAttachEntry(dispatch.args);
    break;
  case "send":
    await runSendEntry(dispatch.args);
    break;
  case "seat":
    await runSeatEntry(dispatch.args);
    break;
  case "seatd":
    await runSeatdEntry(dispatch.args);
    break;
  default: {
    const unreachable: never = dispatch.applet;
    throw new Error(`unhandled multicall applet: ${String(unreachable)}`);
  }
}
