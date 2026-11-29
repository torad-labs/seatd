import { dispatchWorkspaceAction } from "./workspace-action-owner.policy.ts";
import type {
  WorkspaceInputOptions,
  WorkspaceInputSnapshot,
  WorkspaceInputTarget,
} from "./workspace-input.types.ts";
import { WORKSPACE_ACTIONS } from "./workspace-input-actions.policy.ts";
import { mouseBytes } from "./workspace-mouse.policy.ts";
import { PASTE_END, PASTE_START, shouldRetainWorkspaceEscape } from "./workspace-paste.policy.ts";
import { isUtf8Lead, WorkspaceUtf8Input } from "./workspace-utf8.policy.ts";

const encoder = new TextEncoder();
const ESC = 27;
const CSI_BRACKET = 91;
const SS3 = 79;
const MAX_ESCAPE = 256;
const FINAL_MIN = 64;
const FINAL_MAX = 126;
const MOUSE = /^<(?<button>\d+);(?<col>\d+);(?<row>\d+)(?<end>[Mm])$/u;

/** Every partial escape, prefix and entire paste retains the target at its first byte. */
class WorkspaceInput {
  private readonly options: WorkspaceInputOptions;
  private escape: number[] = [];
  private emitted = 0;
  private escapeSnapshot: WorkspaceInputSnapshot | undefined;
  private pasteTarget: WorkspaceInputTarget | undefined;
  private prefixTarget: WorkspaceInputTarget | undefined;
  private outputTarget: WorkspaceInputTarget | undefined;
  private output: number[] = [];
  private readonly utf8 = new WorkspaceUtf8Input(
    (target: WorkspaceInputTarget | undefined, bytes: Uint8Array): void => this.emit(target, bytes),
  );
  private readonly state: { isPasting: boolean; hasPrefix: boolean; isClosed: boolean; isCaptured: boolean } =
    { isPasting: false, hasPrefix: false, isClosed: false, isCaptured: false };

  constructor(options: WorkspaceInputOptions) {
    this.options = options;
  }

