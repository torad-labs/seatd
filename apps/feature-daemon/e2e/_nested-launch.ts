import { expect } from "@seatd/host/_seated-tests";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { sqliteLaunchers } from "#adapters/sqlite/launcher.sqlite.ts";
import { openSeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { LaunchLineage } from "#kernel/launcher.repository.ts";
import type { Cleanups } from "./_cleanups.ts";
import type { BootedDaemon } from "./_harness.ts";

interface ReconnectingChild {
  readonly pid: number;
  reconnect(daemon: BootedDaemon, adoption: JsonObject): Promise<void>;
  finish(): Promise<void>;
}

export function reconnectingChild(cleanups: Cleanups): ReconnectingChild {
  const child = Bun.spawn([process.execPath, `${import.meta.dir}/_reconnecting-child.ts`], {
    stdin: "pipe",
    stdout: "pipe",
  });
  const reader = child.stdout.getReader();
  cleanups.add(async () => {
    child.kill();
    await child.exited;
  });
  return {
    pid: child.pid,
    async finish(): Promise<void> {
      await child.stdin.end();
      expect(await child.exited).toBe(0);
    },
    async reconnect(daemon: BootedDaemon, adoption: JsonObject): Promise<void> {
      const request = { socketPath: daemon.root.config.socketPath, token: daemon.hostToken, adoption };
      child.stdin.write(`${JSON.stringify(request)}\n`);
      await child.stdin.flush();
      const result = new TextDecoder().decode((await reader.read()).value);
      expect(result.trim()).toBe("PRINCIPAL_DENIED PRINCIPAL_DENIED");
    },
  };
}

export function readLineage(root: string): LaunchLineage {
  using opened = openSeatdDatabase({ path: `${root}/seatd.db` });
  const launches = sqliteLaunchers(opened.database);
  const outer = launches.get("outer")?.lineage;
  const nested = launches.get("nested")?.lineage;
  if (outer === undefined || nested === undefined) {
    throw new Error("launch lineage is missing");
  }
  expect(nested.parent).toEqual(outer.realm);
  expect(nested.realm.run).toBe(outer.realm.run);
  expect(nested.realm.id).not.toBe(outer.realm.id);
  expect(nested.launch).not.toBe(outer.launch);
  expect(nested.child).not.toBe(outer.child);
  return nested;
}
