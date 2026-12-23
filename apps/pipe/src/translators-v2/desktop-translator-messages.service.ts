import type { AdapterCatalog, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { isObject } from "@seatd/protocol/pipe-interfaces-catalog";
import { isName } from "@seatd/protocol/pipe-interfaces-core";
import { INPUT_FLAGS, inputBlocksOf } from "../acp/acp-record-actions.policy.ts";
import { desktopTextOf } from "./desktop-translator.policy.ts";
import { wireObject } from "./translator-wire.policy.ts";

/*
 * The messages Desktop is owed an answer to. A message is here from the moment Desktop sends it until it is answered,
 * and one that is not here is not answered again, whatever the program still says of it. It is answered by the result
 * of the turn it opened, or by saying that no turn ran it; one a turn took in along the way ends with that turn.
 *
 *   sent ──enter──▶ in a turn ──endTurn──▶ gone
 *    ▲ │                │
 *    │ └──settle──▶ gone│
 *    └────giveBack──────┘
 */

interface DesktopMessage {
  readonly uuid: string;
  readonly line: string;
  /** The uuid is one Desktop knows, so it may be told where the message stands. */
  readonly isDesktops: boolean;
}

interface OwedMessage extends DesktopMessage {
  /** The turn that has it. */
  turn: string | undefined;
  /** The program gave it back, to be run later by itself or by what replaces it. */
  isGivenBack: boolean;
  /** A Stop reached it before any turn had it. */
  isStopped: boolean;
  isQueued: boolean;
  isEchoed: boolean;
  isStarted: boolean;
}

class DesktopMessages {
  readonly #owed = new Map<string, OwedMessage>();

  /** The action id for a new message. An anonymous one has no lifecycle to tell Desktop about. */
  admit(line: string, record: Fields, fallback: string): string | undefined {
    let uuid = fallback;
    let isDesktops = false;
    if (isName(record.uuid)) {
      ({ uuid } = record);
      isDesktops = record.seatdInbox !== true;
    }
    if (this.send({ uuid, line, isDesktops })) {
      return uuid;
    }
    return undefined;
  }

  /** Whether it is a new one: a message sent again while the first is on its way is the same message. */
  send(message: DesktopMessage): boolean {
    if (this.#owed.has(message.uuid)) {
      return false;
    }
    this.#owed.set(message.uuid, {
      ...message,
      turn: undefined,
      isGivenBack: false,
      isStopped: false,
      isQueued: false,
      isEchoed: false,
      isStarted: false,
    });
    return true;
  }

  get(uuid: string | null): OwedMessage | undefined {
    if (uuid === null) {
      return undefined;
    }
    return this.#owed.get(uuid);
  }

  enter(uuid: string | null, turn: string): void {
    const message = this.get(uuid);
    if (message !== undefined) {
      message.turn = turn;
      message.isGivenBack = false;
    }
  }

  giveBack(uuid: string | null): void {
    const message = this.get(uuid);
    if (message !== undefined) {
      message.turn = undefined;
      message.isGivenBack = true;
    }
  }

  /** The program has it again, so it is no longer waiting for somebody to run it. */
  dispatch(uuid: string): void {
    const message = this.get(uuid);
    if (message !== undefined) {
      message.isGivenBack = false;
    }
  }

  /** Answers a message no turn has. False when it is not owed that: it was answered, or its turn answers it. */
  settle(uuid: string): boolean {
    const message = this.get(uuid);
    return message !== undefined && message.turn === undefined && this.#owed.delete(uuid);
  }

  /** Whether a message a turn gave back is still to be run again, or answered as one that will not be. */
  get isOwedAgain(): boolean {
    return [...this.#owed.values()].some(({ isGivenBack }) => isGivenBack);
  }

  /** The turn is over, and with it every message it had. Whether its result is the answer to `opener`. */
  endTurn(turn: string, opener: string | null): boolean {
    const isOwed = this.get(opener)?.turn === turn;
    for (const message of this.#owed.values()) {
      if (message.turn === turn) {
        this.#owed.delete(message.uuid);
      }
    }
    return isOwed;
  }

  /** The program is gone. The messages nobody will run now, which leaves out those a successor is to run. */
  abandon(hasSuccessor: boolean): readonly string[] {
    return [...this.#owed.values()]
      .filter(({ isGivenBack }) => !(isGivenBack && hasSuccessor))
      .map(({ uuid }) => uuid)
      .filter((uuid) => this.settle(uuid));
  }

  /** A Stop with no turn open is meant for the messages on their way. */
  stopWaiting(): void {
    for (const message of this.#owed.values()) {
      if (message.turn === undefined) {
        message.isStopped = true;
      }
    }
  }

  /** Whether `turn` has a message such a Stop was meant for. Says so once. */
  takeStop(turn: string): boolean {
    const stopped = [...this.#owed.values()].filter((message) => message.turn === turn && message.isStopped);
    for (const message of stopped) {
      message.isStopped = false;
    }
    return stopped.length > 0;
  }
}

/** Only a program that takes blocks is given attachments. The original line stays here for the echo. */
function inputOf(record: Fields, catalog: AdapterCatalog | undefined): Fields {
  let content: unknown;
  if (isObject(record.message)) {
    ({ content } = record.message);
  }
  let payload: Fields = { text: desktopTextOf(content) };
  if (catalog?.actions.input?.properties?.blocks?.type === "array") {
    payload = {
      ...payload,
      ...wireObject(INPUT_FLAGS.map((key) => [key, record[key]] as const)),
      ...(Array.isArray(content) && { blocks: inputBlocksOf(content) }),
    };
  }
  return payload;
}

export type { DesktopMessage, OwedMessage };
export { DesktopMessages, inputOf };
