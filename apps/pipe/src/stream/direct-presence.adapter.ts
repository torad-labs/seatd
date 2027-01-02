import { messageOf } from "@seatd/protocol/thrown-error";
import type { JsonRecord, SessionRecordStore } from "../acp/acp.types.ts";
import {
  claudeConfigDirOf,
  claudeSessionRecordPathOf,
  claudeSessionsDirOf,
} from "../acp/acp-files.adapter.ts";
import { parseJsonRecordLine, recordField, stringField } from "../acp/acp-json.policy.ts";
import { ownedRecord } from "../acp/acp-owned-record.service.ts";
import type { PeerInbox, PeerOutcome, PeerWireMessage } from "../acp/acp-peer.types.ts";
import { canNamePeerSocket, type PeerSocketMode } from "../acp/acp-peer-record.policy.ts";
import { openAcpPeerSocket } from "../acp/acp-peer-socket.adapter.ts";
import { peerUserLine } from "../acp/acp-peer-wire.policy.ts";
import { createSessionRecordStore } from "../acp/acp-session-record.adapter.ts";
import type { AcpShutdownSignals } from "../acp/acp-shutdown-signals.adapter.ts";
import { isForeignLine, recordedAuthorOf, userReplayFrame } from "../acp/acp-user-author.policy.ts";
import type { HistoryNote } from "./direct-history.policy.ts";
import type { Observation } from "./operation.types.ts";

/*
 * How other programs find this chat and write to it while it runs: the session record they look it up in, the socket
 * a peer writes to, and the word each sender gets of its message. Nothing here decides when AGY reads a message, or
 * holds one back. It is given to AGY as it comes, as Claude Desktop's own are.
 *
 * What is kept is each message that Desktop did not send itself, by its name, from when it comes until AGY has read
 * it, its sender has it back or the connection lost it. That is when it is shown in Desktop, written in the chat's
 * history and answered to its sender, and it is let go then.
 */

interface PresenceOptions {
  readonly version: string;
  /** The name Desktop opened the chat by. AGY's own name takes its place once AGY gives it. */
  readonly sessionId: string;
  /** What the launcher said of the daemon that holds the seat (`--peer-socket`). */
  readonly peerSocket: PeerSocketMode | undefined;
  readonly cleanup: AcpShutdownSignals["cleanup"];
  show(frame: JsonRecord): void;
  /** Writes in the history of AGY's `conversation` what became of messages. */
  keep(conversation: string, note: HistoryNote): void;
  log(line: string): void;
}

/** A message Desktop did not send itself, on its way to AGY. */
interface Foreign {
  readonly line: JsonRecord;
  settle(outcome: PeerOutcome): void;
}

/** How AGY came to read a message, in the same words: as an input of its own, or within an answer it was giving. */
const READ = { alone: "inbox_entered", joined: "absorbed_mid_turn" } as const;

/** Why a message that AGY did not read is out of its queue, in the words Claude Code's own history has for it. */
const UNREAD = {
  handedBack: "cleared_on_cancel",
  unavailable: "inbox_rejected",
  lost: "inbox_unconfirmed",
} as const;

/** Where Claude Code's sessions keep their records. */
function sessionsDir(): string | undefined {
  return claudeSessionsDirOf(claudeConfigDirOf(Bun.env));
}

/** Where they are for a home that names no other place, which a peer may read instead. */
function homeSessionsDir(): string | undefined {
  return claudeSessionsDirOf(claudeConfigDirOf(Object.fromEntries([["HOME", Bun.env.HOME]])));
}

function isOfPeer(line: JsonRecord): boolean {
  return recordField(line, "origin")?.kind === "peer";
}

/** What the chat's history says of a message's way through the queue, for whoever waits to see it there. */
function operationsOf({ line }: Foreign, reason: string): HistoryNote["operations"] {
  const commandUuid = stringField(line, "uuid");
  if (line.seatdInbox === true) {
    return [{ operation: "remove", commandUuid, content: undefined, reason }];
  }
  if (!isOfPeer(line) || (reason !== READ.alone && reason !== READ.joined)) {
    return [];
  }
  const content = stringField(recordField(line, "message"), "content");
  const origin = recordField(line, "origin");
  const held = { operation: "enqueue", commandUuid, content, reason: undefined, origin } as const;
  if (reason === READ.joined) {
    return [held, { operation: "remove", commandUuid, content: undefined, reason }];
  }
  return [held, { operation: "dequeue", commandUuid, content: undefined, reason: undefined }];
}

class ChatPresence {
  readonly options: PresenceOptions;
  readonly store: SessionRecordStore;
  readonly record: SessionRecordStore;
  readonly unread = new Map<string, Foreign>();
  /** AGY's own name for the chat, once AGY gave it. */
  conversation: string | undefined;
  isBusy = false;
  inbox: Promise<PeerInbox | undefined> = Promise.resolve(undefined);

  constructor(options: PresenceOptions) {
    this.options = options;
    this.store = createSessionRecordStore({
      path: claudeSessionRecordPathOf(sessionsDir(), process.pid),
      cwd: process.cwd(),
      version: options.version,
      hostSessionId: Bun.env.CLAUDE_CODE_HOST_SESSION_ID,
      canNamePeerSocket: this.canServe(),
      sessionName: Bun.env.CLAUDE_CODE_SESSION_NAME,
    });
    this.record = ownedRecord(this.store);
    options.cleanup.add((): void => this.store.removeSync?.());
    this.write();
  }

