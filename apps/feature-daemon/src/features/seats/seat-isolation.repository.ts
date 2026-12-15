import type { Resource } from "./seat-isolation.types.ts";

export interface ResourceRepository {
  reserve(record: Resource): void;
  update(record: Resource): void;
  get(resourceId: string): Resource | undefined;
  list(): readonly Resource[];
}
