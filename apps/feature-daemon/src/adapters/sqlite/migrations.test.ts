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

/** How many migrations databases in use may have been made with, and the checksum of those. */
const SHIPPED = 35;
const SHIPPED_CRC32 = 1_993_118_609;

/* A database counts the migrations it had. With one of those edited or moved, it lacks what the daemon asks of it. */
test("the shipped migrations are as they were, each in its place", () => {
  expect(Bun.hash.crc32(SEATD_MIGRATIONS.slice(0, SHIPPED).join(";"))).toBe(SHIPPED_CRC32);
});
