import type { ResourceRepository } from "./seat-isolation.repository.ts";
import type { Resource } from "./seat-isolation.types.ts";

export function memoryResources(): ResourceRepository {
  const records = new Map<string, Resource>();
  return {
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
