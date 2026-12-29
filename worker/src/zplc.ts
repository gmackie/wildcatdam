import { compileToBinary } from "../vendor/zplc/compiler.js";
import manifest from "../vendor/zplc/runtime.json" with { type: "json" };
import type { Model, ProcessState } from "./models.ts";
import { createWatch, type Force, type Value } from "./debug.ts";
import { createDebugger, observe, type DebugState, type StopReason } from "./debugger.ts";

type Core = {
  memory: WebAssembly.Memory;
  zplc_core_init(): number;
  zplc_core_load(binary: number, size: number, workspace: number, capacity: number): number;
  zplc_core_get_default_vm(): number;
  zplc_core_is_halted(): number;
  zplc_core_get_pc(): number;
  zplc_mem_get_code(): number;
  zplc_shim_artifact(): number;
  zplc_shim_artifact_capacity(): number;
  zplc_shim_workspace(): number;
  zplc_shim_workspace_capacity(): number;
  zplc_mem_get_region(base: number): number;
  zplc_vm_reset_cycle(vm: number): void;
  zplc_vm_run(vm: number, budget: number): number;
  zplc_vm_run_bounded(vm: number, budget: number): number;
  zplc_vm_is_paused(vm: number): number;
  zplc_vm_resume(vm: number): number;
  zplc_vm_add_breakpoint(vm: number, pc: number): number;
  zplc_vm_clear_breakpoints(vm: number): number;
  zplc_force_set_bytes(address: number, data: number, size: number): number;
  zplc_force_clear_all(): void;
};

const scanBudget = 4096;
const faults: Record<number, string> = {
  1: "stack overflow", 2: "stack underflow", 3: "division by zero", 4: "invalid instruction",
  5: "memory access out of bounds", 6: "call stack overflow", 7: "invalid jump",
  8: "watchdog stopped the scan at its instruction limit",
};

export type Checkpoint = DebugState & { plc?: Uint8Array; plcInputs?: Uint8Array };
export type Zplc = ReturnType<typeof createZplc>;

