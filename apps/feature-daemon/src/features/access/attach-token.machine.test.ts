import { describe, expect, test } from "bun:test";
import {
  attachPrincipal,
  breaches,
  deadlineMs,
  expired,
  mintBy,
  mintedAt,
  mintedEffects,
  none,
  outstanding,
  presented,
  purge,
  roleOf,
  seat,
} from "./_attach-token-fixtures.ts";
import { transitionAttachToken } from "./attach-token.machine.ts";
import type { AttachTokenEffect, AttachTokenInput, AttachTokenState } from "./attach-token.types.ts";

/** How long after the mint a presentation comes, well inside the lifetime. */
const FIRST_PRESENTATION_DELAY_MS = 5000;
const SECOND_PRESENTATION_DELAY_MS = 6000;

/** A tick long after the token's deadline, to show a used token is not ended by time. */
const LONG_AFTER_DEADLINE_MS = 600_000;

interface Row {
  readonly name: string;
  readonly from: AttachTokenState;
  readonly event: AttachTokenInput;
  readonly to: AttachTokenState;
  readonly effects: readonly AttachTokenEffect[];
}

const rows: readonly Row[] = [
  {
    name: "the host mints a token for a live seat, valid for 60 s",
    from: none,
    event: mintBy(),
    to: outstanding,
    effects: mintedEffects,
  },
  {
    name: "the gym mints the same way",
    from: none,
    event: mintBy({ requester: roleOf("gym") }),
    to: outstanding,
    effects: mintedEffects,
  },
  {
    name: "the orchestrator mints the same way",
    from: none,
    event: mintBy({ requester: roleOf("orchestrator") }),
    to: outstanding,
    effects: mintedEffects,
  },
  {
    name: "a seat mints the same way",
    from: none,
    event: mintBy({ requester: { kind: "seat", seat } }),
    to: outstanding,
    effects: mintedEffects,
  },
  {
    name: "an attach principal cannot mint more capability",
    from: none,
    event: mintBy({ requester: attachPrincipal }),
    to: none,
    effects: [
      {
        kind: "refuseMint",
        refusal: {
          kind: "attachRequester",
          reason: "attach: principal is seat-scoped interactive — attach_token_mint is outside its verb set",
        },
      },
    ],
  },
  {
    name: "a quiesced daemon refuses the mint",
    from: none,
    event: mintBy({ isQuiesced: true }),
    to: none,
    effects: [
      {
        kind: "refuseMint",
        refusal: { kind: "quiesced", reason: "server is quiesced — not accepting new frames" },
      },
    ],
  },
  {
    name: "a seat that is not live refuses the mint",
    from: none,
    event: mintBy({ isSeatLive: false }),
    to: none,
    effects: [
      { kind: "refuseMint", refusal: { kind: "seatNotLive", reason: "no screen for seat: builder-a" } },
    ],
  },
  {
    name: "the quiesce gate is checked before the seat",
    from: none,
    event: mintBy({ isQuiesced: true, isSeatLive: false }),
    to: none,
    effects: [
      {
        kind: "refuseMint",
        refusal: { kind: "quiesced", reason: "server is quiesced — not accepting new frames" },
      },
    ],
  },
  ...breaches.map(
    ({ limit, reason }): Row => ({
      name: `a mint over the ${limit} limit is refused and nothing is issued or journaled`,
      from: none,
      event: mintBy({ breach: { limit, reason } }),
      to: none,
      effects: [{ kind: "refuseMint", refusal: { kind: "limitReached", limit, reason } }],
    }),
  ),
  {
    name: "presenting before expiry authenticates once and purges the token",
    from: outstanding,
    event: { kind: "presented", at: mintedAt + FIRST_PRESENTATION_DELAY_MS },
    to: presented,
    effects: [purge, { kind: "acceptConnection", principal: attachPrincipal }],
  },
  {
    name: "presenting at the expiry instant still authenticates",
    from: outstanding,
    event: { kind: "presented", at: deadlineMs },
    to: presented,
    effects: [purge, { kind: "acceptConnection", principal: attachPrincipal }],
  },
  {
    name: "presenting after expiry is refused and still purges the token",
    from: outstanding,
    event: { kind: "presented", at: deadlineMs + 1 },
    to: expired,
    effects: [purge, { kind: "refuseConnection" }],
  },
  {
    name: "a tick before expiry keeps the token outstanding",
    from: outstanding,
    event: { kind: "tick", now: deadlineMs },
    to: outstanding,
    effects: [],
  },
  {
    name: "a tick once 60 s have passed purges the token",
    from: outstanding,
    event: { kind: "tick", now: deadlineMs + 1 },
    to: expired,
    effects: [purge],
  },
  {
    name: "the seat exiting purges a token never presented",
    from: outstanding,
    event: { kind: "seatExited" },
    to: expired,
    effects: [purge],
  },
  {
    name: "a second presentation of a used token is refused",
    from: presented,
    event: { kind: "presented", at: mintedAt + SECOND_PRESENTATION_DELAY_MS },
    to: presented,
    effects: [{ kind: "refuseConnection" }],
  },
  {
    name: "a tick does not end a connection the token already opened",
    from: presented,
    event: { kind: "tick", now: deadlineMs + LONG_AFTER_DEADLINE_MS },
    to: presented,
    effects: [],
  },
  {
    name: "the seat exiting closes the connection the token opened",
    from: presented,
    event: { kind: "seatExited" },
    to: expired,
    effects: [
      { kind: "closeConnection", principal: attachPrincipal },
      { kind: "releaseSession", principal: attachPrincipal },
    ],
  },
  {
    name: "the connection closing releases the consumed token's session",
    from: presented,
    event: { kind: "connectionClosed" },
    to: expired,
    effects: [{ kind: "releaseSession", principal: attachPrincipal }],
  },
  {
    name: "an expired token presented again is refused",
    from: expired,
    event: { kind: "presented", at: mintedAt },
    to: expired,
    effects: [{ kind: "refuseConnection" }],
  },
  {
    name: "the close of a connection the seat's exit ended changes nothing",
    from: expired,
    event: { kind: "connectionClosed" },
    to: expired,
    effects: [],
  },
  {
    name: "a tick on an expired token changes nothing",
    from: expired,
    event: { kind: "tick", now: deadlineMs + 1 },
    to: expired,
    effects: [],
  },
  {
    name: "the seat exiting after expiry changes nothing",
    from: expired,
    event: { kind: "seatExited" },
    to: expired,
    effects: [],
  },
];

const rejections: readonly { readonly from: AttachTokenState; readonly event: AttachTokenInput }[] = [
  { from: none, event: { kind: "presented", at: mintedAt } },
  { from: none, event: { kind: "tick", now: mintedAt } },
  { from: none, event: { kind: "seatExited" } },
  { from: none, event: { kind: "connectionClosed" } },
  { from: outstanding, event: mintBy() },
  { from: outstanding, event: { kind: "connectionClosed" } },
  { from: presented, event: mintBy() },
  { from: expired, event: mintBy() },
];

describe("attach token machine", () => {
  for (const row of rows) {
    test(`${row.name}`, () => {
      expect(transitionAttachToken(row.from, row.event)).toEqual({ state: row.to, effects: row.effects });
    });
  }

  for (const row of rejections) {
    test(`${row.event.kind} in ${row.from.kind} is rejected and changes nothing`, () => {
      expect(transitionAttachToken(row.from, row.event)).toEqual({
        state: row.from,
        effects: [{ kind: "rejected", event: row.event.kind, state: row.from.kind }],
      });
    });
  }
});
