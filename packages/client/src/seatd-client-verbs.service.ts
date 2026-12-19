import { CAPABILITY, isCapabilityAdvertised } from "@seatd/protocol/capabilities";
import type { AttachAck, SubscribeAck } from "@seatd/protocol/messages.types";
import { err, type Result } from "@seatd/protocol/protocol-result";
import { SEAT_CLASSIFICATION_CAPABILITY } from "@seatd/protocol/seat-classification";
import type { BypassFirstLaunchResult } from "@seatd/protocol/verb-bypass-first-launch";
import type {
  DeclareResult,
  RecoverResult,
  StartResult,
  UndeclareResult,
} from "@seatd/protocol/verb-results-lifecycle";
import type { AliveResult, ListResult, QuiesceResult } from "@seatd/protocol/verb-results-roster";
import type {
  EmptyResult,
  KillResult,
  ReadScreenResult,
  ResizeResult,
  SubmitResult,
} from "@seatd/protocol/verb-results-seat-input";
import { readResizeResult } from "@seatd/protocol/verb-results-seat-input";
import type { AttachTokenMintResult } from "@seatd/protocol/verb-results-session";
import type { SpawnResult } from "@seatd/protocol/verb-results-spawn";
import {
  SUBSCRIBE_EVENTS_CAPABILITY,
  type SubscribeEventsAck,
  type SubscribeEventsArguments,
} from "@seatd/protocol/verb-subscribe-events";
import type { WhoamiResult } from "@seatd/protocol/verb-whoami";
import { DECLARE_IF_ABSENT_CAPABILITY } from "@seatd/protocol/verbs-lifecycle";
import { type ClientFailure, refusedFailure } from "./client-failure.ts";
import { type GroupClientVerbs, groupVerbsOf } from "./group-verbs.service.ts";
import { whenLaunchRead } from "./launch-capabilities.service.ts";
import { messagingVerbsOf } from "./messaging-verbs.service.ts";
import { type ObservationClientVerbs, observationVerbsOf } from "./observation-verbs.service.ts";
import type {
  AttachRequest,
  CallOptions,
  DeclareRequest,
  ResizeRequest,
  SeatdClient,
  SpawnRequest,
  StartRequest,
  SubmitRequest,
  SubscribeOptions,
  WriteRequest,
} from "./seatd-client.types.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";
import type { SessionIdentityClientVerbs } from "./session-identity.types.ts";
import { sessionIdentityVerbsOf } from "./session-identity-verbs.service.ts";
import { argsOf, exitDetailArgOf, launchFieldsOf, placementOf } from "./verb-arguments.policy.ts";
import { type WorkspaceClientVerbs, workspaceVerbsOf } from "./workspace-verbs.service.ts";

/** What a call answers with: the verb's result, or why the call failed. */
type Reply<Value> = Promise<Result<Value, ClientFailure>>;

/** The verbs that put bytes into a seat or read its screen. */
type InputVerbs = Pick<SeatdClient, "write" | "submit" | "readScreen" | "resize" | "signal">;

/** The verbs that start a seat's process, end it, or watch it. */
type SessionVerbs = Pick<SeatdClient, "spawn" | "kill" | "attach" | "subscribe" | "subscribeEvents">;

/** The verbs about the daemon itself, and the one that sends a verb an extension serves. */
type DaemonVerbs = Pick<SeatdClient, "list" | "alive" | "whoami" | "mintAttachToken" | "quiesce" | "call">;

/** The fleet verbs that keep a seat's declaration and start seats from it. */
type DeclarationVerbs = Pick<
  SeatdClient,
  "declare" | "undeclare" | "start" | "stop" | "resume" | "restart" | "recover" | "bypassOnFirstLaunch"
>;

/** The fleet verbs for messages and a seat's status, and the one that names a token's seat. */

/** Every verb the client sends. */
type ClientVerbs = InputVerbs &
  SessionIdentityClientVerbs &
  SessionVerbs &
  DaemonVerbs &
  DeclarationVerbs &
  ReturnType<typeof messagingVerbsOf> &
  WorkspaceClientVerbs &
  GroupClientVerbs &
  ObservationClientVerbs;

