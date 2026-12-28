import type { JsonRecord } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { queueOperationLineOf } from "./acp-transcript.policy.ts";
import type { DrawerState, QueueOperationRecord } from "./acp-turn-drawer.types.ts";
import { queueRawTranscriptLine, queueTranscript } from "./acp-turn-transcript.service.ts";
import type { RecordedAuthor } from "./acp-user-author.policy.ts";

/*
 * What the turn drawer writes to the Claude transcript of the messages it is given: a user's line, and the queue
 * operations around it, as Claude Code records a queued message being taken, dropped or run. Each comes in two
 * forms. `record*` lets the line follow the turn, which is what a typed message needs, since Desktop has it either
 * way. `persist*` settles once the line is on disk and rejects when it could not be written, which is what lets a
 * peer's message be written down before `agy` is given it, so a sender told `delivered` has it after a crash.
 */

/** Who the row says wrote the message, and what seatd itself notes on it (`acp-user-author.policy.ts`). */
interface UserRecordOptions extends RecordedAuthor {
  readonly seatd?: JsonRecord | undefined;
}

interface DrawerRecordMethods {
  recordUser(uuid: string, message: JsonRecord, options?: UserRecordOptions): void;
  /** `recordUser`, settled once the line is written; a peer's line rejects when it could not be written. */
  persistUser(uuid: string, message: JsonRecord, options?: UserRecordOptions): Promise<void>;
  recordQueueOperation(record: QueueOperationRecord): void;
  /** `recordQueueOperation`, settled once the line is written; it rejects when it could not be written. */
  persistQueueOperation(record: QueueOperationRecord): Promise<void>;
}

function queueOperationLine(state: DrawerState, record: QueueOperationRecord): string {
  return queueOperationLineOf({
    ...record,
    sessionId: state.deps.owner.sessionId,
    timestamp: new Date(state.deps.now()).toISOString(),
  });
}

function recordMethodsOf(state: DrawerState): DrawerRecordMethods {
  const user = (uuid: string, message: JsonRecord, options?: UserRecordOptions): Promise<void> =>
    queueTranscript(state, { kind: "user", uuid, message, ...options });
  return {
    recordUser: (uuid: string, message: JsonRecord, options?: UserRecordOptions): void => {
      void user(uuid, message, options).catch((error: unknown): void => {
        state.deps.log?.(`seatd-pipe: user transcript write failed: ${describeError(error)}`);
      });
    },
    persistUser: user,
    recordQueueOperation: (record: QueueOperationRecord): void => {
      void queueRawTranscriptLine(state, queueOperationLine(state, record)).catch((error: unknown): void => {
        state.deps.log?.(`seatd-pipe: queue operation transcript write failed: ${describeError(error)}`);
      });
    },
    persistQueueOperation: (record: QueueOperationRecord): Promise<void> =>
      queueRawTranscriptLine(state, queueOperationLine(state, record), { isRequired: true }),
  };
}

export type { DrawerRecordMethods };
export { recordMethodsOf };
