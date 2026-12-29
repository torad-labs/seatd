import { expect, test } from "bun:test";
import { envOf } from "../../cli/src/style/_env-of.ts";
import { ptyRun } from "./_rich-cli.ts";

/*
 * The terminal tests read what a program printed on a PTY as the text it wrote, a newline at each line's end. A
 * terminal puts a carriage return before each newline, and macOS puts two when the newline is the byte its
 * 1024-byte output queue has no room for. Which line that is depends on where the program's writes fall, so a
 * `seatd list` of a dozen seats got one in about one run in two hundred, and its text is the same either way.
 */

/** The bytes macOS's terminal queues for its reader before a write has to wait. */
const QUEUE_BYTES = 1024;
const AROUND_THE_QUEUES_END: readonly number[] = [QUEUE_BYTES - 2, QUEUE_BYTES - 1, QUEUE_BYTES];
const NEXT_LINE = "y".repeat(60);
const WIDE = { cols: 200 };

test("a newline straddling the terminal queue boundary survives a single write unchanged", async () => {
  for (const before of AROUND_THE_QUEUES_END) {
    const text = `${"x".repeat(before)}\n${NEXT_LINE}\n`;
    const program = `process.stdout.write(${JSON.stringify(text)})`;

    const run = await ptyRun([process.execPath, "-e", program], envOf("TERM=xterm-256color"), WIDE);
    expect(run.code, `newline after ${before} bytes`).toBe(0);
    expect(run.out, `newline after ${before} bytes`).toBe(text);
  }
});

test("a line the program itself ended with a carriage return and a newline reads as one line", async () => {
  // Any terminal answers this with two carriage returns before the newline, so this one needs no queue to fill.
  const program = `process.stdout.write("a\\r\\nb\\rc\\n")`;

  const run = await ptyRun([process.execPath, "-e", program], envOf("TERM=xterm-256color"), WIDE);

  expect(run.raw).toContain("a\r\r\n");
  // A carriage return inside a line, as a redraw writes it, is the program's own and stays.
  expect(run.out).toBe("a\nb\rc\n");
});
