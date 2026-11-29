// Benchmark of the screen engine on the recorded corpus, kept as a tool. Replays each recording as the daemon
// would feed it, one chunk at a time, and reports parse and hash throughput, idle reads and the memory of 50
// screens. The comparison with @xterm/headless is gone with the package; fixtures/screen-corpus/frames holds
// xterm's answers, and the corpus test checks the engine against them.
import { decodeRecording } from "../packages/screen-engine/src/recording.ts";
import { RioScreen } from "../packages/screen-engine/src/rio-screen.ts";

const CORPUS_DIR = Bun.fileURLToPath(new URL("../fixtures/screen-corpus/", import.meta.url));
const RECORDINGS = ["claude-typing", "htop", "bulk-color", "claude-startup", "codex-startup"];
const THROUGHPUT_WORKLOADS = ["claude-typing", "htop", "bulk-color"];
const COLS = 80;
const ROWS = 24;
const SCROLLBACK = 1000;
const BYTES_PER_KIB = 1024;
const BYTES_PER_MIB: number = BYTES_PER_KIB * BYTES_PER_KIB;
const WORKLOAD_MIB = 8;
const BYTES_PER_WORKLOAD: number = WORKLOAD_MIB * BYTES_PER_MIB;
const IDLE_READS = 100_000;
const SEATS = 50;
const MICROSECONDS_PER_MS = 1000;
const MS_PER_SECOND = 1000;
const WORKLOAD_COLUMN_WIDTH = 19;
const MODE_COLUMN_WIDTH = 20;
const RATE_COLUMN_WIDTH = 6;
const CPU_COLUMN_WIDTH = 8;
const IDLE_READ_DIGITS = 3;

const cpuMs = (work: () => void): number => {
  const before = process.cpuUsage();
  work();
  const spent = process.cpuUsage(before);
  return (spent.user + spent.system) / MICROSECONDS_PER_MS;
};

const newScreen = (): RioScreen => new RioScreen({ cols: COLS, rows: ROWS, scrollback: SCROLLBACK });

const corpora = new Map<string, Uint8Array[]>(
  await Promise.all(
    RECORDINGS.map(
      async (name): Promise<[string, Uint8Array[]]> => [
        name,
        decodeRecording(await Bun.file(`${CORPUS_DIR}${name}.json`).text()),
      ],
    ),
  ),
);

const chunksOf = (name: string): Uint8Array[] => {
  const chunks = corpora.get(name);
  if (chunks === undefined) {
    throw new Error(`no recording named ${name}`);
  }
  return chunks;
};

const printThroughput = (): void => {
  console.log("workload            mode                 MiB/s   cpu-ms");
  for (const name of THROUGHPUT_WORKLOADS) {
    const chunks = chunksOf(name);
    const bytes = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
    const repeats = Math.max(1, Math.round(BYTES_PER_WORKLOAD / bytes));
    const report = (mode: string, ms: number): void => {
      const rate = ((bytes * repeats) / BYTES_PER_MIB / (ms / MS_PER_SECOND)).toFixed(1);
      const label = `${name.padEnd(WORKLOAD_COLUMN_WIDTH)} ${mode.padEnd(MODE_COLUMN_WIDTH)}`;
      const figures = `${rate.padStart(RATE_COLUMN_WIDTH)} ${ms.toFixed(0).padStart(CPU_COLUMN_WIDTH)}`;
      console.log(`${label} ${figures}`);
    };
    using screen = newScreen();
    const parseOnly = cpuMs(() => {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        for (const chunk of chunks) {
          screen.feedNoDamage(chunk);
        }
      }
    });
    report("parse only", parseOnly);
    const hashEveryChunk = cpuMs(() => {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        for (const chunk of chunks) {
          screen.feedNoDamage(chunk);
          screen.hash();
        }
      }
    });
    report("parse+hash, no gate", hashEveryChunk);
    const hashWhenDamaged = cpuMs(() => {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        for (const chunk of chunks) {
          screen.feed(chunk);
          screen.hash();
        }
      }
    });
    report("parse+hash, gated", hashWhenDamaged);
  }
};

// The submit loop reads the screen every 5 ms while nothing changes.
const printIdlePoll = (): void => {
  using screen = newScreen();
  for (const chunk of chunksOf("claude-typing")) {
    screen.feed(chunk);
  }
  const ms = cpuMs(() => {
    for (let read = 0; read < IDLE_READS; read += 1) {
      screen.hash();
    }
  });
  console.log(
    `\nidle poll, ${IDLE_READS} reads: ${((ms * MICROSECONDS_PER_MS) / IDLE_READS).toFixed(IDLE_READ_DIGITS)} µs/read`,
  );
};

const printMemory = (): void => {
  Bun.gc(true);
  const before = process.memoryUsage().rss;
  const screens: RioScreen[] = [];
  for (let seat = 0; seat < SEATS; seat += 1) {
    const screen = newScreen();
    for (const chunk of chunksOf("claude-typing")) {
      screen.feed(chunk);
    }
    screen.hash();
    screens.push(screen);
  }
  Bun.gc(true);
  const grown = (process.memoryUsage().rss - before) / BYTES_PER_MIB;
  console.log(`memory ${SEATS} screens fed the Claude session: +${grown.toFixed(1)} MiB RSS`);
  for (const screen of screens) {
    screen[Symbol.dispose]();
  }
};

printThroughput();
printIdlePoll();
printMemory();
