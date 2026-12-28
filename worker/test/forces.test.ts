import assert from "node:assert/strict";
import test from "node:test";
import { compileToBinary } from "../vendor/zplc/compiler.js";
import { createWatch } from "../src/debug.ts";

function compile(source: string) {
  const { debugMap } = compileToBinary(source, { generateDebugMap: true });
  return createWatch(debugMap, source);
}

test("packed forces identify a single bit and a logical address", () => {
  const watch = compile(`PROGRAM Main
VAR
  door AT %IX0.1 : BOOL;
  motor AT %QX1.5 : BOOL;
  latch AT %MX20.7 : BOOL;
  target AT %IW3 : UINT;
END_VAR
END_PROGRAM`);
  assert.deepEqual(watch.forceable, ["door", "motor", "latch", "target"]);
  assert.deepEqual(watch.encode("door", true), {
    name: "door", value: true, address: 0, bytes: Uint8Array.of(1), bit: 1,
  });
  assert.deepEqual(watch.encode("motor", false), {
    name: "motor", value: false, address: 0x1001, bytes: Uint8Array.of(0), bit: 5,
  });
  assert.deepEqual(watch.encode("latch", true), {
    name: "latch", value: true, address: 0x2014, bytes: Uint8Array.of(1), bit: 7,
  });
  assert.deepEqual(watch.encode("target", "513"), {
    name: "target", value: 513, address: 6, bytes: Uint8Array.of(1, 2),
  });
  for (const invalid of [1, "false", null, [], {}]) assert.throws(() => watch.encode("door", invalid));
});

test("typed force bytes round trip through ZPLC's variable layouts", () => {
  const watch = compile(`TYPE Mode : (Idle, Active := 8); END_TYPE
TYPE Reading : STRUCT ok : BOOL; count : INT; END_STRUCT END_TYPE
PROGRAM Main
VAR RETAIN scans : DINT; END_VAR
VAR
  tim : TON; countUp : CTU; probe : Reading; samples : ARRAY[-1..0, 2..3] OF INT; modeValue : Mode;
  narrow : SINT; unsigned : USINT; mask : BYTE; bits : WORD; flags : DWORD; longBits : LWORD;
  rate : REAL; precise : LREAL; huge : LINT; positive : ULINT; total : UDINT;
END_VAR
END_PROGRAM`);
  const values = {
    scans: -2147483648, "tim.ET": 4294967295, "tim.Q": true, "countUp.CV": -5, "probe.ok": true,
    "probe.count": -32768, "samples[0,3]": 32767, modeValue: "Active", narrow: -128, unsigned: 255,
    mask: 235, bits: 65535, flags: 4294967295, longBits: "9223372036854775808", rate: Math.fround(0.1),
    precise: -1.5e125, huge: "-9223372036854775808", positive: "18446744073709551615", total: 4294967295,
  };
  const plc = new Uint8Array(0x4000);
  for (const [name, expected] of Object.entries(values)) {
    const input = name === "modeValue" ? "active" : name === "rate" ? "1e-1" : expected;
    const force = watch.encode(name, input);
    assert.equal(force.value, expected);
    assert.equal(force.bit, undefined);
    if (name === "scans") assert.ok(force.address >= 0x4000);
    plc.set(force.bytes, force.address - 0x1000);
  }
  const actual = new Map(watch({ plc }).variables.map(v => [v.name, v.value]));
  for (const [name, expected] of Object.entries(values)) assert.equal(actual.get(name), expected, name);
  assert.equal(actual.get("samples[-1,3]"), 0);
});

test("invalid scalar values fail before a force can wrap or lose integer precision", () => {
  const watch = compile(`TYPE State : (Idle, Active); END_TYPE
PROGRAM Main
VAR small : SINT; wordValue : WORD; huge : LINT; positive : ULINT; rate : REAL;
    precise : LREAL; timer : TIME; modeValue : State; END_VAR
END_PROGRAM`);
  const invalid: Record<string, unknown[]> = {
    small: [-129, "128", "", "0xff", "1.1", 1.1, null, true, [], "1e1", Infinity, NaN],
    wordValue: [-1, 65536], huge: ["-9223372036854775809", "9223372036854775808", 2 ** 53],
    positive: ["-1", "18446744073709551616"], rate: [1e40, "1e-50", NaN, "-Infinity", "", " ", "1f"],
    precise: ["1e400", "1e-500", false, NaN, Infinity], timer: [-1, 4294967296], modeValue: ["Unknown", 1],
  };
  for (const [name, values] of Object.entries(invalid)) {
    for (const value of values) assert.throws(() => watch.encode(name, value), `${name} = ${value}`);
  }
});

test("custom function block constants and overlapping aliases stay read-only", () => {
  const watch = compile(`FUNCTION_BLOCK Driver
VAR CONSTANT limitValue : INT := 29; END_VAR
VAR active : BOOL; END_VAR
END_FUNCTION_BLOCK
PROGRAM Main
VAR CONSTANT fixed AT %QX1.2 : BOOL := FALSE; END_VAR
VAR motor : Driver; aliasValue AT %QW0 : UINT; sibling AT %QX1.3 : BOOL; END_VAR
motor();
END_PROGRAM`);
  assert.deepEqual(watch.forceable, ["motor.active", "sibling"]);
  assert.throws(() => watch.encode("motor.limitValue", 4));
  assert.throws(() => watch.encode("aliasValue", 0));
});

test("constants, system registers and unknown layouts cannot be forced", () => {
  const watch = compile(`VAR_GLOBAL CONSTANT globalMax : UINT := 5; END_VAR
PROGRAM Main
VAR CONSTANT fixed : BOOL := FALSE; END_VAR
VAR
  last AT %IB4079 : BYTE; status AT %IX4089.0 : BOOL; uptime AT %ID1021 : UDINT;
  message : STRING; delay : TON;
END_VAR
END_PROGRAM`);
  assert.deepEqual(watch.forceable, ["last", "delay.IN", "delay.Q", "delay.PT", "delay.ET"]);
  for (const name of ["globalMax", "fixed", "status", "uptime", "message", "delay._running", "%QX0.0", "__proto__"]) {
    assert.throws(() => watch.encode(name, true), /forceable/);
  }
  const invalid = createWatch({ programName: "P", pou: { P: { vars: {
    crossing: { addr: 4079, type: "WORD", region: "IPI", size: 2 },
    wrongSize: { addr: 4096, type: "DWORD", region: "OPI", size: 2 },
    notBit: { addr: 8192, type: "USINT", region: "WORK", size: 1, bitOffset: 7 },
    unknown: { addr: 8194, type: "Nested", region: "WORK", size: 4 },
  } } } });
  assert.deepEqual(invalid.forceable, []);
});
