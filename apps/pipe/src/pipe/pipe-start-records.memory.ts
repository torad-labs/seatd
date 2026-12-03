import type { StartRecordStore } from "./pipe-start-records.port.ts";

/** Start records kept in memory: what a launcher with no folder of its own, and each test, keeps them in. */
function createMemoryStartRecords(): StartRecordStore {
  const records = new Map<string, string>();
  const watchers = new Set<() => void>();
  const tell = (): void => {
    for (const onChange of watchers) {
      queueMicrotask(onChange);
    }
  };
  return {
    names: (): readonly string[] => [...records.keys()],
    read: (name: string): string | undefined => records.get(name),
    write: (name: string, text: string): boolean => {
      records.set(name, text);
      tell();
      return true;
    },
    remove: (name: string): boolean => {
      const wasThere = records.delete(name);
      if (wasThere) {
        tell();
      }
      return wasThere;
    },
    watch: (onChange: () => void): (() => void) => {
      watchers.add(onChange);
      return (): void => {
        watchers.delete(onChange);
      };
    },
  };
}

export { createMemoryStartRecords };
