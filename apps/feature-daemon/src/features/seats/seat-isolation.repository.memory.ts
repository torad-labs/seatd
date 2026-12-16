import type { ResourceRepository } from "./seat-isolation.repository.ts";
import type { Resource } from "./seat-isolation.types.ts";
import type { MemoryCheckpoints } from "./seat-storage.memory.ts";

/**
 * Isolation records in memory. The memory seat storage's transaction undoes their writes through `checkpoint`, as
 * SQLite's undoes the record a refused rename wrote.
 */
export function memoryResources(): ResourceRepository & MemoryCheckpoints {
  const records = new Map<string, Resource>();
  return {
    checkpoint: (): (() => void) => {
      const saved = new Map(records);
      return (): void => {
        records.clear();
        for (const [id, record] of saved) {
          records.set(id, record);
        }
      };
    },
    reserve(record: Resource): void {
      if (records.has(record.resourceId)) {
        throw new Error("duplicate resource");
      }
      records.set(record.resourceId, record);
    },
    update(record: Resource): void {
      const previous = records.get(record.resourceId);
      if (
        previous === undefined ||
        previous.launchSeat !== record.launchSeat ||
        previous.mode !== record.mode ||
        (previous.holderInstance !== undefined && previous.holderInstance !== record.holderInstance) ||
        (previous.holderTerminalId !== undefined && previous.holderTerminalId !== record.holderTerminalId)
      ) {
        throw new Error("resource mismatch");
      }
      records.set(record.resourceId, record);
    },
    get: (id: string): Resource | undefined => records.get(id),
    holds: (instance: string, terminal: number): boolean =>
      [...records.values()].some(
        (row) =>
          row.holderInstance === instance &&
          row.holderTerminalId === terminal &&
          (row.lifecycleState === "active" || row.reason === "holder_mismatch"),
      ),
    list: (): readonly Resource[] => [...records.values()].reverse(),
  };
}
