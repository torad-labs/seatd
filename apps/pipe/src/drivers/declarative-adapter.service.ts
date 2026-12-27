import type { AdapterFact, Fields } from "@seatd/protocol/pipe-interfaces.types";
import { compileProfile } from "./declarative-adapter.policy.ts";
import type { PipeAdapter } from "./pipe-adapter.port.ts";
import { accepted, lineAdapter, type Protocol, refused } from "./pipe-adapter.service.ts";
import type { DriverAction, DriverResult } from "./pipe-adapter.types.ts";
import type { Evidence } from "./pipe-evidence.service.ts";

function declarativeAdapter(spec: unknown): PipeAdapter {
  const profile = compileProfile(spec);
  const { shouldReadStderr } = profile;
  const protocol = (source: Evidence): Protocol => ({
    act(action: DriverAction): DriverResult {
      try {
        return accepted([profile.render(action.name, action.payload)]);
      } catch (error) {
        return refused(String(error));
      }
    },
    line(line: string): readonly AdapterFact[] {
      return profile
        .match(line)
        .map(({ name, payload, evidence }) => source.fact(name, payload, { evidence }));
    },
  });
  return lineAdapter(profile.catalog, protocol, {
    shouldReadStderr,
    atEnd: (fields: Fields) => profile.atEnd(fields),
  });
}

export { declarativeAdapter };
