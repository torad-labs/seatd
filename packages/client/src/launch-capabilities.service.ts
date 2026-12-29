import type { Result } from "@seatd/protocol/protocol-result";
import { SEAT_GROUPS_CAPABILITY } from "@seatd/protocol/seat-placement";
import { WORK_LABEL_CAPABILITY } from "@seatd/protocol/work-label";
import { type ClientFailure, refusedFailure } from "./client-failure.ts";
import type { SeatdConnection } from "./seatd-connection.service.ts";

/** Why a request that needs a capability is not sent to a daemon that does not list it. */
export function unadvertisedFailure(capability: string): ClientFailure {
  return refusedFailure("MALFORMED", `daemon does not advertise ${capability}`);
}

/** What a verb answers against a daemon too old to serve it: the call is never sent. */
export function tooOld(capability: string): Promise<Result<never, ClientFailure>> {
  return Promise.resolve({
    ok: false,
    error: refusedFailure("MALFORMED", `daemon-too-old: the daemon does not advertise ${capability}`),
  });
}

/**
 * Sends a spawn, a declare or a start, unless it carries a field the daemon would not read: one that does not list
 * `seat-groups` ignores a group, so the seat would start outside the group its caller put it in, and one that does
 * not list `work-label` ignores a work label or its clearing, so the seat would keep another. Such a call is refused
 * here and never sent.
 */
export function whenLaunchRead<Value>(
  launch: {
    readonly connection: SeatdConnection;
    readonly group?: string | undefined;
    readonly work?: string | undefined;
    readonly shouldClearWork?: boolean | undefined;
  },
  send: () => Promise<Result<Value, ClientFailure>>,
): Promise<Result<Value, ClientFailure>> {
  const { capabilities } = launch.connection.hello;
  const needs: readonly (readonly [boolean, string])[] = [
    [launch.group !== undefined, SEAT_GROUPS_CAPABILITY],
    [launch.work !== undefined || launch.shouldClearWork === true, WORK_LABEL_CAPABILITY],
  ];
  const missing = needs.find(([isSent, capability]) => isSent && !capabilities.includes(capability));
  if (missing !== undefined) {
    return Promise.resolve({ ok: false, error: unadvertisedFailure(missing[1]) });
  }
  return send();
}
