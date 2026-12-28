import assert from "node:assert/strict";
import { test } from "node:test";
import { fingerprint, open, seal } from "../src/share.ts";
import type { Saved } from "../src/sessions.ts";

const secret = () => crypto.getRandomValues(new Uint8Array(32));
const saved = {
  pins: ["n"],
  state: {
    tables: { coils: [1], discrete_inputs: [0], holding_registers: [65535], input_registers: [] },
    memory: { heat: 0.5 }, ticks: 3, paused: true, lastTick: 1, history: [12, 13],
    plc: Uint8Array.from({ length: 16384 }, (_, i) => i % 251), plcInputs: new Uint8Array(4096),
    forces: [{ name: "n", value: "18446744073709551615", address: 8192, bytes: new Uint8Array(8).fill(255), pending: false }],
    stop: {
      position: 2, remaining: 4000, context: new Uint8Array([1, 2]), plc: new Uint8Array([3]),
      plcInputs: new Uint8Array([4]), sampled: new Uint8Array(),
    },
  },
} satisfies Saved;

test("a sealed checkpoint restores exact memory in the same lab", async () => {
  const key = secret(), scenario = await fingerprint("program");
  const first = await seal(key, scenario, saved);
  assert.deepEqual(await open(key, scenario, first), saved);
  assert.notEqual(await seal(key, scenario, saved), first);
});

test("a checkpoint cannot be opened by another lab, relabeled or edited", async () => {
  const key = secret(), scenario = await fingerprint("program");
  const sealed = await seal(key, scenario, saved);
  assert.equal(await open(secret(), scenario, sealed), undefined);
  assert.equal(await open(key, await fingerprint("other program"), sealed), undefined);
  const bytes = Buffer.from(sealed, "base64");
  for (const i of [0, 12, bytes.length - 1]) {
    const changed = Buffer.from(bytes);
    changed[i] ^= 1;
    assert.equal(await open(key, scenario, changed.toString("base64")), undefined);
  }
  for (const text of ["", "AAAA", "not base64!", sealed.slice(0, -4)]) {
    assert.equal(await open(key, scenario, text), undefined);
  }
});
