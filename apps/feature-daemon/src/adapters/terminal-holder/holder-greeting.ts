import { encodeHello } from "@seatd/holder-protocol/holder-encoders";
import { controllerProof } from "@seatd/holder-protocol/holder-frames";
import type { WelcomeHeard } from "@seatd/holder-protocol/holder-messages.types";
import {
  HOLDER_CAPABILITIES,
  HOLDER_PROTOCOL_VERSION,
  PROTECTED_CONTROL,
} from "@seatd/holder-protocol/holder-protocol";
import { CONTROL_TAG_BYTES, sequence } from "@seatd/host/control-channel";
import { describePeerBuild } from "@seatd/protocol/build-identity";
import type { HolderConnection, HolderEvents, HolderRefusal } from "#features/seats/terminal-holder.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { end, type Session, send } from "./holder-session-state.ts";

function welcomed(session: Session, welcome: WelcomeHeard): void {
  if (welcome.protocol !== HOLDER_PROTOCOL_VERSION) {
    session.answer.resolve(
      err({ kind: "refused", reason: `the terminal holder speaks protocol ${welcome.protocol}, not 1` }),
    );
    end(session, "the terminal holder speaks another protocol");
    return;
  }
  if (welcome.capabilities.includes(PROTECTED_CONTROL) !== (session.controller !== undefined)) {
    end(session, "holder control negotiation did not match its welcome");
    return;
  }
  if (session.controller === undefined) {
    session.logger.warn("legacy holder: existing terminals stay live without protected handover", {});
  }
  session.greeting = undefined;
  session.logger.info("the terminal holder welcomed this daemon", {
    holderPid: welcome.holder.pid,
    instance: welcome.holder.instance,
    startedAt: new Date(welcome.holder.startedAt).toISOString(),
    protocol: welcome.protocol,
    capabilities: welcome.capabilities,
    replayBytes: welcome.replayBytes,
    build: describePeerBuild(welcome.build),
  });
  session.phase = { kind: "handing", welcome, held: [] };
}

function answerChallenge(session: Session, challenge: Uint8Array): void {
  const { greeting } = session;
  if (
    session.phase.kind !== "greeting" ||
    greeting === undefined ||
    session.controller !== undefined ||
    challenge.length !== CONTROL_TAG_BYTES
  ) {
    end(session, "invalid holder challenge");
    return;
  }
  const channel = sequence(greeting.token, { challenge, pid: process.pid });
  const sent = send(session, ok(controllerProof(channel.tag(greeting.bytes))));
  if (sent.ok) {
    session.controller = channel;
  }
}

interface SessionOptions {
  readonly socketPath: string;
  readonly token: string;
  readonly events: HolderEvents;
  readonly logger: Logger;
  readonly clock: Clock;
  /** The caller's monotonic deadline, shared by every startup attempt. */
  readonly deadline: number;
}

/** A completed or refused greeting always cancels its deadline, including when the peer closes. */
async function greet(
  session: Session,
  options: SessionOptions,
): Promise<Result<HolderConnection, HolderRefusal>> {
  if (session.phase.kind === "ended") {
    return session.answer.promise;
  }
  const expire = (): void => {
    if (session.phase.kind !== "live") {
      end(session, "the terminal holder did not finish its handover before the connection deadline");
    }
  };
  const remaining = options.deadline - options.clock.monotonicMs();
  const timer = options.clock.setTimer(Math.max(0, remaining), expire);
  try {
    if (remaining <= 0) {
      expire();
    } else {
      const hello = encodeHello({
        protocol: HOLDER_PROTOCOL_VERSION,
        token: options.token,
        capabilities: HOLDER_CAPABILITIES,
      });
      if (hello.ok) {
        session.greeting = { token: options.token, bytes: hello.value };
      }
      send(session, hello);
    }
    return await session.answer.promise;
  } finally {
    options.clock.clearTimer(timer);
  }
}

export { answerChallenge, greet, type SessionOptions, welcomed };
