import { describe, expect, test } from "bun:test";
import { DATABASE_SCHEMA } from "@seatd/protocol/database-schema";
import { SEATD_MIGRATIONS } from "./migrations.ts";

/*
 * The schema this build names to `seatd version --json` and `seatd upgrade` is the one its daemon migrates seatd.db
 * to. A migration added without raising DATABASE_SCHEMA would let `seatd upgrade` put an older build back over a
 * database it cannot open.
 */

describe("the schema a build names", () => {
  test("is the number of migrations the daemon applies", () => {
    expect(SEATD_MIGRATIONS).toHaveLength(DATABASE_SCHEMA);
  });
});
