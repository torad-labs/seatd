import type { Database } from "bun:sqlite";
import type { LauncherBinding, LauncherRepository } from "#kernel/launcher.repository.ts";

export function sqliteLaunchers(database: Database): LauncherRepository {
  const all = database.query<{ binding: string }, []>("SELECT binding FROM pipe_launchers");
  const read = database.query<{ binding: string }, [string]>(
    "SELECT binding FROM pipe_launchers WHERE seat = ?",
  );
  const write = database.query<unknown, [string, string]>(
    "INSERT INTO pipe_launchers(seat, binding) VALUES (?, ?) ON CONFLICT(seat) DO UPDATE SET binding=excluded.binding",
  );
  const byPid = database.query<{ binding: string }, [number, number]>(
    `SELECT binding FROM pipe_launchers
    WHERE json_extract(binding, '$.childPid') = ?
       OR json_extract(binding, '$.launcherPid') = ?`,
  );
  const scoped = database.query<{ binding: string }, []>(
    `SELECT binding FROM pipe_launchers
    WHERE json_extract(binding, '$.managedSource') IS NOT NULL
       OR json_extract(binding, '$.realmPolicy') IS NOT NULL`,
  );
  const remove = database.query<unknown, [string]>("DELETE FROM pipe_launchers WHERE seat = ?");
  return {
    list(): readonly LauncherBinding[] {
      return all.all().map((row) => JSON.parse(row.binding));
    },
    scoped(): readonly LauncherBinding[] {
      return scoped.all().map((row) => JSON.parse(row.binding));
    },
    forPid(pid: number): readonly LauncherBinding[] {
      return byPid.all(pid, pid).map((row) => JSON.parse(row.binding));
    },
    remove(seat: string): void {
      remove.run(seat);
    },
    get(seat: string): LauncherBinding | undefined {
      const row = read.get(seat);
      if (row === null) {
        return undefined;
      }
      return JSON.parse(row.binding);
    },
    put(binding: LauncherBinding): void {
      write.run(binding.seat, JSON.stringify(binding));
    },
  };
}
