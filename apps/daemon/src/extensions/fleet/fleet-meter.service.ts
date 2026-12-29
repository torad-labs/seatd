import { cost, count, only } from "@seatd/protocol/fleet-fields";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { ParseResult, Result } from "@seatd/protocol/protocol-result";
import { err, ok } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { FeatureServices } from "#server/feature-ports.port.ts";
import type { ExtensionCall, ExtensionVerb } from "#server/verb-extension.port.ts";
import type { Attempt, createFleetObserver, Meter, Usage } from "./fleet-observer.service.ts";

interface RegisteredMeter extends Meter {
  readonly seat: string;
  readonly token: string;
  readonly pid: number;
}

const FIELDS = [
  "isTurnOpen",
  "isMetered",
  "seat",
  "pid",
  "token",
  "questions",
  "approvals",
  "humanWaitMs",
  "results",
  "tokens",
  "costUsd",
  "contextTokens",
];

function valid(row: JsonObject): row is JsonObject & RegisteredMeter {
  return (
    only(row, FIELDS) &&
    typeof row.seat === "string" &&
    typeof row.token === "string" &&
    count(row.pid) &&
    row.pid > 0 &&
    typeof row.isMetered === "boolean" &&
    typeof row.isTurnOpen === "boolean" &&
    count(row.questions) &&
    count(row.results) &&
    [row.approvals, row.humanWaitMs, row.tokens, row.contextTokens].every(
      (value) => value === undefined || count(value),
    ) &&
    (row.costUsd === undefined || cost(row.costUsd))
  );
}

interface MeterDeps {
  readonly observer: ReturnType<typeof createFleetObserver>;
  readonly features: Pick<FeatureServices, "access" | "seats">;
  owner(seat: SeatName, isRegistration: boolean): Attempt | undefined;
  account(attempt: Attempt, usage: Usage): void;
}

export function meterVerb({ features, observer, owner, account }: MeterDeps): ExtensionVerb {
  return {
    access: {
      callers: "everyone",
      attach: "never",
      launcher: "meter",
      mode: "shared-service",
      targetRelations: ["self"],
    },
    targetOf: () => undefined,
    parse(args: JsonObject | undefined): Result<ExtensionCall, string> {
      if (args === undefined || !valid(args)) {
        return err("invalid fleet meter");
      }
      const { seat: name, token, pid, ...input } = args;
      return ok({
        run(): ParseResult<JsonObject> {
          const seat = features.access.identify(token);
          if (
            seat === undefined ||
            name !== seat ||
            !features.seats.isPipeSeat(seat) ||
            !observer.matches(seat, pid)
          ) {
            return err({ code: "PRINCIPAL_DENIED", reason: "meter needs the current pipe registration" });
          }
          observer.meter(seat, {
            input,
            owner: (isRegistration: boolean): Attempt | undefined => owner(seat, isRegistration),
            account,
          });
          return ok({ ok: true });
        },
      });
    },
  };
}
