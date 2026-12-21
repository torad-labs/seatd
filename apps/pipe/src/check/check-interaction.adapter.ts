import { numberField, parseJsonRecordLine, recordField } from "../acp/acp-json.policy.ts";
import { readWitness } from "./check-interaction-record.policy.ts";
import { type Tail, tailFile } from "./check-tail.adapter.ts";
import type { Observation } from "./check-timeline.types.ts";

/*
 * The check's side of the driver witness: the translator appends each fact of its interaction trace to the run's
 * witness file (`acp-interaction-witness.adapter.ts`), and this puts each whole record on the run's timeline as the
 * driver's, at the time the translator kept it. Only that file is read for it: a line the agent wrote, whatever it
 * holds, comes in through the wire record and is never the driver's. A line that is not a whole witness is left out.
 */

const WITNESS_FILE = "interaction-witness.jsonl";

function followWitness(path: string, observe: (observation: Observation) => void): Tail {
  return tailFile(path, (line) => {
    const entry = parseJsonRecordLine(line);
    const at = numberField(entry, "at");
    const record = recordField(entry, "witness");
    if (at !== undefined && record !== undefined && readWitness(record) !== undefined) {
      observe({ source: "driver", record, at });
    }
  });
}

export { followWitness, WITNESS_FILE };
