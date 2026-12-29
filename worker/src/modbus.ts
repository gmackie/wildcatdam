export type Tables = {
  coils: number[];
  discrete_inputs: number[];
  holding_registers: number[];
  input_registers: number[];
};

function word(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] << 8) | bytes[offset + 1];
}

export function exception(fc: number, code: number): Uint8Array {
  return Uint8Array.of(fc | 0x80, code);
}

/** Execute one Modbus PDU. Validate the entire request before changing any point. */
export function execute(tables: Tables, pdu: Uint8Array): Uint8Array {
  const fc = pdu[0];
  const read = fc >= 1 && fc <= 4;
  const multiple = fc === 15 || fc === 16;
  if (!read && !multiple && fc !== 5 && fc !== 6) return exception(fc, 1);
  if (multiple ? pdu.length < 6 : pdu.length !== 5) return exception(fc, 3);

  const start = word(pdu, 1);
  const value = word(pdu, 3);
  if (read) {
    const table = [
      tables.coils, tables.discrete_inputs, tables.holding_registers, tables.input_registers,
    ][fc - 1];
    const bits = fc <= 2;
    const count = value;
    if (!count || count > (bits ? 2000 : 125)) return exception(fc, 3);
    if (start + count > table.length) return exception(fc, 2);

    const size = bits ? Math.ceil(count / 8) : count * 2;
    const reply = new Uint8Array(2 + size);
    reply[0] = fc;
    reply[1] = size;
    for (let i = 0; i < count; i++) {
      const point = table[start + i];
      if (bits) {
        reply[2 + (i >> 3)] |= point << (i % 8);
      } else {
        reply[2 + i * 2] = point >> 8;
        reply[3 + i * 2] = point;
      }
    }
    return reply;
  }

  const bits = fc === 5 || fc === 15;
  const table = bits ? tables.coils : tables.holding_registers;
  if (!multiple) {
    if (bits && value !== 0 && value !== 0xff00) return exception(fc, 3);
    if (start >= table.length) return exception(fc, 2);
    table[start] = bits ? Number(value !== 0) : value;
    return pdu;
  }

  const count = value;
  const size = bits ? Math.ceil(count / 8) : count * 2;
  if (!count || count > (bits ? 1968 : 123) || pdu[5] !== size || pdu.length !== 6 + size) {
    return exception(fc, 3);
  }
  if (start + count > table.length) return exception(fc, 2);
  for (let i = 0; i < count; i++) {
    table[start + i] = bits ? (pdu[6 + (i >> 3)] >> (i % 8)) & 1 : word(pdu, 6 + i * 2);
  }
  return pdu.slice(0, 5);
}

/** TCP can split a header or deliver many requests together. Buffer at most one ADU. */
export async function serveModbus(
  socket: Pick<Socket, "readable" | "writable">,
  handle: (unit: number, pdu: Uint8Array) => Promise<Uint8Array>,
): Promise<void> {
  const frame = new Uint8Array(260);
  let used = 0;
  let needed = 6; // MBAP prefix through the length field
  const writer = socket.writable.getWriter();
  try {
    for await (const chunk of socket.readable) {
      let offset = 0;
      while (offset < chunk.length) {
        const n = Math.min(needed - used, chunk.length - offset);
        frame.set(chunk.subarray(offset, offset + n), used);
        used += n;
        offset += n;
        if (used < needed) continue;
        if (needed === 6) {
          const length = word(frame, 4); // unit ID + PDU
          if (word(frame, 2) !== 0 || length < 2 || length > 254) return;
          needed += length;
          continue;
        }

        const pdu = await handle(frame[6], frame.slice(7, needed));
        const reply = new Uint8Array(7 + pdu.length);
        reply.set(frame.subarray(0, 7));
        reply[5] = 1 + pdu.length; // maximum 254, high byte remains zero
        reply.set(pdu, 7);
        await writer.write(reply);
        used = 0;
        needed = 6;
      }
    }
  } finally {
    writer.releaseLock();
  }
}
