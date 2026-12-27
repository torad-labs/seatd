const MODULE_LIMIT = 32_768;
const TEXT_LIMIT = 4096;
const IGNORE_BOM = "ignoreBOM";
const HEX = /^[0-9a-f]+$/u;
const HEADER_BYTES = 8;
const CONTINUATION = 128;
const IMPORTS = 2;
const TABLES = 4;
const MEMORIES = 5;
const START = 8;
const MEMORY_WITH_MAXIMUM = 1;

interface Pin {
  readonly provider: "wasm-v1";
  readonly hex: string;
  readonly digest: string;
}

function pinnedBytes({ provider, hex, digest }: Pin): Uint8Array<ArrayBuffer> {
  if (provider !== "wasm-v1" || typeof hex !== "string" || hex.length > MODULE_LIMIT * 2 || !HEX.test(hex)) {
    throw new Error("invalid confined module pin");
  }
  const bytes = Uint8Array.fromHex(hex);
  if (Bun.CryptoHasher.hash("sha256", bytes, "hex") !== digest) {
    throw new Error("confined module digest mismatch");
  }
  return bytes;
}

// Only walk a module already validated by the engine. Reflection omits memory
// limits, private tables and memories, and whether instantiation will run code.
class Sections {
  readonly #view: DataView;
  #offset = HEADER_BYTES;

  constructor(bytes: Uint8Array<ArrayBuffer>) {
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  }

  #byte(): number {
    const value = this.#view.getUint8(this.#offset);
    this.#offset += 1;
    return value;
  }

  #uint(): number {
    let value = 0;
    let scale = 1;
    let byte: number;
    do {
      byte = this.#byte();
      value += (byte % CONTINUATION) * scale;
      scale *= CONTINUATION;
    } while (byte >= CONTINUATION);
    return value;
  }

  #skipName(): void {
    const length = this.#uint();
    this.#offset += length;
  }

  #memory(end: number): void {
    if (this.#uint() !== 1) {
      throw new Error("expected a single import");
    }
    this.#skipName();
    this.#skipName();
    this.#byte(); // Kind and both names checked by reflection.
    const fixed = this.#byte() === MEMORY_WITH_MAXIMUM && this.#uint() === 1 && this.#uint() === 1;
    if (!fixed || this.#offset !== end) {
      throw new Error("expected one fixed, unshared page");
    }
  }

  verify(): void {
    while (this.#offset < this.#view.byteLength) {
      const id = this.#byte();
      const length = this.#uint();
      const end = this.#offset + length;
      if (id === START || ((id === TABLES || id === MEMORIES) && this.#uint() !== 0)) {
        throw new Error("unexpected start, table or private memory");
      }
      if (id === IMPORTS) {
        this.#memory(end);
      }
      this.#offset = end;
    }
  }
}

function verify(compiled: WebAssembly.Module): void {
  const imports = WebAssembly.Module.imports(compiled);
  const [input] = imports;
  const page = input?.kind === "memory" && input.module === "seatd" && input.name === "memory";
  if (imports.length !== 1 || !page) {
    throw new Error("only seatd.memory is available");
  }
  const exports = WebAssembly.Module.exports(compiled);
  const [output] = exports;
  if (exports.length !== 1 || output?.kind !== "function" || output.name !== "transform") {
    throw new Error("expected only a transform function");
  }
}

// (import "" "transform" (func (param i32) (result i32)))
// Core linking checks the actual Wasm signature without invoking the guest.
// JS arity alone would miss wrong parameter types and the return type.
function linkContract(instance: WebAssembly.Instance): WebAssembly.Instance {
  const contract = new WebAssembly.Module(
    Uint8Array.fromHex("0061736d0100000001060160017f017f020e0100097472616e73666f726d0000"),
  );
  return new WebAssembly.Instance(contract, { "": instance.exports });
}

/**
 * Optional pure data-transform helper (`transform.wasm` / `wasm-v1`): 64 KiB single-page Core WebAssembly
 * pure string function with zero WASI, filesystem, process, or network imports.
 * Not a K3 OS process confinement boundary; use `confined-os.adapter.ts` for real K3 OS workloads.
 */
export function prepareGuest(pin: Pin): { transform(subject: string): string } {
  const bytes = pinnedBytes(pin);
  const compiled = new WebAssembly.Module(bytes);
  verify(compiled);
  new Sections(bytes).verify();
  const memory = new WebAssembly.Memory({ initial: 1, maximum: 1 });
  const instance = new WebAssembly.Instance(compiled, { seatd: { memory } });
  linkContract(instance);
  const { transform } = instance.exports;
  if (typeof transform !== "function") {
    throw new Error("missing transform");
  }
  let used = false;
  return {
    transform(subject: string): string {
      if (used) {
        throw new Error("guest already consumed");
      }
      used = true;
      const input = new TextEncoder().encode(subject);
      if (input.length > TEXT_LIMIT || !subject.isWellFormed()) {
        throw new Error("invalid guest subject");
      }
      new Uint8Array(memory.buffer).set(input);
      const length: number = transform(input.length);
      if (length < 0 || length > TEXT_LIMIT) {
        throw new Error("invalid guest result length");
      }
      const result = new Uint8Array(memory.buffer, 0, length);
      return new TextDecoder("utf-8", { fatal: true, [IGNORE_BOM]: true }).decode(result);
    },
  };
}
