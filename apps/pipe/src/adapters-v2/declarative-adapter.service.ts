import type { AdapterFact } from "@seatd/protocol/pipe-interfaces.types";
import { compileProfile } from "./declarative-adapter.policy.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import { accepted, lineAdapter, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import { framed } from "./pipe-lines.policy.ts";

function declarativeAdapter(spec: unknown): PipeAdapter {
  const profile = compileProfile(spec);
  return lineAdapter(profile.catalog, (source) => ({
    act(action: DriverAction): DriverResult {
      try {
        return accepted([framed(profile.render(action.name, action.payload))]);
      } catch (error) {
        return refused(String(error));
      }
    },
    line(line: string): readonly AdapterFact[] {
      return profile
        .match(line)
        .map(({ name, payload, evidence }) => source.fact(name, payload, { evidence }));
    },
  }));
}

export { declarativeAdapter };