// One fixed-size core per isolate. Loading, restoring, scanning and copying out
// are synchronous. No live unit ever holds a reference into the shared heap.
export function createZplc(module: WebAssembly.Module) {
  let now = 0;
  const core = new WebAssembly.Instance(module, {
    zplc_host: {
      clock_ms: () => now,
      log() {},
      // Wildcat checkpoints the three mutable regions itself, including RETAIN.
      persist_save: () => -4, persist_load: () => -4, persist_delete: () => -4,
    },
  }).exports as Core;
  if (core.zplc_core_init() !== 0) throw new Error("Could not initialize ZPLC");
  const vm = core.zplc_core_get_default_vm();
  const heap = core.memory.buffer;
  const artifact = new Uint8Array(heap, core.zplc_shim_artifact(), core.zplc_shim_artifact_capacity());
  // zplc_isa.h assigns logical addresses. The C API resolves each to a Wasm pointer.
  const region = (base: number, size: number) => new Uint8Array(heap, core.zplc_mem_get_region(base), size);
  const input = region(0, 4096);
  const image = new DataView(heap, input.byteOffset, input.byteLength);
  const output = region(0x1000, 4096);
  const work = region(0x2000, 8192);
  const retain = region(0x4000, 4096);
  // Keep program pointers and loader-owned fields out of persisted data.
  const layout = manifest.debug;
  const context = new Uint8Array(heap, vm, layout.contextBytes);
  const charge = new DataView(heap, vm + layout.runCharge, 4);
  if (new DataView(heap).getUint32(vm + context.length, true) !== core.zplc_mem_get_code()) {
    throw new Error("ZPLC debugger layout does not match this runtime.");
  }
  const scratch = new Uint8Array(heap, core.zplc_shim_workspace(), 8);
  let loaded: Uint8Array | undefined;

  function load(binary: Uint8Array) {
    if (loaded === binary) return;
    if (binary.length > artifact.length) throw new Error("The compiled ZPLC program is too large.");
    artifact.set(binary);
    const result = core.zplc_core_load(artifact.byteOffset, binary.length,
      core.zplc_shim_workspace(), core.zplc_shim_workspace_capacity());
    if (result !== 0) throw new Error(`ZPLC rejected the compiled program (loader error ${result}).`);
    loaded = binary;
  }

  function restore(plc: Uint8Array) {
    output.set(plc.subarray(0, output.length));
    work.set(plc.subarray(output.length, output.length + work.length));
    retain.set(plc.subarray(output.length + work.length));
  }

  function capture(plc: Uint8Array = new Uint8Array(output.length + work.length + retain.length)) {
    plc.set(output);
    plc.set(work, output.length);
    plc.set(retain, output.length + work.length);
    return plc;
  }

  // The upstream force table holds entire bytes. A packed %QX or %MX must
  // leave the other seven bits writable, even during the same statement.
  function install(forces: Force[]) {
    const bits: { target: Uint8Array; mask: number; value: number }[] = [];
    for (const { address, bytes, bit } of forces) {
      if (bit !== undefined) {
        const [memory, base] = address < 0x1000 ? [input, 0] as const
          : address < 0x2000 ? [output, 0x1000] as const
          : address < 0x4000 ? [work, 0x2000] as const : [retain, 0x4000] as const;
        const target = memory.subarray(address - base, address - base + 1);
        const mask = 1 << bit, value = bytes[0] << bit;
        target[0] = (target[0] & ~mask) | value;
        if (address >= 0x1000) bits.push({ target, mask, value });
      } else {
        scratch.set(bytes);
        if (core.zplc_force_set_bytes(address, scratch.byteOffset, bytes.length) !== 0) {
          throw new Error("ZPLC rejected a variable force");
        }
      }
    }
    return bits;
  }

  function compile(source: string, model: Model, rungLines?: number[]) {
    const { zplcFile, debugMap, warnings, codeSize } = compileToBinary(source, { generateDebugMap: true });
    load(zplcFile); // Verify before a definition can replace a working unit.
    const sample = model.controller.bind(model.points);
    const lines = debugMap?.pou[debugMap.programName]?.sourceMap;
    const watch = createWatch(debugMap, source);
    const { pcs, positions, writtenAt, configure, describe } = createDebugger(lines, watch, rungLines);
    const readers = new Map<string, () => Value>();
    function reader(name: string) {
      let get = readers.get(name);
      if (!get) {
        get = watch.reader(name, { input, output, work, retain });
        readers.set(name, get);
      }
      return get;
    }
    const read = (name: string) => reader(name)();

    function scan(state: ProcessState & Checkpoint, next = false) {
      load(zplcFile);
      const { stop, forces = [], breakpoints = [], conditions, watchpoints } = state;
      now = (state.ticks * 1000) >>> 0;
      restore(stop?.plc ?? state.plc ?? new Uint8Array(output.length + work.length + retain.length));
      const changes = watchpoints?.length ? observe(watchpoints, reader) : undefined;
      const prior = stop?.plcInputs ?? state.plcInputs;
      if (changes && prior) {
        input.set(prior);
        changes(); // Seed with effective values, including any previously applied forces.
      }
      if (stop) {
        input.set(stop.sampled);
        context.set(stop.context);
      } else {
        input.fill(0);
        sample(image, state.tables);
        image.setUint32(0x0ff4, now, true);
        image.setUint8(0x0ff9, 0x04 | Number(state.ticks === 0)); // RUNNING | FIRST_SCAN
        context.fill(0);
        core.zplc_vm_reset_cycle(vm);
      }
      core.zplc_vm_clear_breakpoints(vm);
      for (const position of breakpoints) {
        const pc = pcs.get(position);
        if (pc === undefined || core.zplc_vm_add_breakpoint(vm, pc) !== 0) throw new Error("Invalid breakpoint");
      }
      const sampled = stop?.sampled ?? (next || breakpoints.length || changes ? input.slice() : undefined);
      let remaining = stop?.remaining ?? scanBudget;
      function pause(reason: StopReason, skipBreakpoint: boolean) {
        state.stop = {
          ...reason, skipBreakpoint, remaining, context: context.slice(),
          plc: capture(), plcInputs: input.slice(), sampled: sampled!,
        };
        for (const f of forces) f.pending = false;
        return undefined;
      }
      try {
        const bits = install(forces);
        const single = next || bits.length > 0 || !!changes;
        // Only source stops have already visited the current PC. A change
        // stop can be immediately followed by a breakpoint at that PC.
        let skip = stop?.skipBreakpoint ?? !!stop;
        let ready = !!prior;
        if (changes && ready) {
          const changed = changes();
          if (changed) {
            // Scan entry samples inputs and installs forces together. On
            // resume the sample is frozen, so only force changes can fire.
            return pause({ changedBy: stop ? "force" : "sample", changes: changed, position: stop?.position }, skip);
          }
        }
        if (skip) core.zplc_vm_resume(vm);
        for (;;) {
          // Leave unobserved scans in Wasm. All paths charge the same
          // watchdog, including string work and earlier stops this scan.
          const pcBefore = changes || next ? core.zplc_core_get_pc() : 0;
          if (next && !skip) {
            const position = positions.get(pcBefore);
            if (position) {
              const c = conditions?.find(c => c.position === position);
              return pause({ position, condition: c && watch.matches(c, read) ? c : undefined }, true);
            }
          }
          skip = false;
          if (changes && !ready && positions.has(pcBefore)) {
            // The first scan's declarations and input sample establish
            // initial values. Start comparing at the first user instruction.
            changes();
            ready = true;
          }
          const result = single ? core.zplc_vm_run(vm, 1) : core.zplc_vm_run_bounded(vm, remaining);
          remaining -= charge.getUint32(0, true);
          for (const { target, mask, value } of bits) target[0] = (target[0] & ~mask) | value;
          if (result < 0 || remaining <= 0) {
            const pc = core.zplc_core_get_pc();
            const at = lines?.find(s => pc >= s.pc && pc < s.pc + s.length);
            const message = faults[result < 0 ? -result : 8] ?? `VM error ${-result}`;
            throw new Error(at ? `${message} at ${at.line}:${at.column ?? 1}` : message);
          }
          if (changes && ready && result) {
            const changed = changes();
            if (changed) return pause({ changedBy: "write", changes: changed, position: writtenAt(pcBefore) }, false);
          }
          if (core.zplc_core_is_halted()) break;
          const paused = core.zplc_vm_is_paused(vm);
          if (paused) {
            const position = positions.get(core.zplc_core_get_pc());
            if (position) {
              const condition = conditions?.find(c => c.position === position);
              if (!condition || watch.matches(condition, read)) return pause({ position, condition }, true);
              // Skip just this visit. Loop back edges must re-evaluate.
              core.zplc_vm_resume(vm);
              continue;
            }
          }
          if (paused || !single || !result) throw new Error("scan stopped before completion");
        }
        // Only commit after a normal halt. A stopped or faulted scan never
        // replaces the last good image or advances the physical simulation.
        delete state.stop;
        state.plc = capture(state.plc);
        (state.plcInputs ??= new Uint8Array(input.length)).set(input);
        for (const f of forces) f.pending = false;
        return output[0];
      } finally {
        if (forces.length) core.zplc_force_clear_all();
      }
    }
    return { scan, watch, configure, describe, warnings, codeSize };
  }

  return { compile, version: [manifest.sha256, manifest.compilerCoreSha256] };
}
