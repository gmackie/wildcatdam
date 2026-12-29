import { DurableObject } from "cloudflare:workers";
import config from "../../config.yaml";
import definitions from "../scenarios.yaml";
import zplcModule from "../vendor/zplc/runtime.wasm";
import { createZplc } from "./zplc.ts";
import { debugStatus, type DebugCommand } from "./debugger.ts";
import { DebugSessions, type Saved as SavedSession, type SessionCommand } from "./sessions.ts";
import { fingerprint, maxCheckpoint, open, seal, type SessionFile } from "./share.ts";
import { exampleLadder, ladderWatch } from "./ladder.ts";
import { exception, execute, serveModbus } from "./modbus.ts";
import {
  advance, compileScenario, loadModels, loadScenarios, phaseAt, start, validateDefinition,
  type Definition, type Scenario, type Simulation,
} from "./scenarios.ts";

interface Env {
  PLCS: DurableObjectNamespace<SimulatedPLC>;
  CLIENT_IPS: string;
  ASSETS: Fetcher;
}

const models = loadModels(config);
const runtime = createZplc(zplcModule);
const presets = loadScenarios(models, definitions, runtime);
const library = "custom";

type Command =
  | DebugCommand
  | SessionCommand
  | { action: "pause" | "resume" | "step" | "next" | "reset" }
  | { action: "write"; table: "coils" | "holding_registers"; addr: number; value: number };
type Saved = { definition: Definition; revision: string };
type Device = { scenario: Scenario; state: Simulation; key: string; revision?: string; sessions: DebugSessions };
type Unavailable = { unavailable: true; fault: string; paused: true; revision: string };

function diagnostic(error: unknown) {
  const message = error instanceof Error ? error.message : "Invalid program";
  return "ZPLC compilation failed. " + message.slice(0, 1000);
}

function info(saved: Saved) {
  const { definition, revision } = saved;
  const { points, metric } = models.get(definition.model)!;
  return { ...definition, initial: definition.initial ?? {}, points, metric, custom: true, revision };
}

// Keep the original per-unit namespaces for YAML presets. Web scenarios share a
// library object so reserving an ID, saving its definition and resetting its PLC
// are one synchronous SQLite transaction. Modbus still needs just one RPC per PDU.
function plc(env: Env, unit: number) {
  return env.PLCS.getByName(presets.has(unit) ? String(unit) : library);
}

export class SimulatedPLC extends DurableObject<Env> {
  #devices = new Map<number, Device | Unavailable>();

  list() {
    const entries = this.ctx.storage.kv.list<Saved>({ prefix: "definition:" });
    return Array.from(entries, ([, saved]) => saved)
      .filter(saved => !presets.has(saved.definition.unit))
      .map(info);
  }

  // A missing revision means create. Updates and deletes always check the version
  // the editor opened, including when a deleted unit number has been reused.
  configure(unit: number, definition: Definition | null, revision?: string) {
    const kv = this.ctx.storage.kv;
    const key = "definition:" + unit;
    const previous = kv.get<Saved>(key);
    if (presets.has(unit) || (!revision && previous)) {
      return { status: 409, error: "That unit is in use. Choose a different unit ID." };
    }
    if (revision && !previous) return { status: 404, error: "This scenario has been deleted." };
    if (revision && revision !== previous?.revision) {
      return { status: 412, error: "Someone else saved changes. Close and reopen the editor to see them." };
    }

    if (!definition) {
      this.#devices.delete(unit);
      new DebugSessions(kv, unit).clear();
      kv.delete(key);
      kv.delete("state:" + unit);
      kv.delete("version:" + unit);
      return { status: 204 };
    }
    let scenario: Scenario;
    try {
      scenario = compileScenario(definition, models.get(definition.model)!, runtime);
    } catch (error) {
      return { status: 400, error: diagnostic(error) };
    }
    const saved = { definition, revision: crypto.randomUUID() };
    kv.put(key, saved);
    this.#devices.delete(unit);
    this.#device(unit, scenario);
    return { status: previous ? 200 : 201, data: info(saved) };
  }

