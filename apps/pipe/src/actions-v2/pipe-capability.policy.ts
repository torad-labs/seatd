import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { ActionReason, PipeAction, TargetEntity } from "@seatd/protocol/pipe-actions.types";

interface PipeIdentity {
  readonly source: string;
  readonly generation: number;
  readonly child: number;
}
interface Grant {
  readonly sender: string;
  readonly source: string;
  readonly generation: number;
  readonly allowedActions: readonly string[];
  readonly exact?: { readonly id: string; readonly fingerprint: string };
  readonly targetEntity?: TargetEntity;
  readonly argsDigest?: string;
  readonly callFingerprint?: string;
}
interface Authority extends PipeIdentity {
  readonly owner: string;
  readonly grants: ReadonlyMap<string, Grant>;
}

function claim(pipe: PipeIdentity, owner: { sender: string; token: string }): Authority {
  return {
    ...pipe,
    owner: owner.sender,
    grants: new Map([
      [
        owner.token,
        { source: pipe.source, generation: pipe.generation, sender: owner.sender, allowedActions: [] },
      ],
    ]),
  };
}
function delegate(state: Authority, request: { issuer: string; token: string; grant: Grant }): Authority {
  const { issuer, token, grant } = request;
  if (
    state.grants.get(issuer)?.sender !== state.owner ||
    state.grants.has(token) ||
    grant.sender === state.owner ||
    grant.source !== state.source ||
    grant.generation !== state.generation
  ) {
    return state;
  }
  if (
    grant.allowedActions.includes("answer_prompt") &&
    (grant.targetEntity?.kind !== "prompt" || grant.callFingerprint === undefined)
  ) {
    return state;
  }
  return { ...state, grants: new Map(state.grants).set(token, structuredClone(grant)) };
}
interface CurrentEntity extends TargetEntity {
  readonly state: string;
  readonly promptType?: "permission" | "question";
  readonly callFingerprint?: string;
}
function targetRefusal(action: PipeAction, live: CurrentEntity | undefined): "stale_target" | undefined {
  const target = action.targetEntity;
  if (
    target !== undefined &&
    (live?.kind !== target.kind ||
      live.id !== target.id ||
      (target.expectedState !== undefined && target.expectedState !== live.state))
  ) {
    return "stale_target";
  }
  if (action.kind !== "answer_prompt" && action.kind !== "answer_question") {
    return undefined;
  }
  if (target?.kind !== "prompt" || live?.state !== "open" || action.expectedGeneration === undefined) {
    return "stale_target";
  }
  if (action.kind === "answer_question") {
    if (live.promptType === "question") {
      return undefined;
    }
    return "stale_target";
  }
  if (
    live.promptType !== "permission" ||
    live.callFingerprint === undefined ||
    live.callFingerprint === "" ||
    !isJsonObjectValue(action.payload) ||
    live.callFingerprint !== action.payload.callFingerprint
  ) {
    return "stale_target";
  }
  return undefined;
}
function permits(
  state: Authority,
  action: PipeAction,
  options: { grant: Grant; digest: string; live: CurrentEntity | undefined },
): ActionReason | undefined {
  const { grant } = options;
  if (action.source !== state.source || grant.source !== state.source || action.sender !== grant.sender) {
    return "forbidden";
  }
  if (
    grant.generation !== state.generation ||
    (action.expectedGeneration !== undefined && action.expectedGeneration !== state.generation)
  ) {
    return "stale_generation";
  }
  if (action.expectedChild !== undefined && action.expectedChild !== state.child) {
    return "stale_child";
  }
  if (grant.sender !== state.owner && !grant.allowedActions.includes(action.kind)) {
    return "forbidden";
  }
  return checkBinding(action, options);
}
function checkBinding(
  action: PipeAction,
  options: { grant: Grant; digest: string; live: CurrentEntity | undefined },
): ActionReason | undefined {
  const { grant, digest, live } = options;
  const bound = grant.targetEntity;
  if (
    bound !== undefined &&
    (bound.kind !== action.targetEntity?.kind ||
      bound.id !== action.targetEntity.id ||
      (bound.expectedState !== undefined && bound.expectedState !== live?.state))
  ) {
    return "forbidden";
  }
  if (grant.argsDigest !== undefined && grant.argsDigest !== digest) {
    return "forbidden";
  }
  if (grant.callFingerprint !== undefined && grant.callFingerprint !== live?.callFingerprint) {
    return "forbidden";
  }
  return targetRefusal(action, live);
}

export type { Authority, CurrentEntity, Grant, PipeIdentity };
export { claim, delegate, permits, targetRefusal };
