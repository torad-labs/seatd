/** Where a test root keeps its repositories. */
export type TestStorage = "memory" | "sqlite-in-memory" | "sqlite-file";

export function rootStorageFor(storage: TestStorage): "memory" | "sqlite" {
  if (storage === "memory") {
    return "memory";
  }
  return "sqlite";
}