  #device(unit: number, compiled?: Scenario): Device | Unavailable | undefined {
    const cached = this.#devices.get(unit);
    if (cached) return cached;
    const kv = this.ctx.storage.kv;
    const preset = presets.get(unit);
    const saved = preset ? undefined : kv.get<Saved>("definition:" + unit);
    let scenario = preset ?? compiled;
    if (!scenario && saved) {
      const { definition, revision } = saved;
      try {
        scenario = compileScenario(definition, models.get(definition.model)!, runtime);
      } catch (error) {
        // An upgraded compiler may reject a saved program. Leave its checkpoint
        // untouched and keep the definition editable, even on a shared connection.
        if (!definition.program) throw error;
        const unavailable: Unavailable = { unavailable: true, paused: true, fault: diagnostic(error), revision };
        this.#devices.set(unit, unavailable);
        return unavailable;
      }
    }
    if (!scenario) return;

    const suffix = preset ? "" : ":" + unit;
    const key = "state" + suffix;
    const versionKey = "version" + suffix;
    let state = kv.get<string>(versionKey) === scenario.version && kv.get<Simulation>(key);
    if (!state) {
      state = start(scenario, Date.now(), !preset);
      if (preset) scenario.step(state); // Match the Python PLC's immediate first tick.
      kv.put(versionKey, scenario.version);
      kv.put(key, state);
    }
    const device = { scenario, state, key, revision: saved?.revision, sessions: new DebugSessions(kv, unit) };
    this.#devices.set(unit, device);
    return device;
  }

  // Every unit in this lab shares one secret, kept by the library object, so
  // a checkpoint can move from a built-in scenario to a copy.
  sessionKey() {
    const kv = this.ctx.storage.kv;
    let key = kv.get<Uint8Array<ArrayBuffer>>("session-key");
    if (!key) {
      key = crypto.getRandomValues(new Uint8Array(32));
      kv.put("session-key", key);
    }
    return key;
  }

  #programmable(unit: number, expected?: string) {
    const device = this.#device(unit);
    if (!device) return { status: 404, error: "Unit not found" };
    if (expected && expected !== device.revision) return { status: 412, error: "This scenario has changed." };
    if ("unavailable" in device) return { status: 409, error: device.fault };
    if (!device.scenario.configureDebug) return { status: 400, error: "Debug sessions need a ZPLC program." };
    return device;
  }

  async exportSession(unit: number, id: unknown, mode: unknown, expected?: string) {
    const device = this.#programmable(unit, expected);
    if ("error" in device) return device;
    const result = device.sessions.export(device.scenario, id, mode);
    if ("error" in result) return result;
    const file: SessionFile = { ...result.file, scenario: await fingerprint(device.scenario.version) };
    return { status: 200, file, checkpoint: result.checkpoint };
  }

  async importSession(unit: number, input: Record<string, unknown>, source: unknown, checkpoint?: SavedSession,
    expected?: string, inspect = false) {
    const before = this.#programmable(unit, expected);
    if ("error" in before) return before;
    const { version } = before.scenario;
    const matches = source === await fingerprint(version);
    // Hashing yields to other requests. Read the unit again before saving.
    const device = this.#programmable(unit, expected);
    if ("error" in device) return device;
    const error = device.sessions.import(device.scenario, input, matches && device.scenario.version === version,
      checkpoint, Date.now());
    return error ?? this.snapshot(unit, undefined, expected, inspect);
  }

  transact(unit: number, pdu: Uint8Array) {
    const device = this.#device(unit);
    if (!device) return exception(pdu[0], 0x0b);
    if ("unavailable" in device) return exception(pdu[0], 0x04);
    const { scenario, state, key } = device;
    const changed = advance(scenario, state, Date.now());
    const reply = execute(state.tables, pdu);
    if (changed || [5, 6, 15, 16].includes(reply[0])) this.ctx.storage.kv.put(key, state);
    return reply;
  }

  snapshot(unit: number, command?: unknown, expected?: string, inspect = false) {
    const device = this.#device(unit);
    if (!device) return { status: 404, error: "Unit not found" };
    if (expected && expected !== device.revision) return { status: 412, error: "This scenario has changed." };
    if ("unavailable" in device) return command === undefined
      ? { status: 200, data: device }
      : { status: 409, error: device.fault };
    const { scenario, key, revision, sessions } = device;
    if (command !== undefined && !validCommand(command, scenario)) {
      return { status: 400, error: "Invalid command" };
    }
    const stepping = command?.action === "step" || command?.action === "next";
    if (stepping && !device.state.paused) return { status: 409, error: "Pause before stepping" };
    if (device.state.fault && (stepping || command?.action === "resume" || command?.action === "force")) {
      return { status: 409, error: "Reset the faulted unit or change its program first." };
    }
    const now = Date.now();
    const changed = advance(scenario, device.state, now);
    let restoredPins: string[] | undefined;
    switch (command?.action) {
      case "pause":
        device.state.paused = true;
        break;
      case "resume":
        if (device.state.fault || !device.state.paused || changed) break;
        device.state.lastTick = now;
        device.state.paused = false;
        if (device.state.stop) scenario.step(device.state);
        break;
      case "next":
      case "step":
        scenario.step(device.state, command.action === "next");
        break;
      case "reset":
        device.state = start(scenario, now, true);
        break;
      case "write":
        device.state.tables[command.table][command.addr] = command.value;
        break;
      case "saveSession":
      case "restoreSession":
      case "deleteSession": {
        const result = sessions.apply(scenario, device.state, command, now);
        if ("error" in result) {
          if (changed) this.ctx.storage.kv.put(key, device.state);
          return result;
        }
        if (result.restored) {
          device.state = result.restored.state;
          restoredPins = result.restored.pins;
        }
        break;
      }
      case "breakpoint":
      case "clearBreakpoints":
      case "watchpoint":
      case "clearWatchpoints":
      case "force":
      case "release":
      case "releaseAll":
        try {
          scenario.configureDebug!(device.state, command);
        } catch (error) {
          if (changed) this.ctx.storage.kv.put(key, device.state);
          return { status: 400, error: error instanceof Error ? error.message : "Invalid debugger command." };
        }
        break;
    }
    if (changed || command && command.action !== "saveSession" && command.action !== "deleteSession") {
      this.ctx.storage.kv.put(key, device.state);
    }
    const { tables, ticks, paused, history, fault } = device.state;
    const phase = scenario.info.cycle && phaseAt(scenario.info.cycle, ticks);
    const debug = inspect && scenario.debug
      ? { ...scenario.debug(device.state), ...sessions.describe(scenario.version), restoredPins } : undefined;
    const debugging = debugStatus(device.state);
    return { status: 200, data: { tables, ticks, paused, history, revision, phase, fault, debug, debugging } };
  }
}