  accept(bytes: Uint8Array): Uint8Array {
    for (let index = 0; index < bytes.length; index += 1) {
      this.acceptByte(bytes[index] ?? 0);
      if (this.state.isCaptured) {
        this.state.isCaptured = false;
        this.drain();
        return bytes.subarray(index + 1);
      }
    }
    this.drain();
    return new Uint8Array();
  }
  flush(): void {
    if (this.flushEscapePrefix()) {
      return;
    }
    if (this.escape.length > 0) {
      const text = String.fromCharCode(...this.escape);
      // A split mouse report must not become literal keystrokes on timeout.
      if (!shouldRetainWorkspaceEscape(text, this.state.isPasting)) {
        let target = this.escapeSnapshot?.focused;
        if (this.state.isPasting) {
          target = this.pasteTarget;
        }
        this.emit(target, Uint8Array.from(this.escape.slice(this.emitted)));
        this.emitted = this.escape.length;
      }
    }
    if (this.state.hasPrefix) {
      this.emit(this.prefixTarget, encoder.encode(this.options.prefix));
      this.state.hasPrefix = false;
    }
    this.drain();
  }
  private flushEscapePrefix(): boolean {
    if (
      this.state.isPasting ||
      this.emitted > 0 ||
      this.options.prefix.charCodeAt(0) !== ESC ||
      this.escape.length !== 2 ||
      this.escape[1] !== SS3
    ) {
      return false;
    }
    // ESC-O is both a configurable workspace chord and the start of an SS3 key.
    // An isolated chord wins only after the terminal-key ambiguity expires.
    this.prefixTarget = this.escapeSnapshot?.focused;
    this.resetEscape();
    this.acceptPrefix(SS3);
    this.drain();
    return true;
  }
  private acceptByte(byte: number): void {
    if (this.state.isClosed) {
      return;
    }
    if (this.utf8.acceptContinuation(byte)) {
      return;
    }
    if (this.escape.length > 0) {
      this.acceptEscape(byte);
    } else if (this.state.isPasting) {
      this.acceptPasteByte(byte);
    } else if (this.state.hasPrefix) {
      this.acceptPrefix(byte);
    } else if (byte === ESC) {
      this.startEscape();
    } else if (byte === this.options.prefix.charCodeAt(0)) {
      this.state.hasPrefix = true;
      this.prefixTarget = this.options.snapshot().focused;
    } else {
      this.utf8.write(byte, this.options.snapshot().focused);
    }
  }
  private startEscape(snapshot = this.options.snapshot()): void {
    this.escapeSnapshot = snapshot;
    this.escape = [ESC];
  }
  private acceptPasteByte(byte: number): void {
    if (byte === ESC) {
      this.startEscape();
    } else {
      this.emit(this.pasteTarget, Uint8Array.of(byte));
    }
  }
  private resetEscape(): void {
    this.escape = [];
    this.emitted = 0;
    this.escapeSnapshot = undefined;
  }
  private acceptEscape(byte: number): void {
    if (
      byte === ESC &&
      (this.state.isPasting ||
        this.emitted > 0 ||
        this.escape.length > 1 ||
        this.options.prefix.charCodeAt(0) !== ESC)
    ) {
      this.releaseEscape();
      this.startEscape();
      return;
    }
    // A prefix cannot continue an already-forwarded escape. Start an independent
    // chord, retaining genuinely partial paste/mouse/CSI sequences otherwise.
    if (!this.state.isPasting && this.emitted > 0 && byte === this.options.prefix.charCodeAt(0)) {
      this.resetEscape();
      this.acceptByte(byte);
      return;
    }
    // ESC can itself be the configured prefix. '[' still owns terminal reports
    // and paste markers; every other adjacent byte completes the prefix chord.
    if (
      !this.state.isPasting &&
      this.escape.length === 1 &&
      this.emitted === 0 &&
      this.options.prefix.charCodeAt(0) === ESC &&
      byte !== CSI_BRACKET &&
      byte !== SS3
    ) {
      this.prefixTarget = this.escapeSnapshot?.focused;
      this.resetEscape();
      this.acceptPrefix(byte);
      return;
    }
    this.escape.push(byte);
    const text = String.fromCharCode(...this.escape);
    if (text === "\u001bO") {
      return;
    }
    if (
      [PASTE_START, PASTE_END, "\u001b[<"].some(
        (value) => value.length > text.length && value.startsWith(text),
      )
    ) {
      return;
    }
    if (
      (text.startsWith("\u001b[") || text.startsWith("\u001bO")) &&
      this.escape.length < MAX_ESCAPE &&
      !(byte >= FINAL_MIN && byte <= FINAL_MAX)
    ) {
      return;
    }
    this.releaseEscape();
  }
  private releaseEscape(): void {
    const input = {
      text: String.fromCharCode(...this.escape),
      snapshot: this.escapeSnapshot,
      literal: Uint8Array.from(this.escape.slice(this.emitted)),
      emitted: this.emitted,
    };
    this.resetEscape();
    this.completeEscape(input);
  }
  private completeEscape(input: {
    readonly text: string;
    readonly snapshot: WorkspaceInputSnapshot | undefined;
    readonly literal: Uint8Array;
    readonly emitted: number;
  }): void {
    const { text, snapshot, literal } = input;
    if (text === PASTE_START && !this.state.isPasting) {
      this.pasteTarget = snapshot?.focused;
      this.state.isPasting = true;
      if (this.pasteTarget?.isBracketedPaste === true) {
        this.emit(this.pasteTarget, literal);
      }
    } else if (this.state.isPasting) {
      if (text !== PASTE_END || this.pasteTarget?.isBracketedPaste === true) {
        this.emit(this.pasteTarget, literal);
      }
      if (text === PASTE_END) {
        this.state.isPasting = false;
        this.pasteTarget = undefined;
      }
    } else if (MOUSE.test(text.slice(2))) {
      this.completeMouse(input);
    } else if (text.length === 2 && isUtf8Lead(text.charCodeAt(1))) {
      this.emit(snapshot?.focused, literal.subarray(0, -1));
      this.utf8.write(text.charCodeAt(1), snapshot?.focused);
    } else {
      this.emit(snapshot?.focused, literal);
    }
  }
  private completeMouse(input: {
    readonly text: string;
    readonly snapshot: WorkspaceInputSnapshot | undefined;
    readonly emitted: number;
  }): void {
    if (input.snapshot === undefined) {
      return;
    }
    const report = mouseBytes(input.text, input.snapshot);
    if (report === undefined) {
      return;
    }
    const current = this.options.snapshot().panes.find((pane) => pane.paneId === report.target.paneId);
    if (
      !(
        current?.isReady === true &&
        current.lifetime === report.target.lifetime &&
        current.epoch === report.target.epoch &&
        current.rect === report.target.rect &&
        current.viewport === report.target.viewport
      )
    ) {
      return;
    }
    if (input.emitted !== 0 && report.target.paneId !== input.snapshot.focused?.paneId) {
      return;
    }
    this.drain();
    this.options.focus(report.target.paneId);
    this.emit(report.target, report.bytes.subarray(input.emitted));
  }
  private acceptPrefix(byte: number): void {
    this.state.hasPrefix = false;
    const key = String.fromCharCode(byte);
    if (WORKSPACE_ACTIONS.has(key)) {
      this.drain();
      if (key === "d") {
        this.state.isClosed = true;
      }
      this.state.isCaptured =
        dispatchWorkspaceAction({ key, target: this.prefixTarget, options: this.options }) === "capture";
    } else {
      this.emit(this.prefixTarget, encoder.encode(this.options.prefix));
      if (byte === ESC && byte !== this.options.prefix.charCodeAt(0)) {
        this.startEscape({ ...this.options.snapshot(), focused: this.prefixTarget });
      } else if (byte !== this.options.prefix.charCodeAt(0)) {
        this.utf8.write(byte, this.prefixTarget);
      }
    }
  }
  private emit(target: WorkspaceInputTarget | undefined, bytes: Uint8Array): void {
    if (
      target?.lifetime !== this.outputTarget?.lifetime ||
      target?.epoch !== this.outputTarget?.epoch ||
      target?.paneId !== this.outputTarget?.paneId ||
      target?.seat !== this.outputTarget?.seat
    ) {
      this.drain();
    }
    this.outputTarget = target;
    for (const byte of bytes) {
      this.output.push(byte);
    }
  }
  private drain(): void {
    if (this.output.length > 0) {
      this.options.send(this.outputTarget, Uint8Array.from(this.output));
    }
    this.output = [];
  }
}

export type { WorkspaceInputTarget } from "./workspace-input.types.ts";
export { WorkspaceInput };
