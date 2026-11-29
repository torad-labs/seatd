import {
  BEL,
  C1_CONTROL_FAMILIES,
  C1_CSI,
  C1_ST,
  ESC,
  ESC_CONTROL_FAMILIES,
  isCancel,
  isCsiFinal,
  isEscapeFinal,
  isEscapeIntermediate,
} from "./terminal-units.policy.ts";

type BoundaryState = "text" | "escape" | "intermediate" | "csi" | "string" | "string-escape";

/** The private modes whose set saves the cursor as DECSC does: 1048, and 1049 with the alternate screen. */
const CURSOR_SAVING_MODES = new Set(["1048", "1049"]);

/**
 * Tracks only lexical state, never screen text, so local mode setters cannot land inside a seat's control string.
 * It also notes whether the seat's bytes ever saved the cursor (ESC 7, CSI s, CSI ? 1048 h or 1049 h), which put
 * something of the program's in the terminal's one saved-cursor slot that a later restore of its own will read.
 */
export class TerminalBoundary {
  private state: BoundaryState = "text";
  private family = "";
  private parameters = "";
  private isCursorSaved = false;

  get isComplete(): boolean {
    return this.state === "text";
  }

  /** Whether the seat's bytes saved the cursor; a reset of the lexical state, as a local notice makes, keeps it. */
  get hasSavedCursor(): boolean {
    return this.isCursorSaved;
  }

  reset(): void {
    this.state = "text";
    this.family = "";
  }

  accept(text: string): void {
    for (const unit of text) {
      this.advance(unit);
    }
  }

  private advance(unit: string): void {
    if (isCancel(unit) || unit === C1_ST) {
      this.state = "text";
    } else if (this.state === "string" || this.state === "string-escape") {
      this.readString(unit);
    } else if (unit === ESC) {
      this.state = "escape";
    } else if (unit === C1_CSI) {
      this.openCsi();
    } else if (C1_CONTROL_FAMILIES.has(unit)) {
      this.family = C1_CONTROL_FAMILIES.get(unit) ?? "";
      this.state = "string";
    } else {
      this.readSequence(unit);
    }
  }

  private readString(unit: string): void {
    if (this.state === "string-escape" && unit !== "\\") {
      // ESC cancels an OSC/DCS; its following unit begins a new escape sequence, not more string payload.
      this.state = "escape";
      this.advance(unit);
      return;
    }
    if ((this.family === "OSC" && unit === BEL) || (this.state === "string-escape" && unit === "\\")) {
      this.state = "text";
    } else if (unit === ESC) {
      this.state = "string-escape";
    } else {
      this.state = "string";
    }
  }

  private readSequence(unit: string): void {
    switch (this.state) {
      case "escape":
        this.readEscape(unit);
        return;
      case "intermediate":
        if (isEscapeFinal(unit)) {
          this.state = "text";
        }
        return;
      case "csi":
        if (isCsiFinal(unit)) {
          this.closeCsi(unit);
        } else {
          this.parameters += unit;
        }
        return;
      default:
        return;
    }
  }

  private readEscape(unit: string): void {
    if (unit === "[") {
      this.openCsi();
    } else if (ESC_CONTROL_FAMILIES.has(unit)) {
      this.family = ESC_CONTROL_FAMILIES.get(unit) ?? "";
      this.state = "string";
    } else if (isEscapeIntermediate(unit)) {
      this.state = "intermediate";
    } else if (isEscapeFinal(unit)) {
      // ESC 7 is DECSC.
      this.isCursorSaved ||= unit === "7";
      this.state = "text";
    }
  }

  private openCsi(): void {
    this.state = "csi";
    this.parameters = "";
  }

  /** A bare CSI s is SCOSC, a save; with parameters it sets margins. A private mode set may save the cursor too. */
  private closeCsi(final: string): void {
    const { parameters } = this;
    this.state = "text";
    this.parameters = "";
    if (final === "s" && parameters.length === 0) {
      this.isCursorSaved = true;
    } else if (final === "h" && parameters.startsWith("?")) {
      const modes = parameters.slice(1).split(";");
      this.isCursorSaved ||= modes.some((mode) => CURSOR_SAVING_MODES.has(mode));
    }
  }
}
