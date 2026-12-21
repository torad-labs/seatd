import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { ROOT_REFUSED_EXIT } from "../apps/feature-daemon/src/features/daemon/daemon.types.ts";
import { TEST_TIMEOUT_MS } from "./test-timeout.ts";

/**
 * The daemon's systemd user unit in packaging/systemd: what its restart keys say. It is data, so this runs on every
 * platform. That the daemon exits with the code named here when another program holds its root is the e2e test's
 * (daemon-foreign-socket.e2e.test.ts); this protects that the unit and the daemon name the same code.
 */

setDefaultTimeout(TEST_TIMEOUT_MS);

const UNIT = Bun.fileURLToPath(new URL("../packaging/systemd/seatd.service", import.meta.url));
const SERVICE_HEADER = /^\[Service\]$/mu;
const NEXT_SECTION = /^\[/mu;

/** Every value a key is given in the unit's [Service] section, in order, comments left out. */
async function serviceValues(key: string, path = UNIT): Promise<readonly string[]> {
  const text = await Bun.file(path).text();
  const service = text.split(SERVICE_HEADER)[1]?.split(NEXT_SECTION)[0] ?? "";
  return service
    .split("\n")
    .filter((line) => line.startsWith(`${key}=`))
    .map((line) => line.slice(key.length + 1));
}

test("the workflow coordinator serves from the same user install with private state and crash recovery", async () => {
  const unit = Bun.fileURLToPath(new URL("../packaging/systemd/seatd-workflows.service", import.meta.url));
  expect(await serviceValues("ExecStart", unit)).toEqual(["%h/.local/lib/seatd/seatd-workflows"]);
  expect(await serviceValues("UMask", unit)).toEqual(["0077"]);
  expect(await serviceValues("Restart", unit)).toEqual(["on-failure"]);
  const text = await Bun.file(unit).text();
  expect(text).toContain("Wants=seatd.service");
  expect(text).toContain("After=seatd.service");
});

describe("seatd.service's restarts", () => {
  test("a failure starts the daemon again 2 s later", async () => {
    expect(await serviceValues("Restart")).toEqual(["on-failure"]);
    expect(await serviceValues("RestartSec")).toEqual(["2s"]);
  });

  test("a start refused on a root whose socket is not seatd's is not started again: it exits the code the unit names", async () => {
    expect(await serviceValues("RestartPreventExitStatus")).toEqual([String(ROOT_REFUSED_EXIT)]);
  });
});
