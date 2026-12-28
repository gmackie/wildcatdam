import assert from "node:assert/strict";
import test from "node:test";
import { execute, serveModbus, type Tables } from "../src/modbus.ts";

function device(): Tables {
  return {
    coils: Array(12).fill(0),
    discrete_inputs: [0, 1, 1, 0, 1],
    holding_registers: [23, 45, 67],
    input_registers: [0, 0xabcd, 65535],
  };
}

test("binary points pack low bit first, starting at the requested address", () => {
  const tables = device();
  const send = (...pdu: number[]) => [...execute(tables, Uint8Array.from(pdu))];
  assert.deepEqual(send(2, 0, 1, 0, 4), [2, 1, 11]);
  assert.deepEqual(send(15, 0, 1, 0, 10, 2, 0x81, 0xfd), [15, 0, 1, 0, 10]);
  assert.deepEqual(tables.coils, [0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 0, 0]);
  assert.deepEqual(send(5, 0, 1, 0, 0), [5, 0, 1, 0, 0]);
  assert.deepEqual(send(5, 0, 2, 255, 0), [5, 0, 2, 255, 0]);
  assert.deepEqual(send(1, 0, 1, 0, 10), [1, 2, 0x82, 1]);
});

test("registers use big-endian values and writes affect only holding registers", () => {
  const tables = device();
  const send = (...pdu: number[]) => [...execute(tables, Uint8Array.from(pdu))];
  assert.deepEqual(send(6, 0, 0, 1, 0), [6, 0, 0, 1, 0]);
  assert.deepEqual(send(16, 0, 1, 0, 2, 4, 0, 1, 255, 254), [16, 0, 1, 0, 2]);
  assert.deepEqual(tables.holding_registers, [256, 1, 65534]);
  assert.deepEqual(send(3, 0, 0, 0, 3), [3, 6, 1, 0, 0, 1, 255, 254]);
  assert.deepEqual(send(4, 0, 1, 0, 2), [4, 4, 0xab, 0xcd, 255, 255]);
});

test("invalid requests return the appropriate exception and leave all points intact", () => {
  const tables = device();
  const invalid = (code: number, ...pdu: number[]) => {
    const reply = execute(tables, Uint8Array.from(pdu));
    assert.deepEqual([...reply], [0x80 | pdu[0], code]);
    assert.deepEqual(tables, device());
  };
  invalid(1, 99);
  invalid(2, 1, 0, 11, 0, 2);
  invalid(2, 6, 0, 3, 0, 1);
  invalid(2, 16, 0, 2, 0, 2, 4, 1, 2, 3, 4);
  invalid(2, 15, 0, 11, 0, 2, 1, 3);
  invalid(3, 1, 0, 0, 0, 0);
  invalid(3, 2, 0, 0, 7, 209);
  invalid(3, 3, 0, 0, 0, 126);
  invalid(3, 4, 0, 0, 0);
  invalid(3, 5, 0, 0, 0, 1);
  invalid(3, 6, 0, 0, 0, 1, 2);
  invalid(3, 15, 0, 0, 0, 9, 1, 3);
  invalid(3, 16, 0, 0, 0, 2, 4, 0, 1);
  invalid(3, 16, 0, 0, 0, 1, 2, 0, 1, 2, 3);
  invalid(3, 15, 0, 0, 7, 177, 247, ...Array(247).fill(0));
  invalid(3, 16, 0, 0, 0, 124, 248, ...Array(248).fill(0));
});

async function serve(...chunks: number[][]) {
  const replies: number[][] = [];
  const units: number[] = [];
  const tables = device();
  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(Uint8Array.from(chunk));
      controller.close();
    },
  });
  const writable = new WritableStream<Uint8Array>({
    write(chunk) { replies.push([...chunk]); },
  });
  await serveModbus({ readable, writable }, async (unit, pdu) => {
    units.push(unit);
    return execute(tables, pdu);
  });
  assert.equal(readable.locked, false);
  assert.equal(writable.locked, false);
  return { units, replies };
}

test("fragmented and pipelined ADUs preserve transaction IDs, unit IDs and order", async () => {
  const write = [18, 52, 0, 0, 0, 6, 1, 6, 0, 0, 3, 4];
  const read = [18, 53, 0, 0, 0, 6, 1, 3, 0, 0, 0, 1];
  const other = [255, 255, 0, 0, 0, 2, 7, 99];
  const stream = [...write, ...read, ...other];
  const expected = {
    units: [1, 1, 7],
    replies: [write, [18, 53, 0, 0, 0, 5, 1, 3, 2, 3, 4], [255, 255, 0, 0, 0, 3, 7, 227, 1]],
  };
  assert.deepEqual(await serve(stream), expected);
  assert.deepEqual(await serve(...stream.map(byte => [byte])), expected);
  assert.deepEqual(await serve(stream.slice(0, 9), stream.slice(9)), expected);
});

test("invalid protocol IDs, impossible lengths and truncated ADUs never reach the device", async () => {
  for (const header of [[0, 1, 0, 2], [0, 0, 0, 0], [0, 0, 0, 1], [0, 0, 0, 255]]) {
    assert.deepEqual(await serve([0, 1, ...header, ...Array(255).fill(1)]), { units: [], replies: [] });
  }
  assert.deepEqual(await serve([0, 1, 0, 0, 0, 6, 1, 3]), { units: [], replies: [] });
});

test("a maximum-size ADU can be followed by another request in the same chunk", async () => {
  const max = [0, 1, 0, 0, 0, 254, 2, 99, ...Array(252).fill(0)];
  const read = [0, 2, 0, 0, 0, 6, 2, 3, 0, 1, 0, 1];
  assert.deepEqual(await serve([...max, ...read]), {
    units: [2, 2],
    replies: [[0, 1, 0, 0, 0, 3, 2, 227, 1], [0, 2, 0, 0, 0, 5, 2, 3, 2, 0, 45]],
  });
});
