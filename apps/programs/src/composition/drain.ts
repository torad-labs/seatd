import { publishDrain } from "../adapters/host-files/drain.adapter.ts";
import { stageDrain } from "../adapters/sqlite/drain.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";

function copyForDrain(source: Pick<WorkflowStore, "db">, destination: string): WorkflowStore {
  publishDrain(destination, (path) => stageDrain(source, path));
  return new WorkflowStore(destination);
}

export { copyForDrain };
