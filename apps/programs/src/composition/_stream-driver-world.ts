import type { connectPrograms } from "@seatd/client/program-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { bootPlainDaemon, type PlainPlace } from "../../../daemon/e2e/_plain-daemon.ts";

const LAUNCHER = Bun.fileURLToPath(new URL("../../../pipe/src/main.ts", import.meta.url));
const POLL_WAIT_MS = 25;
const MAX_POLL_ATTEMPTS = 600;

function bootStreamDaemon(place: PlainPlace): ReturnType<typeof bootPlainDaemon> {
  return bootPlainDaemon(place, {
    [SEATD_VARIABLE.managedLauncher.current]: LAUNCHER,
    [SEATD_VARIABLE.allowUncapped.current]: "1",
  });
}

function isSettledView(shown: JsonValue): boolean {
  if (!isJsonObjectValue(shown)) {
    return false;
  }
  const { cut, endpoint } = shown;
  const isEndpointSettled =
    !isJsonObjectValue(endpoint) || (endpoint.settled === true && endpoint.isRetiring !== true);
  if (!isEndpointSettled) {
    return false;
  }
  if (!isJsonObjectValue(cut)) {
    return isJsonObjectValue(endpoint) && endpoint.settled === true;
  }
  return cut.phase === "closed" && cut.cleanup !== "pending" && cut.disposition !== "settling";
}

async function waitForSettled(wf: ReturnType<typeof connectPrograms>, id: string): Promise<JsonValue> {
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
    const shown: JsonValue = JSON.parse(JSON.stringify(await wf.show({ id })));
    if (isSettledView(shown)) {
      return shown;
    }
    await Bun.sleep(POLL_WAIT_MS);
  }
  return JSON.parse(JSON.stringify(await wf.show({ id })));
}

async function waitForPidFile(pidPath: string): Promise<number> {
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
    const file = Bun.file(pidPath);
    if (await file.exists()) {
      const parsed = Number.parseInt((await file.text()).trim(), 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
    await Bun.sleep(POLL_WAIT_MS);
  }
  throw new Error(`Timed out waiting for producer pid at ${pidPath}`);
}

function isPidAlive(pid: number): boolean {
  return Bun.spawnSync(["kill", "-0", String(pid)], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
}

export { bootStreamDaemon, isPidAlive, waitForPidFile, waitForSettled };
