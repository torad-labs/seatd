// The texts the export's sweep looks at for one file: its bytes read as text, and what each encoding a recording or a
// config can hide text in says once decoded. Every view is added to the file's own text and none stands in for it.
//
// What it decodes, to a depth of DEPTH layers counted across kinds:
//   - the bytes as UTF-8, and as UTF-16 either way round when they hold a NUL;
//   - at every layer, JSON's escapes read in the raw text, percent-encoding read, and terminal controls stripped,
//     and percent-encoding read again as a layer of its own, so a doubly encoded `%25` is read through;
//   - any JSON array of base64 strings, its chunks joined in order, as a screen recording holds a stream;
//   - each run of base64, padded or not, standard or URL-safe, when what it decodes to reads as text (UTF-8 with no
//     control but tab, line feed, carriage return and escape), or as UTF-16 when it begins with a byte order mark.
// What it does not: compression, encryption, other encodings, base64 shorter than SHORTEST_RUN characters inside text,
// and base64 that decodes to bytes that read as no text. The sweep is a backstop, not a proof: what is published is
// what the owner approves, by reading the exact export.

/** How many decoding layers deep a view may lie: a stream, a base64 run, a percent layer and a UTF-16 payload each count. */
const DEPTH = 4;
/** A run of base64 inside text, standard or URL-safe, padded or not. */
const BASE64_RUN = /[A-Za-z0-9+/_-]{8,}={0,2}/gu;
/** Whole base64, as one chunk of a recording is, of any length. */
const WHOLE_BASE64 = /^[A-Za-z0-9+/_-]*={0,2}$/u;
const PADDING = /[=]+$/u;
const URL_PLUS = /-/gu;
const URL_SLASH = /_/gu;
const BASE64_QUANTUM = 4;
/** A remainder no base64 leaves: one character past a whole quantum. */
const IMPOSSIBLE_REMAINDER = 1;
/** A JSON `\uXXXX` escape, read wherever it is in the raw text, so a duplicate key or a JSON line hides nothing. */
const UNICODE_ESCAPE = /\\u(?<code>[0-9a-fA-F]{4})/gu;
/** JSON's one-letter escapes, read with \u's. */
const SHORT_ESCAPE = /\\(?<letter>["\\/bfnrt])/gu;
const SHORT_ESCAPES: Readonly<Record<string, string>> = Object.fromEntries([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);
/** A run of percent-encoded bytes, as a URL or an OSC 7 or 8 path carries one. */
const PERCENT_RUN = /(?:%[0-9a-fA-F]{2})+/gu;
/** The controls a text holds: tab, line feed, carriage return and escape; no other below space, and no DEL. */
const TAB = 0x09;
const LINE_FEED = 0x0a;
const CARRIAGE_RETURN = 0x0d;
const ESCAPE = 0x1b;
const TEXT_CONTROLS: ReadonlySet<number> = new Set([TAB, LINE_FEED, CARRIAGE_RETURN, ESCAPE]);
const SPACE = 0x20;
const DELETE = 0x7f;
const NUL = 0;
const HEX = 16;
/** The byte order marks of UTF-16, little end first and big end first. */
const MARK_HIGH = 0xff;
const MARK_LOW = 0xfe;
const UTF16LE_MARK = [MARK_HIGH, MARK_LOW] as const;
const UTF16BE_MARK = [MARK_LOW, MARK_HIGH] as const;

const UTF8 = new TextDecoder();
const STRICT_UTF8 = new TextDecoder("utf-8", Object.fromEntries([["fatal", true]]));
const UTF16LE = new TextDecoder("utf-16le");
const UTF16BE = new TextDecoder("utf-16be");

/** One text to read, and how many decoding layers deep it lies. */
interface Layer {
  readonly text: string;
  readonly depth: number;
}

/** Whether `bytes` hold a NUL anywhere, as a binary file does and no text file the export keeps. */
function isBinary(bytes: Uint8Array): boolean {
  return bytes.includes(NUL);
}

/** `text` with JSON's escapes read, wherever they are and whatever surrounds them. */
function unescapedJson(text: string): string {
  return text
    .replace(UNICODE_ESCAPE, (_whole, code: string) => String.fromCodePoint(Number.parseInt(code, HEX)))
    .replace(SHORT_ESCAPE, (whole, letter: string) => SHORT_ESCAPES[letter] ?? whole);
}

/** `text` with each run of percent-encoded bytes read as UTF-8. */
function percentDecoded(text: string): string {
  return text.replace(PERCENT_RUN, (run) =>
    UTF8.decode(Uint8Array.from(run.split("%").slice(1), (hex) => Number.parseInt(hex, HEX))),
  );
}

/** The bytes `run` decodes to as base64, padded or not, standard or URL-safe, or undefined when it is none. */
function base64Bytes(run: string): Uint8Array | undefined {
  const bare = run.replace(PADDING, "").replace(URL_PLUS, "+").replace(URL_SLASH, "/");
  if (bare.length % BASE64_QUANTUM === IMPOSSIBLE_REMAINDER) {
    return undefined;
  }
  const padded = bare.padEnd(Math.ceil(bare.length / BASE64_QUANTUM) * BASE64_QUANTUM, "=");
  try {
    return Uint8Array.fromBase64(padded);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
}

/** Whether `character` is a control no text holds. */
function isNotText(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (code < SPACE && !TEXT_CONTROLS.has(code)) || code === DELETE;
}

function startsWith(bytes: Uint8Array, mark: readonly number[]): boolean {
  return mark.every((byte, at) => bytes[at] === byte);
}

/** The text `bytes` decoded from base64 hold, when they read as text: UTF-16 after a byte order mark, else UTF-8. */
function decodedText(bytes: Uint8Array): string | undefined {
  if (startsWith(bytes, UTF16LE_MARK)) {
    return UTF16LE.decode(bytes);
  }
  if (startsWith(bytes, UTF16BE_MARK)) {
    return UTF16BE.decode(bytes);
  }
  try {
    const text = STRICT_UTF8.decode(bytes);
    if ([...text].some(isNotText)) {
      return undefined;
    }
    return text;
  } catch (error) {
    if (error instanceof TypeError) {
      return undefined;
    }
    throw error;
  }
}

/** `chunks` joined in their order, as a recording's PTY delivered them. */
function joined(chunks: readonly Uint8Array[]): Uint8Array {
  const all = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return all;
}

/** The bytes a JSON array of base64 strings holds, its chunks decoded and joined in order, or undefined. */
function recordedStream(text: string): Uint8Array | undefined {
  if (!text.trimStart().startsWith("[")) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return undefined;
  }
  const chunks = parsed.map((entry: unknown): Uint8Array | undefined => {
    if (typeof entry !== "string" || !WHOLE_BASE64.test(entry)) {
      return undefined;
    }
    return base64Bytes(entry) ?? new Uint8Array(0);
  });
  if (!chunks.every((chunk) => chunk !== undefined)) {
    return undefined;
  }
  return joined(chunks.filter((chunk) => chunk !== undefined));
}

/** `text`, and what reading its JSON escapes, its percent-encoding and its terminal controls each leave. */
function readings(text: string): string[] {
  const unescaped = unescapedJson(text);
  const percent = percentDecoded(unescaped);
  return [...new Set([text, Bun.stripANSI(text), unescaped, percent, Bun.stripANSI(percent)])];
}

/**
 * The texts one layer deeper than `text`: its recorded stream, what its base64 runs decode to, joined, and its
 * percent-encoding read again, since a percent-encoded `%` is one more layer.
 */
function deeper(text: string): string[] {
  const found: string[] = [];
  const percent = percentDecoded(text);
  if (percent !== text) {
    found.push(percent);
  }
  const stream = recordedStream(text);
  if (stream !== undefined) {
    found.push(UTF8.decode(stream));
  }
  const runs = [...text.matchAll(BASE64_RUN)]
    .map((run) => base64Bytes(run[0]))
    .filter((bytes) => bytes !== undefined)
    .map(decodedText)
    .filter((decoded) => decoded !== undefined);
  if (runs.length > 0) {
    found.push(runs.join("\n"));
  }
  return found;
}

/**
 * Every text the file's `bytes` hold, its own text first: each layer's readings, and the layers its streams and base64
 * runs decode to, each read again, to DEPTH layers. Each text is given once.
 */
function viewsOf(bytes: Uint8Array): string[] {
  const start: Layer[] = [{ text: UTF8.decode(bytes), depth: 0 }];
  if (isBinary(bytes)) {
    start.push({ text: UTF16LE.decode(bytes), depth: 1 }, { text: UTF16BE.decode(bytes), depth: 1 });
  }
  const views = new Set<string>();
  const pending = [...start];
  for (let layer = pending.shift(); layer !== undefined; layer = pending.shift()) {
    const read = readings(layer.text).filter((text) => !views.has(text));
    for (const text of read) {
      views.add(text);
    }
    if (layer.depth < DEPTH) {
      const next = layer.depth + 1;
      pending.push(...read.flatMap(deeper).map((text) => ({ text, depth: next })));
    }
  }
  return [...views];
}

export { isBinary, viewsOf };
