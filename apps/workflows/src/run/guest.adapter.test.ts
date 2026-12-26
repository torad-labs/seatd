import { expect, test } from "bun:test";
import { ECHO } from "./_guest.ts";
import { prepareGuest } from "./guest.adapter.ts";

const IDENTITY = ECHO.toHex();
const CODE = "0a0601040020000b";
const FUNCTIONS = "03020100";
const HEX_RADIX = 16;
const TWO_BYTE_CHARS_AFTER_BOM_AND_ASCII = 2046;
const OVERSIZED_MODULE_BYTES = 32_769;

function pin(hex: string): Parameters<typeof prepareGuest>[0] {
  const digest = Bun.CryptoHasher.hash("sha256", Uint8Array.fromHex(hex), "hex");
  return { provider: "wasm-v1", hex, digest };
}

// These small fixture payloads all fit in one unsigned LEB byte.
function sized(hex: string): string {
  return (hex.length / 2).toString(HEX_RADIX).padStart(2, "0") + hex;
}

function program(instructions: string, locals = "00"): string {
  const body = sized(`${locals}${instructions}0b`);
  return IDENTITY.replace(CODE, `0a${sized(`01${body}`)}`);
}

function letters(mask: string): string {
  // For each ASCII letter set or clear its case bit. The index is local 1.
  const loop = [
    "02400340", // block, loop
    "200120004f0d01", // leave block when index >= length
    "200120012d0000", // address, load8_u
    mask,
    "3a0000", // store8
    "200141016a2101", // index++
    "0c000b0b2000", // repeat; return length
  ];
  return program(loop.join(""), "01017f");
}

test("the pinned code determines the transformation", () => {
  expect(prepareGuest(pin(letters("415f71"))).transform("MiXeD")).toBe("MIXED");
  expect(prepareGuest(pin(letters("412072"))).transform("MiXeD")).toBe("mixed");
});

test("one request gets one private page, with byte-exact UTF-8 at the boundary", () => {
  const guest = prepareGuest(pin(IDENTITY));
  const subject = `\uFEFFa${"é".repeat(TWO_BYTE_CHARS_AFTER_BOM_AND_ASCII)}`;
  expect(guest.transform(subject)).toBe(subject);
  expect(() => guest.transform("second")).toThrow("consumed");
  expect(() => prepareGuest(pin(IDENTITY)).transform(`${subject}a`)).toThrow("subject");
  expect(prepareGuest(pin(program("4101"))).transform("")).toBe("\u0000");
});

test("bad pins and malformed binaries fail before a request is delivered", () => {
  const original = pin(IDENTITY);
  expect(() => prepareGuest({ ...original, hex: program("4100") })).toThrow("digest");
  expect(() => prepareGuest({ ...original, hex: IDENTITY.toUpperCase() })).toThrow("pin");
  expect(() => prepareGuest({ ...original, hex: "00".repeat(OVERSIZED_MODULE_BYTES) })).toThrow("pin");
  expect(() => prepareGuest({ ...original, hex: `${IDENTITY}0` })).toThrow();
  expect(() => prepareGuest(pin(IDENTITY.slice(0, -2)))).toThrow();
});

function nameHex(name: string): string {
  return sized(new TextEncoder().encode(name).toHex());
}

const MEMORY_IMPORT = `${nameHex("seatd")}${nameHex("memory")}02`;
const MEMORY = `${MEMORY_IMPORT}010101`;
const EXPORT = `${nameHex("transform")}0000`;

function capability(namespace: string, name: string): string {
  const entry = `${nameHex(namespace)}${nameHex(name)}0000`;
  const imports = sized(`02${MEMORY}${entry}`);
  return IDENTITY.replace(`021201${MEMORY}`, `02${imports}`).replace(EXPORT, `${nameHex("transform")}0001`);
}

test.each([
  ["wasi_snapshot_preview1", "path_open"],
  ["wasi_snapshot_preview1", "environ_get"],
  ["wasi_snapshot_preview1", "sock_accept"],
  ["env", "read_hidden_file"],
  ["seatd", "credentials"],
])("cannot import %s.%s alongside the page", (namespace, name) => {
  const hex = capability(namespace, name);
  expect(WebAssembly.validate(Uint8Array.fromHex(hex))).toBe(true);
  expect(() => prepareGuest(pin(hex))).toThrow("only seatd.memory");
});

const start = IDENTITY.replace("01060160017f017f", "01090260017f017f600000")
  .replace(FUNCTIONS, "0303020001")
  .replace(CODE, "0801010a0902040020000b02000b");

test("a trapping start is rejected before instantiation", () => {
  const trapping = start.replace("0a0902", "0a0a02").replace("0b02000b", "0b0300000b");
  expect(WebAssembly.validate(Uint8Array.fromHex(trapping))).toBe(true);
  expect(() => prepareGuest(pin(trapping))).toThrow("unexpected start");
});

test.each([
  ["start", start],
  ["table", IDENTITY.replace(FUNCTIONS, `${FUNCTIONS}040401700000`)],
  ["private memory", IDENTITY.replace(`021201${MEMORY}${FUNCTIONS}`, `${FUNCTIONS}050401010101`)],
  ["unbounded memory", IDENTITY.replace(`021201${MEMORY}`, `021101${MEMORY_IMPORT}0001`)],
  ["growable memory", IDENTITY.replace("02010101", "02010102")],
  ["wrong namespace", IDENTITY.replace("7365617464", "7365617478")],
  ["extra export", IDENTITY.replace(`070d01${EXPORT}`, `071102${EXPORT}016d0200`)],
  ["i64 signature", IDENTITY.replace("60017f017f", "60017e017e")],
  ["wrong result type", program("4200").replace("60017f017f", "60017f017e")],
])("rejects a valid module with %s at preparation", (_label, hex) => {
  expect(WebAssembly.validate(Uint8Array.fromHex(hex))).toBe(true);
  expect(() => prepareGuest(pin(hex))).toThrow();
});

test("memory growth fails and a failed request cannot use the guest again", () => {
  // memory.grow 1 returns -1 on failure, the previous size on success.
  const guest = prepareGuest(pin(program("41014000")));
  expect(() => guest.transform("a")).toThrow("result length");
  expect(() => guest.transform("b")).toThrow("consumed");
});

test("traps, oversized results and split UTF-8 never produce a substitute artifact", () => {
  expect(() => prepareGuest(pin(program("00"))).transform("a")).toThrow();
  expect(() => prepareGuest(pin(program("418120"))).transform("a")).toThrow("result length");
  expect(() => prepareGuest(pin(program("4101"))).transform("é")).toThrow();
});
