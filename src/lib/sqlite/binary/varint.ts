export let lastVarintLen = 0;

/**
 * Fast zero-allocation varint reader; stores byte length in `lastVarintLen`.
 */
export function readVarintFast(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset];
  if (b0 < 0x80) {
    lastVarintLen = 1;
    return b0;
  }
  const b1 = bytes[offset + 1];
  if (b1 < 0x80) {
    lastVarintLen = 2;
    return ((b0 & 0x7f) << 7) | b1;
  }
  const b2 = bytes[offset + 2];
  if (b2 < 0x80) {
    lastVarintLen = 3;
    return ((b0 & 0x7f) << 14) | ((b1 & 0x7f) << 7) | b2;
  }
  const b3 = bytes[offset + 3];
  if (b3 < 0x80) {
    lastVarintLen = 4;
    return ((b0 & 0x7f) << 21) | ((b1 & 0x7f) << 14) | ((b2 & 0x7f) << 7) | b3;
  }
  let result = 0n;
  for (let i = 0; i < 9; i++) {
    const byte = bytes[offset + i];
    if (i === 8) {
      result = (result << 8n) | BigInt(byte);
      lastVarintLen = 9;
      return Number(result);
    }
    result = (result << 7n) | BigInt(byte & 0x7f);
    if ((byte & 0x80) === 0) {
      lastVarintLen = i + 1;
      return Number(result);
    }
  }
  lastVarintLen = 9;
  return Number(result);
}

/**
 * Reads a SQLite big-endian variable-length integer (1 to 9 bytes).
 * Returns [value, bytesConsumed].
 */
export function readVarint(
  bytes: Uint8Array,
  offset: number,
): [number, number] {
  const val = readVarintFast(bytes, offset);
  return [val, lastVarintLen];
}

export function readSignedIntBE(
  bytes: Uint8Array,
  view: DataView,
  offset: number,
  length: number,
): number {
  switch (length) {
    case 1:
      return (bytes[offset] << 24) >> 24;
    case 2:
      return (((bytes[offset] << 8) | bytes[offset + 1]) << 16) >> 16;
    case 3:
      return (
        (((bytes[offset] << 16) |
          (bytes[offset + 1] << 8) |
          bytes[offset + 2]) <<
          8) >>
        8
      );
    case 4:
      return (
        (bytes[offset] << 24) |
        (bytes[offset + 1] << 16) |
        (bytes[offset + 2] << 8) |
        bytes[offset + 3]
      );
    case 6: {
      const hi = (((bytes[offset] << 8) | bytes[offset + 1]) << 16) >> 16;
      const lo =
        ((bytes[offset + 2] << 24) >>> 0) +
        ((bytes[offset + 3] << 16) |
          (bytes[offset + 4] << 8) |
          bytes[offset + 5]);
      return hi * 4294967296 + lo;
    }
    case 8:
      return Number(view.getBigInt64(offset, false));
    default: {
      let value = 0n;
      for (let i = 0; i < length; i++) {
        value = (value << 8n) | BigInt(bytes[offset + i]);
      }
      const bits = BigInt(length * 8);
      const signBit = 1n << (bits - 1n);
      if (value >= signBit) value -= 1n << bits;
      return Number(value);
    }
  }
}

/**
 * Encodes a non-negative integer as a SQLite big-endian varint (1 to 9 bytes).
 */
export function encodeVarint(value: number): Uint8Array {
  let v = BigInt(Math.trunc(value));
  if (v < 0n) {
    v = BigInt.asUintN(64, v);
  }

  if (v <= 0x7fn) {
    return new Uint8Array([Number(v)]);
  }

  if (v > 0x00ffffffffffffffn) {
    const out = new Uint8Array(9);
    out[8] = Number(v & 0xffn);
    v >>= 8n;
    for (let i = 7; i >= 0; i--) {
      out[i] = Number((v & 0x7fn) | 0x80n);
      v >>= 7n;
    }
    return out;
  }

  const bytes: number[] = [];
  bytes.push(Number(v & 0x7fn));
  v >>= 7n;
  while (v > 0n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.reverse();
  return new Uint8Array(bytes);
}

export function writeSignedIntBE(val: bigint, byteLen: number): Uint8Array {
  const out = new Uint8Array(byteLen);
  let v = val;
  for (let i = byteLen - 1; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}
