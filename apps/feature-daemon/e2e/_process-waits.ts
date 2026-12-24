import { isEndedState } from "@seatd/host/_own-group";

const PID_EXIT_DEADLINE_MS = 5000;
const PID_POLL_MS = 10;

function isPidGone(pid: number): boolean {
  const result = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]);
  const stat = result.stdout.toString().trim();
  return stat.length === 0 || isEndedState(stat);
}

export async function awaitPidGone(pid: number): Promise<void> {
  const deadline = performance.now() + PID_EXIT_DEADLINE_MS;
  while (!isPidGone(pid)) {
    if (performance.now() > deadline) {
      throw new Error(`process ${pid} did not exit in time`);
    }
    await Bun.sleep(PID_POLL_MS);
  }
}

export async function awaitFile(path: string): Promise<void> {
  const deadline = performance.now() + PID_EXIT_DEADLINE_MS;
  while (!(await Bun.file(path).exists())) {
    if (performance.now() > deadline) {
      throw new Error(`marker file ${path} did not appear in time`);
    }
    await Bun.sleep(PID_POLL_MS);
  }
}

export { PID_POLL_MS };
