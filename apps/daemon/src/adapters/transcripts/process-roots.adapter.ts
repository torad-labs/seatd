import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { SeatProcessObservation } from "#features/seats/seat-process-inspection.port.ts";
import type { ProcessOwner } from "./process-observation.types.ts";

const MAX_ROOT_IDENTITIES = 4096;
const MAX_RETIREMENT_PROBES = 64;
const RETIREMENT_MS = 5;

interface RootIdentity {
  readonly pid: number;
  readonly identity: string;
}
/** What every guarded answer is: an unknown one passes through, any other names the leader's identity. */
interface SampledAnswer {
  readonly kind: string;
  readonly sampledAt: number;
}
interface UnknownAnswer {
  readonly kind: "unknown";
  readonly sampledAt: number;
  readonly reason: string;
}
interface RootRequest<Owner extends ProcessOwner, Answer extends SampledAnswer> {
  readonly owner: Owner;
  readonly answer: Answer;
}
interface RootState<Owner extends ProcessOwner, Answer extends SampledAnswer> {
  /** Whose `absent` is proof a leader is gone: the host's facts answer it only when they can show it. */
  readonly facts: ProcessFacts;
  readonly roots: Map<string, RootIdentity>;
  retire(key: string): void;
  /** The leader's kernel identity as a known answer saw it, or undefined when the answer never read the leader. */
  identityOf(answer: Answer, owner: Owner): string | undefined;
}
interface RootIdentityGuard<Owner extends ProcessOwner, Answer extends SampledAnswer> {
  observe(key: string, owner: Owner): Answer | UnknownAnswer;
}

/**
 * Probe only at admission pressure; rotate retained guards so an unprovable prefix cannot starve later ones. A leader
 * is retired only when the host's facts prove it gone: an unreadable one, as every pid is under a /proc that was
 * replaced (linux/process-facts.adapter.ts), is kept.
 */
function retireAbsent<Owner extends ProcessOwner, Answer extends SampledAnswer>(
  state: RootState<Owner, Answer>,
): void {
  const deadline = performance.now() + RETIREMENT_MS;
  const retired: string[] = [];
  let probes = 0;
  for (const [key, root] of state.roots) {
    if (probes >= MAX_RETIREMENT_PROBES || performance.now() > deadline) {
      break;
    }
    probes += 1;
    state.roots.delete(key);
    state.roots.set(key, root);
    if (state.facts.fact(root.pid).kind === "absent") {
      retired.push(key);
    }
  }
  for (const key of retired) {
    state.roots.delete(key);
    state.retire(key);
  }
}

function retain<Owner extends ProcessOwner, Answer extends SampledAnswer>(
  state: RootState<Owner, Answer>,
  key: string,
  request: RootRequest<Owner, Answer>,
): Answer | UnknownAnswer {
  const { answer, owner } = request;
  if (answer.kind === "unknown") {
    return answer;
  }
  const identity = state.identityOf(answer, owner);
  const prior = state.roots.get(key);
  if (identity === undefined || (prior !== undefined && prior.identity !== identity)) {
    return { kind: "unknown", sampledAt: answer.sampledAt, reason: "the leader process identity changed" };
  }
  if (prior === undefined && state.roots.size >= MAX_ROOT_IDENTITIES) {
    retireAbsent(state);
    if (state.roots.size >= MAX_ROOT_IDENTITIES) {
      return {
        kind: "unknown",
        sampledAt: answer.sampledAt,
        reason: "leader identity observation budget exceeded",
      };
    }
  }
  if (prior === undefined) {
    state.roots.set(key, { pid: owner.pid, identity });
  }
  return answer;
}

/** The leader's identity in an ownership snapshot, the one every scan reads its leader into. */
export function observedLeaderIdentity(
  answer: SeatProcessObservation,
  owner: ProcessOwner,
): string | undefined {
  if (answer.kind === "unknown") {
    return undefined;
  }
  return answer.processes.find((entry) => entry.pid === owner.pid)?.identity;
}

/** Live, reused and unreadable PID entries retain their original identity independently of snapshot eviction. */
export function createRootIdentityGuard<Owner extends ProcessOwner, Answer extends SampledAnswer>(options: {
  readonly facts: ProcessFacts;
  sample(owner: Owner): Answer;
  retire(key: string): void;
  identityOf(answer: Answer, owner: Owner): string | undefined;
}): RootIdentityGuard<Owner, Answer> {
  const state: RootState<Owner, Answer> = { ...options, roots: new Map() };
  return {
    observe: (key: string, owner: Owner): Answer | UnknownAnswer =>
      retain(state, key, { owner, answer: options.sample(owner) }),
  };
}