/** What a crop of a seat's screen is asked for with, or nothing when the whole stream is. */
function viewportArgsOf(viewport: AttachRequest["viewport"]): { cols: number; rows: number } | undefined {
  if (viewport === undefined) {
    return undefined;
  }
  return { cols: viewport.cols, rows: viewport.rows };
}

/**
 * Kills the seat. A daemon that does not list `kill-episode-label` reads `kill` with the seat alone, so
 * the label would be dropped and the seat killed whichever generation holds its name: the very kill the
 * label exists to prevent. Against such a daemon a label is never sent, and the call is refused here.
 */
function killOn(
  connection: SeatdConnection,
  seat: string,
  episodeLabel: string | undefined,
): Reply<KillResult> {
  if (
    episodeLabel !== undefined &&
    !isCapabilityAdvertised(connection.hello.capabilities, CAPABILITY.killEpisodeLabel)
  ) {
    return Promise.resolve(
      err(
        refusedFailure(
          "MALFORMED",
          `the daemon does not list ${CAPABILITY.killEpisodeLabel}, so it would ignore the episode label and kill the seat`,
        ),
      ),
    );
  }
  return connection.sendVerb("kill", argsOf({ seat, episodeLabel }));
}

function inputVerbsOf(connection: SeatdConnection): InputVerbs {
  return {
    write(request: WriteRequest): Reply<EmptyResult> {
      return connection.sendVerb(
        "write",
        argsOf({ seat: request.seat, bytes: request.bytes, enc: request.encoding }),
      );
    },
    submit(request: SubmitRequest): Reply<SubmitResult> {
      return connection.sendVerb("submit", argsOf({ seat: request.seat, text: request.text }));
    },
    readScreen(seat: string, sinceHash?: string): Reply<ReadScreenResult> {
      return connection.sendVerb("readScreen", argsOf({ seat, sinceHash }));
    },
    resize(request: ResizeRequest): Reply<ResizeResult> {
      return connection.sendVerbReadBy("resize", {
        args: argsOf({
          seat: request.seat,
          cols: request.cols,
          rows: request.rows,
          viewport: request.isViewport,
        }),
        read: readResizeResult,
        localViewportGeneration: request.localViewportGeneration,
      });
    },
    signal(seat: string, sig: string): Reply<EmptyResult> {
      return connection.sendVerb("signal", argsOf({ seat, sig }));
    },
  };
}

function sessionVerbsOf(connection: SeatdConnection): SessionVerbs {
  return {
    spawn(request: SpawnRequest): Reply<SpawnResult> {
      const hasClassification =
        request.kind !== undefined || request.isEphemeral !== undefined || request.tags !== undefined;
      if (
        hasClassification &&
        !isCapabilityAdvertised(connection.hello.capabilities, SEAT_CLASSIFICATION_CAPABILITY)
      ) {
        return Promise.resolve(
          err(
            refusedFailure(
              "MALFORMED",
              `the daemon does not list ${SEAT_CLASSIFICATION_CAPABILITY}, so it would ignore kind, ephemeral and tags`,
            ),
          ),
        );
      }
      return connection.sendVerb(
        "spawn",
        argsOf({
          seat: request.seat,
          provider: request.provider,
          workDir: request.workDir,
          episodeLabel: request.episodeLabel,
          extraArgs: request.extraArgs,
          argv: request.argv,
          env: request.env,
          model: request.model,
          policyLineage: request.policyLineage,
          labels: request.labels,
          kind: request.kind,
          ephemeral: request.isEphemeral,
          tags: request.tags,
        }),
      );
    },
    kill(seat: string, episodeLabel?: string): Reply<KillResult> {
      return killOn(connection, seat, episodeLabel);
    },
    attach(request: AttachRequest): Reply<AttachAck> {
      const { viewport } = request;
      return connection.sendVerb(
        "attach",
        argsOf({
          seat: request.seat,
          viewport: viewportArgsOf(viewport),
          inputModes: request.shouldRestoreInputModes,
          terminalReplies: request.shouldAnswerTerminalQueries,
        }),
      );
    },
    subscribe(seat: string, options?: SubscribeOptions): Reply<SubscribeAck> {
      return connection.sendVerb("subscribe", argsOf({ seat, exitDetail: exitDetailArgOf(options) }));
    },
    subscribeEvents(request: SubscribeEventsArguments): Reply<SubscribeEventsAck> {
      if (!isCapabilityAdvertised(connection.hello.capabilities, SUBSCRIBE_EVENTS_CAPABILITY)) {
        return Promise.resolve(
          err(refusedFailure("BACKEND_DENIED", `daemon does not offer ${SUBSCRIBE_EVENTS_CAPABILITY}`)),
        );
      }
      if (request.scope === "group") {
        return connection.sendVerb("subscribeEvents", argsOf({ scope: "group", group: request.group }));
      }
      return connection.sendVerb("subscribeEvents", argsOf({ scope: "all" }));
    },
  };
}

