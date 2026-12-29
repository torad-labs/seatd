/** A launcher child and its independent UUID-cancel capability. Older launchers may omit either. */
interface PipeTarget {
  readonly childId?: string | undefined;
  readonly cancelScope?: string | undefined;
}

/** What a pipe message takes from the current child: its target, replacement generation, and whether one is awaited. */
interface PipeTargetSnapshot {
  readonly target: PipeTarget | undefined;
  readonly generation: number;
  readonly isPending: boolean;
}

/**
 * What a replacement generation's target is now: ready, still awaited, or gone before a child named it. `generation`
 * is the one that answers: a later one than asked for when every replacement since went on with the conversation.
 */
type PipeTargetLookup =
  | { readonly kind: "waiting" }
  | { readonly kind: "gone" }
  | { readonly kind: "target"; readonly target: PipeTarget | undefined; readonly generation: number };

function samePipeTarget(left: PipeTarget | undefined, right: PipeTarget | undefined): boolean {
  return left?.childId === right?.childId && left?.cancelScope === right?.cancelScope;
}

export type { PipeTarget, PipeTargetLookup, PipeTargetSnapshot };
export { samePipeTarget };
