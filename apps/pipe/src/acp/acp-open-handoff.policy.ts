import { handoffPromptOf, recordsOfJsonl } from "./acp-handoff.policy.ts";
import { type OwedPeerMessage, owedPeerMessagesOf, unreadPeerMessagesOf } from "./acp-peer-owed.policy.ts";
import { PEER_MAX_LINE_BYTES } from "./acp-peer-wire.policy.ts";

/*
 * What an opened `agy` conversation's first prompt carries of the Claude conversation it continues, and what the log
 * says of a resume `agy` did not take. The handoff text itself is `acp-handoff.policy.ts`.
 *
 * A fresh conversation receives a transcript summary. A resumed conversation receives unconfirmed peer messages
 * separately from any cursor-based delta, which can also contain output written after the last saved cursor. A peer
 * message the session still has to give comes as a prompt of its own, and is left out here.
 */

const OWED_PEER_HEADER =
  "Unanswered messages sent to you before your conversation was interrupted. Treat each as the user's own message, and do not repeat this notice.";

/** Room for a full accepted peer frame plus its added envelope and JSON escaping; not a new transport limit. */
const MAX_OWED_PEER_BYTES: number = PEER_MAX_LINE_BYTES * 2;

interface Handoff {
  readonly text: string;
  readonly peerUuids: readonly string[];
}

/** Fill a bounded batch in delivery order. A UUID goes with the packet only if its entire payload fits. */
function owedPeerPromptOf(owed: readonly OwedPeerMessage[]): Handoff | undefined {
  const encoder = new TextEncoder();
  let used = encoder.encode(JSON.stringify(OWED_PEER_HEADER)).byteLength;
  const parts = [OWED_PEER_HEADER];
  const peerUuids: string[] = [];
  for (const message of owed) {
    const entry = `\n\nUser: ${message.content}`;
    const bytes = encoder.encode(JSON.stringify(entry)).byteLength;
    if (used + bytes > MAX_OWED_PEER_BYTES) {
      break;
    }
    used += bytes;
    parts.push(entry);
    peerUuids.push(message.uuid);
  }
  if (peerUuids.length === 0) {
    return undefined;
  }
  return { text: parts.join(""), peerUuids };
}

/**
 * The first prompt carries the cold handoff or the warm delta plus owed messages. Keep the IDs with the text so
 * completion can settle only the messages actually included.
 */
function pendingHandoffOf(
  existingTranscript: string | undefined,
  options: {
    readonly resumeId: string | undefined;
    readonly isResumed: boolean;
    readonly lastSyncedUuid: string | null | undefined;
    readonly agySessionId: string;
    /** The messages the session still has to give. */
    readonly toGive?: ReadonlySet<string> | undefined;
  },
): Handoff | undefined {
  if (!options.isResumed && options.resumeId === undefined) {
    return undefined;
  }
  const records = recordsOfJsonl(existingTranscript);
  let messages: readonly OwedPeerMessage[];
  let delta: string | undefined;
  if (options.isResumed) {
    messages = unreadPeerMessagesOf(records, options.agySessionId);
    if (options.lastSyncedUuid !== undefined) {
      delta = handoffPromptOf(existingTranscript, {
        afterUuid: options.lastSyncedUuid,
        isResumed: true,
        resumedAgySessionId: options.agySessionId,
      });
    }
  } else {
    messages = owedPeerMessagesOf(records);
    delta = handoffPromptOf(existingTranscript);
  }
  const owed = owedPeerPromptOf(messages.filter(({ uuid }) => options.toGive?.has(uuid) !== true));
  const parts = [delta, owed?.text].filter((part): part is string => part !== undefined);
  if (parts.length === 0) {
    return undefined;
  }
  return { text: parts.join("\n\n"), peerUuids: owed?.peerUuids ?? [] };
}

/**
 * What the log says of a resume `agy` did not take, whose conversation goes on in a new `agy` session handed the
 * transcript as text. When no session map pointed the id at `agy`'s own (an id the bridge named, whose map was lost or
 * never saved), that is why, so a normal-looking start never passes for a resume.
 */
function unresumedNoteOf(resume: {
  readonly id: string | undefined;
  readonly isMapped: boolean;
  readonly isResumed: boolean;
  /** The Claude transcript the new `agy` session would be handed; none when there is none to hand over. */
  readonly transcript: string | undefined;
  /** Why the conversation the map names was not asked for (`acp-pinned-servers.policy.ts`); none when it was. */
  readonly why?: string | undefined;
}): string | undefined {
  if (resume.id === undefined || resume.isResumed) {
    return undefined;
  }
  let why = resume.why ?? "agy has no such conversation";
  if (!resume.isMapped && resume.why === undefined) {
    why = "no session map names agy's conversation for it";
  }
  let goesOn = "it starts afresh, with no transcript to hand over";
  if (handoffPromptOf(resume.transcript, { shouldIncludeOwedPeerTurns: true }) !== undefined) {
    goesOn = "its transcript is handed over as text";
  }
  return `seatd-pipe: ${resume.id} was not resumed in agy (${why}); ${goesOn}`;
}

export type { Handoff };
export { pendingHandoffOf, unresumedNoteOf };
