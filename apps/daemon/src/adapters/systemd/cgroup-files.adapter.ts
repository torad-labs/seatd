import { err, ok, type Result } from "#kernel/result.ts";

/*
 * The cgroup v2 files a slice or a scope is read from (28-seat-groups.md): a count such as memory.current or
 * pids.current, a limit such as memory.high that holds `max` when there is none, and cpu.stat's times.
 */

const WHOLE_NUMBER = /^\d+$/u;
const LINE_BREAK = /\r?\n/u;
const STAT_FIELDS = 2;
const NO_LIMIT = "max";

/** CPU time a cgroup's tasks used since it started, in microseconds, and its user and system parts. */
interface CpuTime {
  readonly cpuUsec: number;
  readonly cpuUserUsec: number;
  readonly cpuSystemUsec: number;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

async function cgroupText(folder: string, name: string): Promise<Result<string, string>> {
  const path = `${folder}/${name}`;
  try {
    return ok(await Bun.file(path).text());
  } catch (readError) {
    return err(`${path} cannot be read: ${messageOf(readError)}`);
  }
}

function countIn(text: string, path: string): Result<number, string> {
  const count = text.trim();
  if (!WHOLE_NUMBER.test(count)) {
    return err(`${path} holds '${count}', which is not a count`);
  }
  return ok(Number(count));
}

async function cgroupCount(folder: string, name: string): Promise<Result<number, string>> {
  const text = await cgroupText(folder, name);
  if (!text.ok) {
    return text;
  }
  return countIn(text.value, `${folder}/${name}`);
}

/** A limit file's bytes or count, or undefined where it holds `max`, which is no limit. */
async function cgroupLimit(folder: string, name: string): Promise<Result<number | undefined, string>> {
  const text = await cgroupText(folder, name);
  if (!text.ok) {
    return text;
  }
  if (text.value.trim() === NO_LIMIT) {
    return ok(undefined);
  }
  return countIn(text.value, `${folder}/${name}`);
}

async function cpuTimeOf(folder: string): Promise<Result<CpuTime, string>> {
  const text = await cgroupText(folder, "cpu.stat");
  if (!text.ok) {
    return text;
  }
  const rows = new Map(
    text.value
      .split(LINE_BREAK)
      .map((line) => line.split(" "))
      .filter(
        (fields): fields is [string, string] =>
          fields.length === STAT_FIELDS && WHOLE_NUMBER.test(fields[1] ?? ""),
      ),
  );
  const usage = rows.get("usage_usec");
  const user = rows.get("user_usec");
  const system = rows.get("system_usec");
  if (usage === undefined || user === undefined || system === undefined) {
    return err(`${folder}/cpu.stat has no usage_usec, user_usec and system_usec`);
  }
  return ok({ cpuUsec: Number(usage), cpuUserUsec: Number(user), cpuSystemUsec: Number(system) });
}

export type { CpuTime };
export { cgroupCount, cgroupLimit, cgroupText, cpuTimeOf, messageOf };
