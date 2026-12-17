import type { AgyState } from "../adapters/agy-state/agy-state.adapter.ts";
import { isTranscriptForPrompt, promptNeedleOf } from "./acp-subagent-prompt-match.policy.ts";

/*
 * Finds the transcript a spawn's progress is drawn from when `agy` has not named its conversation: the one unclaimed
 * transcript under the brain whose head quotes the spawn's prompt.
 *
 * A prompt match is followed only when it is the only one it could be: one transcript quoting the prompt, and no
 * other spawn of this parent with the same words that has no conversation yet, or that ended with none known. Two
 * alike are left unfollowed, however old either is, until `agy` names one: the newest is not thereby this spawn's.
 * Discovery only chooses what to draw; it never gives a task a conversation to end or cancel
 * (`acp-subagent-bindings.service.ts`).
 */

const DISCOVERY_LOOKBACK_MS = 5000;
const HEAD_BYTES = 16_384;
const decoder = new TextDecoder();

/** What a search for one spawn's transcript reads of that spawn and of the others its port watches. */
interface DiscoveryState {
  readonly agy: AgyState;
  readonly prompt: string;
  readonly parentSessionId: string;
  readonly startedAt: number;
  /** The conversations earlier watchers of this process followed to their end. */
  readonly retired: Set<string>;
  /** Every watcher of this port still running, this one among them. */
  readonly siblings: Set<DiscoveryState>;
  /** The prompts of spawns that ended with no conversation known: their transcripts are no later spawn's. */
  readonly orphanedPrompts: Set<string>;
  readonly isConversationClaimed: ((conversationId: string) => boolean) | undefined;
  conversationId: string | undefined;
}

async function matchTranscript(state: DiscoveryState, id: string): Promise<string | undefined> {
  if (id === state.parentSessionId || state.retired.has(id) || state.isConversationClaimed?.(id) === true) {
    return undefined;
  }
  const stat = await state.agy.statTranscript(id);
  if (stat === undefined || stat.mtimeMs < state.startedAt - DISCOVERY_LOOKBACK_MS) {
    return undefined;
  }
  const slice = await state.agy.readTranscript(id, { head: HEAD_BYTES });
  if (
    slice !== undefined &&
    isTranscriptForPrompt(decoder.decode(slice.bytes), state.prompt, state.parentSessionId)
  ) {
    return id;
  }
  return undefined;
}

/** What tells this spawn's prompt from another's: its parent and the words a transcript's head is matched by. */
function promptKeyOf(state: DiscoveryState): string {
  return `${state.parentSessionId}\n${promptNeedleOf(state.prompt)}`;
}

/** True when a transcript quoting this prompt could be another spawn's: one alike has no conversation known. */
function hasAlikeUnnamedSpawn(state: DiscoveryState): boolean {
  const key = promptKeyOf(state);
  if (state.orphanedPrompts.has(key)) {
    return true;
  }
  for (const other of state.siblings) {
    if (other !== state && other.conversationId === undefined && promptKeyOf(other) === key) {
      return true;
    }
  }
  return false;
}

/** The one transcript that can only be this spawn's, or none when no transcript or more than one spawn fits. */
async function discoverTranscript(state: DiscoveryState): Promise<string | undefined> {
  if (hasAlikeUnnamedSpawn(state)) {
    return undefined;
  }
  const ids = await state.agy.listTranscriptIds();
  const matches = await Promise.all(ids.map((id) => matchTranscript(state, id)));
  const found = matches.filter((entry) => entry !== undefined);
  const [only] = found;
  // The wait for the listing may have let an alike spawn begin.
  if (found.length !== 1 || hasAlikeUnnamedSpawn(state)) {
    return undefined;
  }
  return only;
}

export { type DiscoveryState, discoverTranscript, promptKeyOf };
