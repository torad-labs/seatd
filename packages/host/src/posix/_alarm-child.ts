import { alarm } from "../darwin/libsystem.ts";
import { linuxAlarm } from "../linux/_alarm.ts";
import { createAlarmWatchdog } from "./alarm-watchdog.ts";

/*
 * A process under the alarm watchdog, for alarm-watchdog.integration.test.ts: it takes its platform's alarm, arms the
 * limit it is given, says when on one line, and then holds its main thread, beats, disarms or starts a child, as the
 * scenario named says. A process the alarm ends prints nothing more; one that lives prints how it ended.
 */

const [platform = "", scenario = "", limit = "0", holdMs = "0"]: readonly string[] = Bun.argv.slice(2);
const BEATS_PER_LIMIT = 4;
const MILLISECONDS_PER_SECOND = 1000;
let platformAlarm: (seconds: number) => number = linuxAlarm;
if (platform === "darwin") {
  platformAlarm = alarm;
}
const watchdog = createAlarmWatchdog({ alarm: platformAlarm, limitMs: Number(limit) });

async function say(line: Record<string, unknown>): Promise<void> {
  await Bun.write(Bun.stdout, `${JSON.stringify({ ...line, at: Date.now() })}\n`);
}

/** Beats at a quarter of the limit until `done` settles, and answers what it settled with. */
async function beatingUntil<Value>(done: Promise<Value>): Promise<Value> {
  const beats = setInterval(() => watchdog.beat(), Number(limit) / BEATS_PER_LIMIT);
  try {
    return await done;
  } finally {
    clearInterval(beats);
  }
}

watchdog.beat();
await say({ armed: true });
if (scenario === "hold") {
  Bun.sleepSync(Number(holdMs));
} else if (scenario === "disarm-hold") {
  watchdog.disarm();
  Bun.sleepSync(Number(holdMs));
} else if (scenario === "disarm-beat-hold") {
  watchdog.disarm();
  watchdog.beat();
  Bun.sleepSync(Number(holdMs));
} else if (scenario === "beat") {
  await beatingUntil(Bun.sleep(Number(holdMs)));
} else if (scenario === "child") {
  const child = Bun.spawn(["sleep", String(Number(holdMs) / MILLISECONDS_PER_SECOND)], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  await beatingUntil(child.exited);
  await say({ child: { code: child.exitCode, signal: child.signalCode } });
}
watchdog.disarm();
await say({ lived: true });
