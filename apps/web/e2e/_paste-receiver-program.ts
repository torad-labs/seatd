/*
 * A terminal program that takes a paste as a shell's line editor does, and does so the same on every platform: it asks
 * the terminal for bracketed paste (DECSET 2004), shows what is pasted without acting on it, and when Enter comes
 * outside a paste runs what it holds through /bin/sh, then gives the terminal back. An Enter that arrives inside a paste
 * is part of the paste; one that arrives unbracketed runs what came before it at once, as a shell would run an
 * unbracketed paste's first line. The journey's seat shell cannot be the receiver on macOS, whose /bin/bash is 3.2,
 * from before bracketed paste.
 *
 * Its one argument is the suffix of the marker it prints once it is reading: PASTE_ENABLED_<suffix>.
 */

/** The terminal's control sequence introducer, and the private mode that is bracketed paste. */
const CSI = "\x1b[";
const PASTE_MODE = "?2004";
const PASTE_START = `${CSI}200~`;
const PASTE_END = `${CSI}201~`;
const ENTER = "\r";

const [suffix = ""] = Bun.argv.slice(2);
let isPasting = false;
let held = "";
let pending = "";
const decoder = new TextDecoder();

/** Whether `text` could still become `marker` once more input arrives. */
function isPrefixOf(text: string, marker: string): boolean {
  return text.length < marker.length && marker.startsWith(text);
}

function run(): void {
  process.stdin.pause();
  process.stdout.write(`${CSI}${PASTE_MODE}l\r\n`);
  process.stdin.setRawMode(false);
  const ran = Bun.spawnSync(["/bin/sh", "-c", held.replaceAll(ENTER, "\n")], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exit(ran.exitCode ?? 1);
}

/** The marker that changes what comes next: the paste's end inside one, its start outside. */
function markerNow(): string {
  if (isPasting) {
    return PASTE_END;
  }
  return PASTE_START;
}

/** Holds one character and shows it, an Enter inside a paste as a new line. */
function hold(character: string): void {
  held += character;
  if (character === ENTER) {
    process.stdout.write("\r\n");
  } else {
    process.stdout.write(character);
  }
}

/**
 * Takes what has arrived, one marker or character at a time, and leaves a marker's unfinished start for later. False
 * once it has to wait for more input, or the held text has run.
 */
function takeOne(): boolean {
  const marker = markerNow();
  if (pending.startsWith(marker)) {
    isPasting = !isPasting;
    pending = pending.slice(marker.length);
    return true;
  }
  if (isPrefixOf(pending, marker)) {
    return false;
  }
  const character = pending.slice(0, 1);
  pending = pending.slice(1);
  if (character === ENTER && !isPasting) {
    run();
    return false;
  }
  hold(character);
  return true;
}

process.stdin.setRawMode(true);
process.stdin.on("data", (chunk: Uint8Array) => {
  pending += decoder.decode(chunk, { stream: true });
  while (pending.length > 0 && takeOne()) {
    // Each pass takes one marker or character.
  }
});
process.stdout.write(`${CSI}${PASTE_MODE}hPASTE_ENABLED_${suffix}\r\n`);
