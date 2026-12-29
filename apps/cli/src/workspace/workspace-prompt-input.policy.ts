import { WorkspacePromptSequence } from "./workspace-prompt-sequence.policy.ts";

const ESCAPE = 27;
const RETURN = 13;
const LINE_FEED = 10;
const DELETE = 127;
const BACKSPACE = 8;
const FIRST_PRINTABLE = 32;
const MAX_PROMPT = 65_536;
const LAST_CHARACTER = /.$/su;
const DECODER_OPTIONS: ConstructorParameters<typeof TextDecoder>[1] = {};
DECODER_OPTIONS.ignoreBOM = true;
const NOTHING = new Uint8Array();
/** What a read did to the prompt, and the bytes of it typed after the prompt ended. */
interface PromptInputResult {
  readonly kind: "continue" | "submit" | "cancel";
  readonly rest: Uint8Array;
}

/** A prompt owns its decoder and every byte of a paste, including controls and split markers. */
class WorkspacePromptInput {
  text = "";
  private readonly decoder = new TextDecoder("utf-8", DECODER_OPTIONS);
  private sequence: WorkspacePromptSequence | undefined;

  get hasPendingInput(): boolean {
    return this.sequence?.hasPendingInput === true;
  }
  accept(bytes: Uint8Array): PromptInputResult {
    let index = 0;
    while (index < bytes.length) {
      const { sequence } = this;
      if (sequence === undefined) {
        const kind = this.acceptByte(bytes[index] ?? 0);
        index += 1;
        if (kind !== "continue") {
          return { kind, rest: bytes.subarray(index) };
        }
      } else {
        const rest = sequence.accept(bytes.subarray(index));
        if (sequence.hasPendingInput) {
          return { kind: "continue", rest: NOTHING };
        }
        this.sequence = undefined;
        if (sequence.kind !== "paste") {
          return { kind: "cancel", rest };
        }
        index = bytes.length - rest.length;
      }
    }
    return { kind: "continue", rest: NOTHING };
  }
  /** Only a bare Escape expires; partial paste markers keep their owner across reads. */
  flush(): boolean {
    return this.sequence?.isBareEscape === true;
  }
  cancelEscape(): WorkspacePromptSequence | undefined {
    const { sequence } = this;
    sequence?.cancel();
    this.sequence = undefined;
    return sequence;
  }
  private acceptByte(byte: number): "continue" | "submit" {
    if (byte === ESCAPE) {
      this.sequence = new WorkspacePromptSequence((literal: number): void => this.append(literal));
    } else if (byte === RETURN || byte === LINE_FEED) {
      return "submit";
    } else if (byte === DELETE || byte === BACKSPACE) {
      this.text = this.text.replace(LAST_CHARACTER, "");
    } else if (byte >= FIRST_PRINTABLE) {
      this.append(byte);
    }
    return "continue";
  }
  private append(byte: number): void {
    const text = this.decoder.decode(Uint8Array.of(byte), { stream: true });
    if (this.text.length + text.length <= MAX_PROMPT) {
      this.text += text;
    }
  }
}

export { WorkspacePromptInput };
