import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { Principal } from "#kernel/principal.ts";
import type { TokenRepository } from "./token.repository.ts";

const builder = seatNamed("builder-a");
const other = seatNamed("builder-b");
const host: Principal = { kind: "host" };
const builderSeat: Principal = { kind: "seat", seat: builder };
const otherSeat: Principal = { kind: "seat", seat: other };
const builderAttach: Principal = { kind: "attach", seat: builder, mintId: "0000000000000001" };
const otherAttach: Principal = { kind: "attach", seat: other, mintId: "0000000000000002" };

/** What every `TokenRepository` adapter must do. `create` returns a fresh, empty repository. */
export function describeTokenRepository(create: () => TokenRepository): void {
  describe("TokenRepository contract", () => {
    test("an attach grant is consumed once", () => {
      const tokens = create();
      tokens.issue("attach-token", builderAttach);
      expect(tokens.consume("never-issued")).toBeUndefined();
      expect(tokens.resolve("attach-token")).toEqual(builderAttach);
      expect(tokens.consume("attach-token")).toEqual(builderAttach);
      expect(tokens.consume("attach-token")).toBeUndefined();
      expect(tokens.resolve("attach-token")).toBeUndefined();
    });

    test("rotating a seat grant keeps attaches usable until revocation and leaves peers and host alone", () => {
      const tokens = create();
      tokens.issue("host-token", host);
      tokens.issue("first", builderSeat);
      tokens.issue("attach-token", builderAttach);
      tokens.issue("other-seat-token", otherSeat);
      tokens.issue("other-attach-token", otherAttach);
      expect(tokens.resolve("")).toBeUndefined();
      expect(tokens.resolve("unknown")).toBeUndefined();
      expect(tokens.resolve("first")).toEqual(builderSeat);
      tokens.issue("seat-token", builderSeat);
      expect(tokens.resolve("first")).toBeUndefined();
      expect(tokens.resolve("seat-token")).toEqual(builderSeat);
      expect(tokens.resolve("attach-token")).toEqual(builderAttach);
      expect(tokens.resolve("host-token")).toEqual(host);

      expect(new Set(tokens.revokeSeat(builder))).toEqual(new Set<Principal>([builderSeat, builderAttach]));
      expect(tokens.revokeSeat(builder)).toEqual([]);
      tokens.issue("next", builderSeat);
      expect(tokens.resolve("seat-token")).toBeUndefined();
      expect(tokens.resolve("attach-token")).toBeUndefined();
      expect(tokens.resolve("next")).toEqual(builderSeat);
      expect(tokens.resolve("host-token")).toEqual(host);
      expect(tokens.resolve("other-seat-token")).toEqual(otherSeat);
      expect(tokens.resolve("other-attach-token")).toEqual(otherAttach);
    });
  });
}