function daemonVerbsOf(connection: SeatdConnection): DaemonVerbs {
  return {
    list(): Reply<ListResult> {
      return connection.sendVerb("list");
    },
    alive(seat: string): Reply<AliveResult> {
      return connection.sendVerb("alive", argsOf({ seat }));
    },
    whoami(): Reply<WhoamiResult> {
      return connection.sendVerb("whoami");
    },
    mintAttachToken(seat: string): Reply<AttachTokenMintResult> {
      return connection.sendVerb("attach_token_mint", argsOf({ seat }));
    },
    quiesce(): Reply<QuiesceResult> {
      return connection.sendVerb("quiesce");
    },
    call<Value>(verb: string, request: CallOptions<Value>): Reply<Value> {
      return connection.sendVerbReadBy(verb, { ...request, args: request.args });
    },
  };
}

function declarationVerbsOf(connection: SeatdConnection): DeclarationVerbs {
  return {
    declare(request: DeclareRequest): Reply<DeclareResult> {
      if (
        request.ifAbsent === true &&
        !isCapabilityAdvertised(connection.hello.capabilities, DECLARE_IF_ABSENT_CAPABILITY)
      ) {
        return Promise.resolve(
          err(
            refusedFailure(
              "MALFORMED",
              `the daemon does not list ${DECLARE_IF_ABSENT_CAPABILITY}, so it would ignore ifAbsent and update an existing declaration`,
            ),
          ),
        );
      }
      return whenLaunchRead({ connection, ...placementOf(request) }, () =>
        connection.sendVerb(
          "declare",
          argsOf({
            ...launchFieldsOf(request),
            ifAbsent: request.ifAbsent,
            harnessSessionId: request.harnessSessionId,
            endpoint: request.endpoint,
          }),
        ),
      );
    },
    undeclare(seat: string): Reply<UndeclareResult> {
      return connection.sendVerb("undeclare", argsOf({ seat }));
    },
    start(request: StartRequest): Reply<StartResult> {
      return whenLaunchRead({ connection, ...placementOf(request) }, () =>
        connection.sendVerb(
          "start",
          argsOf({ ...launchFieldsOf(request), resumeSessionId: request.resumeSessionId }),
        ),
      );
    },
    stop(seat: string): Reply<KillResult> {
      return connection.sendVerb("stop", argsOf({ seat }));
    },
    resume(seat: string, sessionId?: string): Reply<StartResult> {
      return connection.sendVerb("resume", argsOf({ seat, sessionId }));
    },
    restart(seat: string, sessionId?: string): Reply<StartResult> {
      return connection.sendVerb("restart", argsOf({ seat, sessionId }));
    },
    recover(): Reply<RecoverResult> {
      return connection.sendVerb("recover");
    },
    bypassOnFirstLaunch(session: string): Reply<BypassFirstLaunchResult> {
      return connection.sendVerb("bypassOnFirstLaunch", argsOf({ session }));
    },
  };
}

/** Every verb the client sends, each over the connection it was given. */
export function verbsOf(connection: SeatdConnection): ClientVerbs {
  return {
    ...inputVerbsOf(connection),
    ...sessionVerbsOf(connection),
    ...daemonVerbsOf(connection),
    ...declarationVerbsOf(connection),
    ...messagingVerbsOf(connection),
    ...workspaceVerbsOf(connection),
    ...sessionIdentityVerbsOf(connection),
    ...groupVerbsOf(connection),
    ...observationVerbsOf(connection),
  };
}