function allowed(env: Env, ip?: string | null) {
  return !!ip && env.CLIENT_IPS.split(",").some(entry => entry.trim() === ip);
}

function validCommand(input: unknown, scenario: Scenario): input is Command {
  if (!input || typeof input !== "object") return false;
  const { action, table, addr, value } = input as Record<string, unknown>;
  if (action !== "write") {
    if (typeof action !== "string") return false;
    if (["pause", "resume", "step", "reset"].includes(action)) return true;
    // configureDebug and DebugSessions validate payloads against the saved program.
    return !!scenario.configureDebug && ["next", "breakpoint", "clearBreakpoints", "watchpoint", "clearWatchpoints",
      "force", "release", "releaseAll", "saveSession", "restoreSession", "deleteSession"].includes(action);
  }
  return (table === "coils" || table === "holding_registers")
    && typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= (table === "coils" ? 1 : 65535)
    && scenario.info.points.some(p => p.table === table && p.addr === addr);
}

function respond({ status, data, error }: { status: number; data?: unknown; error?: string }) {
  const headers = { "Cache-Control": "no-store" };
  return data === undefined
    ? new Response(error ?? null, { status, headers })
    : Response.json(data, { status, headers });
}

async function exportSession(env: Env, unit: number, input: Record<string, unknown>, revision?: string) {
  const result = await plc(env, unit).exportSession(unit, input.id, input.mode, revision);
  if ("error" in result) return respond(result);
  const { file, checkpoint } = result;
  if (checkpoint) {
    const key = await env.PLCS.getByName(library).sessionKey();
    file.checkpoint = await seal(key, file.scenario, checkpoint);
  }
  return respond({ status: 200, data: file });
}

async function importSession(env: Env, unit: number, input: Record<string, unknown>, revision?: string, inspect = false) {
  const { scenario, checkpoint } = (input.file ?? {}) as Record<string, unknown>;
  let opened: SavedSession | undefined;
  if (input.mode === "checkpoint" && typeof scenario === "string" && scenario.length <= 64 &&
      typeof checkpoint === "string" && checkpoint.length <= maxCheckpoint) {
    opened = await open(await env.PLCS.getByName(library).sessionKey(), scenario, checkpoint);
  }
  return respond(await plc(env, unit).importSession(unit, input, scenario, opened, revision, inspect));
}

