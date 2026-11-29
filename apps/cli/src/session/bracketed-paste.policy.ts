const START_PASTE = "\u001b[200~";
const END_PASTE = "\u001b[201~";

/** Recognizes framing without retaining payload or delaying bytes, even across literal-input timers. */
export class BracketedPasteTracker {
  private marker = "";
  private isActive: boolean;

  constructor() {
    this.isActive = false;
  }

  /** True for paste-body bytes and the end delimiter; those are data, never local shortcuts or mouse reports. */
  accept(unit: string): boolean {
    const wasActive = this.isActive;
    if (unit === "\u001b") {
      this.marker = unit;
    } else if (this.marker.length > 0) {
      this.marker += unit;
    }
    if (this.marker === START_PASTE) {
      this.isActive = true;
      this.marker = "";
    } else if (this.marker === END_PASTE) {
      this.isActive = false;
      this.marker = "";
    } else if (![START_PASTE, END_PASTE].some((marker) => marker.startsWith(this.marker))) {
      this.marker = "";
    }
    return wasActive || this.isActive;
  }
}
