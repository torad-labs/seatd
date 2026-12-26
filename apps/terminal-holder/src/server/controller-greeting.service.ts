import { encodeRefused } from "@seatd/holder-protocol/holder-encoders";
import { encodeRawFrame, type RawFrame } from "@seatd/holder-protocol/holder-frames";
import type { HelloMessage } from "@seatd/holder-protocol/holder-messages.types";
import {
  CONTROL_CHALLENGE,
  EXACT_STOP_CAPABILITY,
  OUTPUT_GAP_CAPABILITY,
  PROTECTED_CONTROL,
  TERMINAL_WAIT_CAPABILITY,
} from "@seatd/holder-protocol/holder-protocol";
import { readControllerFrame } from "@seatd/holder-protocol/holder-readers";
import { helloRefusal, isNegotiated } from "./hello.policy.ts";
import { type HolderConnection, sendEncodedFrame } from "./holder-connection-io.service.ts";
import type { HolderServerDeps } from "./holder-server.port.ts";

export function greetController(
  connection: HolderConnection,
  frame: RawFrame,
  {
    deps,
    drop,
    retire,
    accept,
  }: { deps: HolderServerDeps; drop(reason: string): void; retire(): void; accept(): void },
): void {
  const read = readControllerFrame(frame);
  if (!read.ok || read.value?.kind !== "hello") {
    drop("its first frame was not hello");
    return;
  }
  const hello: HelloMessage = read.value;
  const terms = { offered: hello.capabilities, advertised: deps.capabilities };
  connection.canReportGap = isNegotiated(terms, OUTPUT_GAP_CAPABILITY);
  connection.canObserveWait = isNegotiated(terms, TERMINAL_WAIT_CAPABILITY);
  connection.canStopExact = isNegotiated(terms, EXACT_STOP_CAPABILITY);
  const refusal = helloRefusal({ token: deps.token, protocol: deps.protocol }, hello);
  if (refusal !== undefined) {
    deps.logger.warn("a controller was refused", { connection: connection.serial, reason: refusal });
    retire();
    sendEncodedFrame(connection, encodeRefused({ reason: refusal }));
    connection.queue.finish();
    return;
  }
  const { control } = connection.transport;
  if (control !== undefined) {
    if (!isNegotiated(terms, PROTECTED_CONTROL)) {
      drop("a protected controller is required");
      return;
    }
    connection.isChallenged = true;
    sendEncodedFrame(
      connection,
      encodeRawFrame({ kind: CONTROL_CHALLENGE, payload: control.challenge(frame) }),
    );
    return;
  }
  accept();
}