  /**
   * The caller's line, as it goes on to AGY. A message from another program is noted, and one that came with no name is
   * given one, as Claude Code does, so that what AGY does with it can be told of it.
   */
  heard(line: string): string {
    const frame = parseJsonRecordLine(line);
    if (frame?.type !== "user") {
      return line;
    }
    const given = stringField(frame, "uuid") ?? "";
    if (given !== "") {
      if (isForeignLine(frame)) {
        this.unread.set(given, { line: frame, settle: (): void => undefined });
      }
      return line;
    }
    const uuid = crypto.randomUUID();
    const named = { ...frame, uuid };
    this.unread.set(uuid, { line: named, settle: (): void => undefined });
    return JSON.stringify(named);
  }

  /** Opens the socket other sessions write to, and names it in the record. Each message goes to `give`. */
  listen(give: (line: string) => void): void {
    const folder = sessionsDir();
    if (!this.canServe() || folder === undefined) {
      return;
    }
    const { cleanup, log } = this.options;
    const opened = openAcpPeerSocket({
      runtimeDir: Bun.env.XDG_RUNTIME_DIR,
      sessionsDir: folder,
      defaultSessionsDir: homeSessionsDir(),
      pid: process.pid,
      onMessage: (message: PeerWireMessage): Promise<PeerOutcome> => this.take(message, give),
      log,
    });
    this.inbox = opened.then((inbox) => {
      if (inbox !== undefined) {
        cleanup.add((): void => inbox.closeSync());
        this.store.setPeerSocket?.(inbox.socketPath);
        this.write();
      }
      return inbox;
    });
  }

  tell(event: Observation): void {
    switch (event.kind) {
      case "ready":
      case "nativeIdentity":
        // AGY names a conversation it goes on with as the chat opens, and one it begins with its first input.
        this.conversation = event.conversation ?? this.conversation;
        this.write();
        return;
      case "inputReceipt":
        this.mark(true);
        this.wasRead(event);
        return;
      case "ownerRead":
        this.mark(true);
        return;
      case "terminal":
        if (event.isIdle === true) {
          this.mark(false);
        }
        if (event.status === "interrupted") {
          // AGY dropped it before it read it. Of one it read there is nothing left to tell.
          this.wasNotRead(event.id, UNREAD.handedBack);
        }
        return;
      case "handedBack":
      case "unavailable":
      case "lost":
        this.wasNotRead(event.id, UNREAD[event.kind]);
        return;
      default:
    }
  }

  /** The connection is over, and everything AGY had to say of its messages was said. */
  async close(): Promise<void> {
    for (const id of this.unread.keys()) {
      this.wasNotRead(id, UNREAD.lost);
    }
    const inbox = await this.inbox;
    await inbox?.close();
    await this.record.remove();
  }

  private canServe(): boolean {
    return canNamePeerSocket({ mode: this.options.peerSocket, env: Bun.env });
  }

  private take(message: PeerWireMessage, give: (line: string) => void): Promise<PeerOutcome> {
    const uuid = crypto.randomUUID();
    const line = peerUserLine(message, uuid, { isWorking: this.isBusy });
    const answer = Promise.withResolvers<PeerOutcome>();
    this.unread.set(uuid, { line, settle: answer.resolve });
    give(JSON.stringify(line));
    return answer.promise;
  }

  private mark(isBusy: boolean): void {
    if (this.isBusy !== isBusy) {
      this.isBusy = isBusy;
      this.write();
    }
  }

  private sessionId(): string {
    return this.conversation ?? this.options.sessionId;
  }

  private write(): void {
    this.record
      .write({ isBusy: this.isBusy, sessionId: this.sessionId() })
      .catch((error: unknown) =>
        this.options.log(`seatd-pipe: the session record was not written: ${messageOf(error)}`),
      );
  }

  /** A chat AGY has not begun has no history yet. */
  private keep(note: HistoryNote): void {
    if (this.conversation !== undefined) {
      this.options.keep(this.conversation, note);
    }
  }

  private release(id: string): Foreign | undefined {
    const message = this.unread.get(id);
    this.unread.delete(id);
    return message;
  }

  /** AGY read these messages as one input of its own. */
  private wasRead({ members, step, isJoined }: Extract<Observation, { kind: "inputReceipt" }>): void {
    const read = members.flatMap((id) => this.release(id) ?? []);
    const [first] = read;
    if (first === undefined) {
      return;
    }
    for (const { line, settle } of read) {
      this.options.show(userReplayFrame(this.sessionId(), line, { uuid: stringField(line, "uuid") ?? "" }));
      settle({ status: "delivered" });
    }
    let reason: string = READ.alone;
    if (isJoined === true) {
      reason = READ.joined;
    }
    this.keep({
      through: step,
      // An input that holds more than one message has no one author.
      ...(members.length === 1 && { author: recordedAuthorOf(first.line) }),
      operations: read.flatMap((message) => operationsOf(message, reason)),
    });
  }

  private wasNotRead(id: string, reason: (typeof UNREAD)[keyof typeof UNREAD]): void {
    const message = this.release(id);
    if (message === undefined) {
      return;
    }
    message.settle({ status: "dropped", detail: reason });
    const operations = operationsOf(message, reason);
    if (operations.length > 0) {
      this.keep({ operations });
    }
  }
}

export { ChatPresence };
