import { PASTE_END, PASTE_START } from "./workspace-paste.policy.ts";
import { isUtf8Lead, WorkspaceUtf8Input } from "./workspace-utf8.policy.ts";

const ESCAPE = 27;
const DELETE = 127;
const FIRST_PRINTABLE = 32;
const CSI = 91;
const SS3 = 79;
const FINAL_MIN = 64;
const FINAL_MAX = 126;
const MAX_ESCAPE = 256;
const ESC = "\u001b";
type PromptSequenceKind = "escape" | "paste" | "unclaimed";

/** One prompt-owned terminal unit; cancellation never reclassifies its suffix as fresh input. */
class WorkspacePromptSequence {
  private escape = ESC;
  private append: ((byte: number) => void) | undefined;
  private readonly utf8 = new WorkspaceUtf8Input(() => undefined);
  private readonly state: {
    isPasting: boolean;
    isCanceled: boolean;
    isUtf8: boolean;
    kind: PromptSequenceKind | undefined;
  } = { isPasting: false, isCanceled: false, isUtf8: false, kind: undefined };

  constructor(append: (byte: number) => void) {
    this.append = append;
  }
  get hasPendingInput(): boolean {
    return this.state.kind === undefined;
  }
  get isBareEscape(): boolean {
    return this.escape === ESC && !this.state.isPasting && !this.state.isUtf8;
  }
  get kind(): PromptSequenceKind | undefined {
    return this.state.kind;
  }
  cancel(): void {
    this.state.isCanceled = true;
    this.append = undefined;
  }
  /** Return only the independent suffix, including a fresh byte after a genuine bare Escape. */
  accept(bytes: Uint8Array): Uint8Array {
    if (!this.hasPendingInput) {
      return bytes;
    }
    for (let index = 0; index < bytes.length; index += 1) {
      const kind = this.acceptByte(bytes[index] ?? 0);
      if (kind !== undefined) {
        this.state.kind = kind;
        if (kind === "unclaimed") {
          return bytes.subarray(index);
        }
        return bytes.subarray(index + 1);
      }
    }
    return new Uint8Array();
  }
  private acceptByte(byte: number): PromptSequenceKind | undefined {
    if (this.state.isUtf8) {
      if (!this.utf8.acceptContinuation(byte)) {
        return "unclaimed";
      }
      if (!this.utf8.hasPendingInput) {
        return "escape";
      }
      return undefined;
    }
    if (this.state.isPasting) {
      return this.acceptPasteByte(byte);
    }
    if (this.escape === ESC) {
      return this.acceptFirst(byte);
    }
    if (byte === ESCAPE || byte < FIRST_PRINTABLE || byte === DELETE) {
      return "unclaimed";
    }
    this.escape += String.fromCharCode(byte);
    if (this.escape === PASTE_START) {
      this.state.isPasting = true;
      this.escape = "";
    } else if ((byte >= FINAL_MIN && byte <= FINAL_MAX) || this.escape.length >= MAX_ESCAPE) {
      return "escape";
    }
    return undefined;
  }
  private acceptFirst(byte: number): "escape" | "unclaimed" | undefined {
    if (byte === CSI || byte === SS3) {
      this.escape += String.fromCharCode(byte);
    } else if (isUtf8Lead(byte)) {
      this.state.isUtf8 = true;
      this.utf8.write(byte, undefined);
    } else if (this.state.isCanceled) {
      return "unclaimed";
    } else {
      return "escape";
    }
    return undefined;
  }
  private acceptPasteByte(byte: number): "paste" | undefined {
    if (this.escape === "" && byte !== ESCAPE) {
      this.append?.(byte);
      return undefined;
    }
    this.escape += String.fromCharCode(byte);
    if (PASTE_END.startsWith(this.escape)) {
      if (this.escape === PASTE_END) {
        return "paste";
      }
      return undefined;
    }
    let literal = this.escape;
    this.escape = "";
    if (byte === ESCAPE) {
      this.escape = ESC;
      literal = literal.slice(0, -1);
    }
    for (const character of literal) {
      this.append?.(character.charCodeAt(0));
    }
    return undefined;
  }
}

export { WorkspacePromptSequence };