async function api(request: Request, env: Env, url: URL) {
  const path = url.pathname;
  const inspect = url.searchParams.get("debug") === "1";
  const { method } = request;
  if (path === "/api/models" && method === "GET") {
    const data = Array.from(models, ([model, { points, initial, environment, controller }]) => ({
      model, environment, zplc: { ...controller.info, ladder: exampleLadder(model) },
      points: points.map(p => ({ ...p, value: initial[p.table][p.addr] })),
    }));
    return respond({ status: 200, data });
  }
  if (path === "/api/check" && method === "POST") {
    if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
      return new Response("Expected JSON", { status: 415 });
    }
    try {
      const { model, program, ladder } = await request.json<Pick<Definition, "model" | "program" | "ladder">>();
      const draft = validateDefinition({ unit: 1, name: "Draft", model, program, ladder }, models);
      if (!draft.program) throw new Error("Choose a controller program.");
      const { watch, codeSize, warnings } = runtime.compile(draft.program, models.get(model)!);
      const symbols = watch({});
      const debug = draft.ladder ? ladderWatch(draft.ladder, symbols) : symbols;
      return respond({ status: 200, data: { program: draft.program, codeSize, warnings, debug } });
    } catch (error) {
      return respond({ status: 400, error: diagnostic(error) });
    }
  }

  const match = path.match(/^\/api\/units(?:\/([1-9]\d{0,2}))?$/);
  if (!match || Number(match[1]) > 247) return new Response("Unit not found", { status: 404 });
  const unit = Number(match[1] ?? 0);
  const registry = env.PLCS.getByName(library);
  if (method === "GET") {
    if (unit) return respond(await plc(env, unit).snapshot(unit, undefined, undefined, inspect));
    const builtin = Array.from(presets.values(), s => ({ ...s.info, custom: false }));
    const custom = await registry.list();
    return respond({ status: 200, data: [...builtin, ...custom.sort((a, b) => a.unit - b.unit)] });
  }

  const revision = request.headers.get("If-Match")?.replace(/^"(.+)"$/, "$1");
  if (unit && (method === "PUT" || method === "DELETE")) {
    if (presets.has(unit)) return new Response("Built-in scenarios can only be copied.", { status: 409 });
    if (!revision) return new Response("A scenario revision is required.", { status: 428 });
    if (method === "DELETE") return respond(await registry.configure(unit, null, revision));
  } else if (method !== "POST") {
    return new Response("Method not allowed", {
      status: 405, headers: { Allow: unit ? "GET, POST, PUT, DELETE" : "GET, POST" },
    });
  }
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
    return new Response("Expected JSON", { status: 415 });
  }
  const input = await request.json().catch(() => null);
  if (unit && method === "POST" && input && typeof input === "object") {
    const command = input as Record<string, unknown>;
    if (command.action === "exportSession") return exportSession(env, unit, command, revision);
    if (command.action === "importSession") return importSession(env, unit, command, revision, inspect);
  }
  if (unit && method === "POST") return respond(await plc(env, unit).snapshot(unit, input, revision, inspect));

  let definition: Definition;
  try {
    definition = validateDefinition(input, models);
  } catch (error) {
    return new Response(error instanceof Error ? error.message : "Invalid scenario", { status: 400 });
  }
  if (unit && unit !== definition.unit) return new Response("The unit ID cannot be changed.", { status: 400 });
  return respond(await registry.configure(definition.unit, definition, unit ? revision : undefined));
}

export default {
  async connect(socket: Socket, env: Env) {
    const { remoteAddress } = await socket.opened;
    const ip = remoteAddress?.match(/^(?:\[([^\]]+)\]|([^:]+)):\d+$/);
    if (socket.protocol !== "tcp" || !allowed(env, ip?.[1] ?? ip?.[2])) return;
    await serveModbus(socket, async (unit, pdu) => {
      if (unit < 1 || unit > 247) return exception(pdu[0], 0x0b);
      return plc(env, unit).transact(unit, pdu);
    });
  },

  async fetch(request: Request, env: Env) {
    if (!allowed(env, request.headers.get("CF-Connecting-IP"))) return new Response("Forbidden", { status: 403 });
    const url = new URL(request.url);
    return url.pathname.startsWith("/api/") ? api(request, env, url) : env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
