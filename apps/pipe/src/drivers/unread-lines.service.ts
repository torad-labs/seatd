/**
 * Lines that gave no facts though they should have. The first is worth saying, and then each time their number has
 * doubled: a program that writes one every second must not fill its journal with that.
 */
class UnreadLines {
  readonly what: string;
  count = 0;
  #said = 0;
  #reason = "";
  constructor(what = "lines") {
    this.what = what;
  }
  note(reason: string): void {
    this.count += 1;
    this.#reason = reason;
  }
  say(): string | undefined {
    if (this.count === 0 || this.count < this.#said * 2) {
      return undefined;
    }
    this.#said = this.count;
    return `${this.what} that could not be read: ${this.count}, the last because ${this.#reason}`;
  }
}

export { UnreadLines };
