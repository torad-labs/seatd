import type { WorkspaceInputOptions, WorkspaceInputTarget } from "./workspace-input.types.ts";

const LEAD_MIN = 194;
const LEAD_THREE = 224;
const LEAD_FOUR = 240;
const LEAD_MAX = 244;
const FOUR_TRAILING = 3;
const CONTINUATION_MIN = 128;
const CONTINUATION_MAX = 191;
function isUtf8Lead(byte: number): boolean {
  return byte >= LEAD_MIN && byte <= LEAD_MAX;
}
/** Literal, prefix-fallback and Meta characters share one retained byte owner. */
class WorkspaceUtf8Input {
  private readonly emit: WorkspaceInputOptions["send"];
  private readonly state: { remaining: number; target: WorkspaceInputTarget | undefined } = {
    remaining: 0,
    target: undefined,
  };
  constructor(emit: WorkspaceInputOptions["send"]) {
    this.emit = emit;
  }
  get hasPendingInput(): boolean {
    return this.state.remaining > 0;
  }
  acceptContinuation(byte: number): boolean {
    if (this.state.remaining === 0) {
      return false;
    }
    this.state.remaining -= 1;
    if (byte >= CONTINUATION_MIN && byte <= CONTINUATION_MAX) {
      this.emit(this.state.target, Uint8Array.of(byte));
      return true;
    }
    this.state.remaining = 0;
    return false;
  }
  write(byte: number, target: WorkspaceInputTarget | undefined): void {
    if (isUtf8Lead(byte)) {
      this.state.remaining = 1;
      if (byte >= LEAD_THREE) {
        this.state.remaining = 2;
      }
      if (byte >= LEAD_FOUR) {
        this.state.remaining = FOUR_TRAILING;
      }
      this.state.target = target;
    }
    this.emit(target, Uint8Array.of(byte));
  }
}

export { isUtf8Lead, WorkspaceUtf8Input };
