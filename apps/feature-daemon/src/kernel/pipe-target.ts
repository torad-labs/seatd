/** A launcher child and its independent UUID-cancel capability. Older launchers may omit either. */
interface PipeTarget {
  readonly childId?: string | undefined;
  readonly cancelScope?: string | undefined;
}

function samePipeTarget(left: PipeTarget | undefined, right: PipeTarget | undefined): boolean {
  return left?.childId === right?.childId && left?.cancelScope === right?.cancelScope;
}

export type { PipeTarget };
export { samePipeTarget };
