import type { Tables } from "./modbus.ts";
import type { Point } from "./models.ts";

// Keep the PLC pin layout independent of the Modbus addresses in config.yaml.
// %IX0 and %IX1 hold up to 16 bits. %IW1 starts at byte 2. Each command is a bit of %QB0.
function controller(bits: string[], words: string[], commands: string[], logic: string) {
  const inputs = [
    ...bits.map((name, i) => ({ name, address: `%IX${i >> 3}.${i % 8}` })),
    ...words.map((name, i) => ({ name, address: `%IW${i + 1}` })),
  ];
  const outputs = commands.map((name, i) => ({ name, address: `%QX0.${i}` }));
  const declarations = [...inputs, ...outputs].map(({ name, address }) =>
    `  ${name.replaceAll(".", "_")} AT ${address} : ${address.startsWith("%IW") ? "UINT" : "BOOL"};`);
  const program = ["PROGRAM Main", "VAR", ...declarations, "END_VAR", "", logic, "END_PROGRAM"].join("\n");

  return {
    info: { inputs, outputs, program },
    bind(points: Point[]) {
      const resolve = (name: string) => {
        const point = points.find(p => p.name === name);
        if (!point) throw new Error(`Missing ZPLC input ${name}`);
        return point;
      };
      const flags = bits.map(resolve);
      const registers = words.map(resolve);
      return (image: DataView, tables: Tables) => {
        let value = 0;
        for (const [i, p] of flags.entries()) value |= tables[p.table][p.addr] << i;
        image.setUint16(0, value, true);
        for (const [i, p] of registers.entries()) image.setUint16(2 * (i + 1), tables[p.table][p.addr], true);
      };
    },
  };
}

export type Controller = ReturnType<typeof controller>;

export const coolerController = controller(
  ["enabled", "door_open", "compressor", "high_temperature"],
  ["temperature", "ambient", "setpoint", "deadband", "alarm_level"],
  ["run_compressor"],
  `run_compressor := enabled AND (temperature > setpoint)
  AND (compressor OR (temperature >= UINT_TO_UDINT(setpoint) + deadband));`,
);

export const fillerController = controller(
  ["enabled", "hold_conveyor", "filling", "bottle_full"],
  ["volume", "bottles", "target_ml", "flow_ml_s"],
  ["open_valve", "advance_conveyor"],
  `open_valve := enabled AND (volume < target_ml) AND (flow_ml_s > 0);
advance_conveyor := enabled AND NOT hold_conveyor
  AND (target_ml > 0) AND (volume >= target_ml);`,
);

export const damController = controller(
  ["door_1.position", "door_2.position", "door_3.position",
    "door_1.override_enable", "door_2.override_enable", "door_3.override_enable",
    "any_door_open", "door_1.state", "door_2.state", "door_3.state"],
  ["water_level", "surge_rate", "water_released", "close_level",
    "reduction_rates.door_1", "reduction_rates.door_2", "reduction_rates.door_3",
    "thresholds.threshold_1", "thresholds.threshold_2", "thresholds.threshold_3"],
  ["open_gate_1", "open_gate_2", "open_gate_3"],
  `open_gate_1 := (water_level > thresholds_threshold_1)
  OR (open_gate_1 AND (water_level >= close_level));
open_gate_2 := water_level > thresholds_threshold_2;
open_gate_3 := water_level > thresholds_threshold_3;

IF door_1_override_enable THEN open_gate_1 := door_1_position; END_IF;
IF door_2_override_enable THEN open_gate_2 := door_2_position; END_IF;
IF door_3_override_enable THEN open_gate_3 := door_3_position; END_IF;`,
);
