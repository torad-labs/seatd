const SPACE = /\s+/u;
const REGISTERS = /^0x[0-9a-f]{1,16}$/u;
const POLL_WAIT = /^poll_schedule_timeout(?:\.(?:constprop|isra)\.[0-9]+)?$/u;
const ABI_HEADER_BYTES = 64;
const ELF_MAGIC = new TextEncoder().encode("\x7fELF");
const ELF_CLASS_OFFSET = 4;
const ELF_DATA_OFFSET = 5;
const ELF_MACHINE_OFFSET = 18;
const BYTE_BASE = 256;
const NATIVE_CLASS = 2;
const MACHINES: Readonly<Record<string, number>> = { x64: 62, arm64: 183 };
const READV_X64 = 19;
const SELECT_X64 = 23;
const PSELECT_X64 = 270;
const READ_ARM64 = 63;
const READV_ARM64 = 65;
const PSELECT_ARM64 = 72;
const SYSCALLS: Readonly<
  Record<
    string,
    {
      readonly reads: readonly number[];
      readonly selects: readonly number[];
      readonly poll: number;
      readonly ppoll: number;
    }
  >
> = {
  x64: { reads: [0, READV_X64], selects: [SELECT_X64, PSELECT_X64], poll: 7, ppoll: 271 },
  arm64: { reads: [READ_ARM64, READV_ARM64], selects: [PSELECT_ARM64], poll: -1, ppoll: 73 },
};
const MAX_FDS = 1024;
const REGISTER_FIELDS = 9;
const ARGUMENT_END = 7;
const WORD_BITS = 64;
const WORD_BYTES = 8;
const BYTE_BITS = 8;
const WRITE_SET = 2;
const EXCEPTION_SET = 3;
const SELECT_TIMEOUT = 4;
const POLL_TIMEOUT = 2;
const POLL_EVENTS_OFFSET = 4;
const POLL_RETURNED_OFFSET = 6;
const INFINITE_INT = 0xffffffffn;
const INFINITE_LONG = 0xffffffffffffffffn;

interface Interest {
  readonly fd: number | undefined;
  readonly memory:
    | {
        readonly pointer: number;
        readonly length: number;
        readonly format: "select" | "poll";
        readonly limit: number;
      }
    | undefined;
}

function pointerOf(register: bigint | undefined): number | undefined {
  if (register === undefined || register <= 0n || register > BigInt(Number.MAX_SAFE_INTEGER - MAX_FDS)) {
    return undefined;
  }
  return Number(register);
}

function selectInterest(registers: readonly bigint[]): Interest | undefined {
  const [count, address] = registers;
  const pointer = pointerOf(address);
  if (
    count === undefined ||
    count < 1n ||
    count > BigInt(MAX_FDS) ||
    pointer === undefined ||
    registers[WRITE_SET] !== 0n ||
    registers[EXCEPTION_SET] !== 0n ||
    registers[SELECT_TIMEOUT] !== 0n
  ) {
    return undefined;
  }
  return {
    fd: undefined,
    memory: {
      pointer,
      length: Math.ceil(Number(count) / WORD_BITS) * WORD_BYTES,
      format: "select",
      limit: Number(count),
    },
  };
}

function pollInterest(registers: readonly bigint[]): Interest | undefined {
  const [address, count] = registers;
  const pointer = pointerOf(address);
  if (pointer === undefined || count !== 1n) {
    return undefined;
  }
  return { fd: undefined, memory: { pointer, length: WORD_BYTES, format: "poll", limit: MAX_FDS + 1 } };
}

function readInterest(registers: readonly bigint[]): Interest | undefined {
  const [fd] = registers;
  if (fd !== undefined && fd >= 0n && fd <= BigInt(MAX_FDS)) {
    return { fd: Number(fd), memory: undefined };
  }
  return undefined;
}

function pollFd(memory: Uint8Array): number | undefined {
  const view = new DataView(memory.buffer, memory.byteOffset, memory.byteLength);
  const fd = view.getInt32(0, true);
  if (
    fd >= 0 &&
    fd <= MAX_FDS &&
    view.getInt16(POLL_EVENTS_OFFSET, true) === 1 &&
    view.getInt16(POLL_RETURNED_OFFSET, true) === 0
  ) {
    return fd;
  }
  return undefined;
}

function selectedFd(memory: Uint8Array): number | undefined {
  let selected: number | undefined;
  for (let index = 0; index < memory.length * BYTE_BITS; index += 1) {
    const byte = memory[Math.floor(index / BYTE_BITS)] ?? 0;
    if (Math.floor(byte / 2 ** (index % BYTE_BITS)) % 2 === 1) {
      if (selected !== undefined) {
        return undefined;
      }
      selected = index;
    }
  }
  return selected;
}

export type InputInterest = Interest;

export function hasNativeAbi(header: Uint8Array, arch: string): boolean {
  if (header.length < ABI_HEADER_BYTES) {
    return false;
  }
  const machine = (header[ELF_MACHINE_OFFSET] ?? 0) + (header[ELF_MACHINE_OFFSET + 1] ?? 0) * BYTE_BASE;
  return (
    ELF_MAGIC.every((byte: number, index: number) => header[index] === byte) &&
    header[ELF_CLASS_OFFSET] === NATIVE_CLASS &&
    header[ELF_DATA_OFFSET] === 1 &&
    machine === MACHINES[arch]
  );
}

/** Native Linux ABI only. Hidden/finite/mixed interests are deliberately unsupported. */
export function inputInterest(
  syscall: string,
  options: { readonly channel: string; readonly arch: string },
): Interest | undefined {
  const { channel, arch } = options;
  const fields = syscall.trim().split(SPACE);
  const numbers = SYSCALLS[arch];
  if (
    numbers === undefined ||
    fields.length !== REGISTER_FIELDS ||
    fields.slice(1).some((field: string) => !REGISTERS.test(field))
  ) {
    return undefined;
  }
  const [call] = fields;
  const number = Number(call);
  const registers = fields.slice(1, ARGUMENT_END).map((field: string) => BigInt(field));
  if (numbers.reads.includes(number) && (channel === "n_tty_read" || channel === "wait_woken")) {
    return readInterest(registers);
  }
  if (channel !== "do_select" && channel !== "do_sys_poll" && !POLL_WAIT.test(channel)) {
    return undefined;
  }
  if (numbers.selects.includes(number)) {
    return selectInterest(registers);
  }
  const timeout = registers[POLL_TIMEOUT];
  if (
    (number >= 0 && number === numbers.poll && (timeout === INFINITE_INT || timeout === INFINITE_LONG)) ||
    (number === numbers.ppoll && timeout === 0n)
  ) {
    return pollInterest(registers);
  }
  return undefined;
}

export function interestedFd(interest: Interest, memory: Uint8Array): number | undefined {
  if (interest.memory === undefined) {
    return interest.fd;
  }
  if (memory.length !== interest.memory.length) {
    return undefined;
  }
  if (interest.memory.format === "poll") {
    return pollFd(memory);
  }
  const selected = selectedFd(memory);
  if (selected !== undefined && selected < interest.memory.limit) {
    return selected;
  }
  return undefined;
}

/** The calls that read one descriptor, on this architecture: what a process blocked reading its terminal is in. */
export function readSyscallsOf(arch: string): readonly number[] {
  return SYSCALLS[arch]?.reads ?? [];
}
