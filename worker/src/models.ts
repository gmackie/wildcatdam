import type { Tables } from "./modbus.ts";
import { coolerController, damController, fillerController, type Controller } from "./controllers.ts";

export type Point = { table: keyof Tables; name: string; addr: number };
export type ProcessState = { tables: Tables; ticks: number; memory: Record<string, number> };
export type Model = {
  points: Point[];
  initial: Tables;
  metric: { name: string; unit: string };
  environment?: string;
  controller: Controller;
  step(state: ProcessState, commands?: number): void;
};

const sizes = {
  coils: "co size", discrete_inputs: "di size",
  holding_registers: "hr size", input_registers: "ir size",
};
type Device = { setup: Record<string, number> } & Record<keyof Tables, {
  name?: string; addr: number; value: number;
}[]>;

export function checkValue(table: keyof Tables, value: unknown, label?: string): asserts value is number {
  const max = table === "coils" || table === "discrete_inputs" ? 1 : 65535;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > max) {
    const range = max === 1 ? "0 or 1" : "a whole number from 0 to 65535";
    throw new Error(`Invalid ${table} value${label ? " for " + label : ""}. Use ${range}.`);
  }
}

function emptyTables(): Tables {
  return { coils: [], discrete_inputs: [], holding_registers: [], input_registers: [] };
}

export function dam(device: Device): Model {
  const points: Point[] = [];
  const initial = emptyTables();
  const addresses = new Map<string, Point>();

  for (const table of Object.keys(sizes) as (keyof Tables)[]) {
    const size = device.setup[sizes[table]];
    if (!Number.isInteger(size) || size < 1 || size > 65536) throw new Error(`Invalid ${table} size`);
    initial[table] = Array(size).fill(0);
    const used = new Set<number>();
    const named: number[] = [];
    for (const { name, addr, value } of device[table]) {
      if (!Number.isInteger(addr) || addr < 0 || addr >= size || used.has(addr)) {
        throw new Error(`Invalid or duplicate ${table} address: ${addr}`);
      }
      used.add(addr);
      checkValue(table, value);
      initial[table][addr] = value;
      if (name == null) continue;
      if (addresses.has(name)) throw new Error(`Duplicate ${table} point: ${name}`);
      const point = { name, table, addr };
      addresses.set(name, point);
      named.push(addr);
      points.push(point);
    }
    const maxRead = table === "coils" || table === "discrete_inputs" ? 2000 : 125;
    if (Math.max(...named) - Math.min(...named) >= maxRead) {
      throw new Error(`${table} points exceed one HMI read`);
    }
  }

  // Resolve names once at startup, including when a point moves in config.yaml.
  function take(table: keyof Tables, name: string) {
    const point = addresses.get(name);
    if (point?.table !== table) throw new Error(`Missing ${table} point: ${name}`);
    addresses.delete(name);
    return point.addr;
  }
  const water = take("input_registers", "water_level");
  const inflow = take("input_registers", "surge_rate");
  const total = take("input_registers", "water_released");
  const anyOpen = take("discrete_inputs", "any_door_open");
  const close = take("holding_registers", "close_level");
  const gates = [1, 2, 3].map(n => ({
    manual: take("coils", `door_${n}.position`),
    override: take("coils", `door_${n}.override_enable`),
    state: take("discrete_inputs", `door_${n}.state`),
    rate: take("holding_registers", `reduction_rates.door_${n}`),
    threshold: take("holding_registers", `thresholds.threshold_${n}`),
  }));
  if (addresses.size) throw new Error(`Unknown dam point: ${addresses.keys().next().value}`);
  return {
    points, initial, metric: { name: "water_level", unit: "%" }, environment: "surge_rate",
    controller: damController,
    step({ tables, memory }, commands) {
      const { coils, discrete_inputs: doors, holding_registers: settings, input_registers: inputs } = tables;
      const level = inputs[water];
      let release = 0;
      doors[anyOpen] = 0;
      for (const [i, gate] of gates.entries()) {
        let open: number;
        if (commands === undefined) {
          open = Number(level > settings[gate.threshold]);
          if (i === 0 && !open && level >= settings[close]) open = memory.door1 ?? 0;
          if (coils[gate.override]) open = coils[gate.manual];
          if (i === 0) memory.door1 = open;
        } else {
          open = (commands >> i) & 1;
        }
        doors[gate.state] = open;
        if (open) {
          doors[anyOpen] = 1;
          release += level * (settings[gate.rate] / 100);
        }
      }
      // The Python PLC reads back an integer level each tick, but retains fractional release.
      memory.released = (memory.released ?? 0) + release;
      inputs[total] = Math.trunc(memory.released) % 65536;
      inputs[water] = Math.trunc(Math.max(0, Math.min(100, level - release + inputs[inflow])));
    },
  };
}

// Small devices use consecutive addresses in declaration order.
function device(
  map: Record<keyof Tables, Record<string, number>>,
  options: Pick<Model, "metric" | "environment" | "controller">,
  step: Model["step"],
): Model {
  const points: Point[] = [];
  const initial = emptyTables();
  for (const table of Object.keys(map) as (keyof Tables)[]) {
    for (const [name, value] of Object.entries(map[table])) {
      checkValue(table, value);
      points.push({ table, name, addr: initial[table].length });
      initial[table].push(value);
    }
  }
  return { initial, points, ...options, step };
}

export const cooler = device({
  coils: { enabled: 1, door_open: 0 },
  discrete_inputs: { compressor: 0, high_temperature: 0 },
  holding_registers: { setpoint: 4, deadband: 3, alarm_level: 10 },
  input_registers: { temperature: 12, ambient: 22 },
}, { metric: { name: "temperature", unit: "°C" }, environment: "ambient", controller: coolerController }, ({ tables }, commands) => {
  const [enabled, open] = tables.coils;
  const [target, band, alarm] = tables.holding_registers;
  const [temp, ambient] = tables.input_registers;
  const outputs = tables.discrete_inputs;
  const running = commands === undefined
    ? enabled && temp > target && (outputs[0] || temp >= target + band)
    : commands & 1;
  const gain = Math.min(Math.max(0, ambient - temp), open ? 4 : 1);
  const next = Math.max(0, temp + gain - (running ? 3 : 0));
  tables.input_registers[0] = next;
  outputs[0] = Number(running);
  outputs[1] = Number(next >= alarm);
});

export const filler = device({
  coils: { enabled: 1, hold_conveyor: 0 },
  discrete_inputs: { filling: 0, bottle_full: 0 },
  holding_registers: { target_ml: 500, flow_ml_s: 50 },
  input_registers: { volume: 0, bottles: 0 },
}, { metric: { name: "volume", unit: "mL" }, controller: fillerController }, ({ tables }, commands) => {
  const [enabled, hold] = tables.coils;
  const [target, rate] = tables.holding_registers;
  const inputs = tables.input_registers;
  const valve = commands === undefined ? enabled : commands & 1;
  const conveyor = commands === undefined ? enabled && !hold : commands & 2;
  const filling = valve && inputs[0] < target && rate > 0;
  if (filling) {
    inputs[0] = Math.min(target, inputs[0] + rate);
  } else if (conveyor && target && inputs[0] >= target) {
    inputs[1] = (inputs[1] + 1) % 65536;
    inputs[0] = 0;
  }
  tables.discrete_inputs[0] = Number(filling && inputs[0] < target);
  tables.discrete_inputs[1] = Number(target > 0 && inputs[0] >= target);
});
