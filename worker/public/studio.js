import { $, api, conditionLabel } from "./ui.js";
import { openBreakpoint, updateBreakpoints } from "./breakpoints.js";
import { updateSessions } from "./sessions.js";
import { createLadder } from "./ladder.js";
import { format, initWatch, restorePins, updateWatch, watchPins } from "./watch.js";

const dialog = $("#studio");
let session, editor, ladder;

function key(project) {
  // Server validation and editor operations can emit fields in different orders.
  return project.ladder ? JSON.stringify(project.ladder,
    ["locals", "rungs", "branches", "comment", "coil", "op", "variable", "right", "preset", "reset"])
    : project.program;
}

function draft() {
  return session.mode === "st" ? { program: session.text } : { ladder: session.diagram };
}

function dirty() {
  return key(draft()) !== key(session.project);
}

function hasEdits() {
  const { text, diagram, initialText, initialDiagram } = session;
  return text !== initialText || key({ ladder: diagram }) !== initialDiagram;
}

function report(message = "", style = "") {
  const output = $("#studio-diagnostic");
  output.hidden = !message;
  output.className = style;
  output.textContent = message;
}

function location(line) {
  editor.goToLine(line);
  editor.focus();
}

function stopLabel({ stoppedAt, changedBy }, kind) {
  if (changedBy === "sample") return "Changed at scan start";
  if (changedBy === "force") return "Changed by force or release";
  if (changedBy === "write") return stoppedAt ? `Changed on ${kind} ${stoppedAt}` : "Changed during scan";
  if (stoppedAt) return `Stopped before ${kind} ${stoppedAt}`;
}

export function debugSummary(active, project, debug) {
  const { breakpoints, watchpoints, forces } = active;
  const items = [];
  const reason = stopLabel(active, project.ladder ? "rung" : "line");
  if (reason) items.push(reason);
  const short = text => text.length > 55 ? text.slice(0, 54) + "…" : text;
  if (debug?.condition) items.push(conditionLabel(debug.condition, debug.variables));
  if (debug?.changes?.length) {
    const { name, before, after } = debug.changes[0];
    const type = debug.variables.find(v => v.name === name)?.type;
    const show = value => format({ type, value });
    const more = debug.changes.length - 1;
    items.push(short(`${name} ${show(before)} → ${show(after)}`) + (more ? ` +${more} more` : ""));
  }
  if (breakpoints) items.push(breakpoints + (breakpoints === 1 ? " breakpoint" : " breakpoints"));
  if (watchpoints) items.push(watchpoints + (watchpoints === 1 ? " watchpoint" : " watchpoints"));
  if (forces) items.push(forces + (forces === 1 ? " force" : " forces"));
  return items.join(" · ");
}

function toggleBreakpoint(position, enabled) {
  return control({ action: "breakpoint", position, enabled });
}

function paint() {
  const { live, state, mode, stale, busy, project, checked, offline } = session;
  const modified = dirty();
  const online = live && project.program && !modified && !stale && !offline;
  $("#studio-controls").hidden = !live || !project.program;
  const debug = online ? state?.debug : checked?.debug;
  const tick = online ? state?.ticks : undefined;
  const active = state?.debugging;
  const stopped = !!(active?.stoppedAt || active?.changedBy);
  const kind = project.ladder ? "rung" : "line";
  const status = stale ? "Changed" : offline ? "Offline" : !state ? "Connecting"
    : state.fault ? "Faulted" : stopped ? "Stopped" : state.paused ? "Paused" : "Running";
  $("#studio-state").textContent = status;
  $("#studio-state").dataset.status = status.toLowerCase();
  $("#scan-count").textContent = state?.ticks == null ? "" : "Scan " + (state.ticks + Number(stopped));
  $("#studio-run").textContent = stopped ? "Continue" : state?.paused ? "Run" : "Pause";
  const disabled = !state || stale || offline || state.unavailable || busy || session.pending;
  $("#studio-run").disabled = disabled || !!state.fault;
  $("#studio-step").disabled = disabled || !!state.fault || !state.paused;
  $("#studio-next").hidden = !online || !debug?.breakable?.length;
  $("#studio-next").textContent = "Next " + kind;
  $("#studio-next").title = "Pause before the next executable " + kind + " or at the end of the scan";
  $("#studio-next").disabled = $("#studio-step").disabled;
  $("#studio-reset").disabled = disabled;
  $("#debug-bar").hidden = !active;
  if (active) {
    const summary = debugSummary(active, project, online ? debug : null);
    const label = $("#debug-summary");
    if (label.textContent !== summary) label.textContent = label.title = summary;
    $("#clear-breakpoints").hidden = !active.breakpoints;
    $("#clear-watchpoints").hidden = !active.watchpoints;
    $("#release-all").hidden = !active.forces;
    $("#clear-breakpoints").disabled = $("#clear-watchpoints").disabled = $("#release-all").disabled = disabled || !online;
  }
  $("#studio-revert").hidden = !hasEdits() && (!project.program || !modified);
  $("#studio-dirty").textContent = modified ? "Unsaved draft" : hasEdits() ? "Other draft edited" : "";
  $("#studio-check").disabled = !!busy;
  $("#studio-file").disabled = !!busy;
  $("#studio-save").disabled = !!busy || session.pending || !!(live && project.custom && !modified && !stale);
  $("#studio-save").textContent = !live ? "Apply to scenario"
    : !project.custom || stale ? "Save a copy" : "Save and reset";
  const fromST = !project.ladder && session.mode !== "st";
  $("#studio-message").textContent = stale ? "This unit changed elsewhere. Save a copy or reopen PLC Studio."
    : state?.fault && !modified ? state.fault
    : !project.program ? "This scenario uses the built-in controller. Save a program to start monitoring it."
    : fromST ? "Separate ladder draft. Switch back to Structured Text to see your original source."
    : project.ladder && mode === "st" ? "Saving Structured Text will replace the editable ladder diagram for this scenario."
    : modified && live ? "Monitoring is suspended for this draft. Simulation controls affect the saved program."
    : !live ? "Draft only. Apply, then save the scenario to run it."
    : !online || !state ? "Waiting for a live snapshot."
    : stopped ? "Step runs to the next breakpoint, watchpoint or scan end. Continue resumes the clock."
    : active?.forces ? "Forces affect everyone on this unit and stay active after closing Studio. Release or reset to clear them."
    : !tick ? "Step or run to capture the first scan. Shift-click a circle to set a condition."
    : "Click a circle to pause before a " + kind + ". Shift-click or open Breakpoints to add a condition.";
  const values = debug?.variables ?? [];
  const fault = online && mode !== "ld" ? state?.fault : undefined;
  if (fault !== session.shownFault) {
    session.shownFault = fault;
    editor.setDiagnostic(fault);
  }
  const info = online && debug?.breakable ? debug : null;
  const command = info && !disabled ? control : null;
  const toggle = command ? toggleBreakpoint : null;
  $("#studio-breakpoints").hidden = !info?.breakable.length;
  $("#studio-breakpoints").disabled = !command;
  updateBreakpoints(info, !!project.ladder, command);
  $("#studio-sessions").hidden = !info?.sessions;
  $("#studio-sessions").disabled = !command;
  updateSessions(info, !!project.ladder, command, project, !!state?.fault);
  // A fault rolls the displayed values back to the last committed scan.
  const forces = state?.fault ? [] : debug?.forces;
  if (mode !== "ld") {
    editor.setValues(values, forces);
    editor.setBreakpoints(mode === "st" ? info : null, toggle, command && openBreakpoint);
  } else {
    ladder.monitor(debug?.power ?? null, values, forces);
    ladder.setBreakpoints(info, toggle, command && openBreakpoint);
  }
  const note = tick == null ? "Check a draft to inspect its declarations."
    : stopped ? `Scan ${tick + 1} · ${stopLabel(active, kind)}. Forces apply when execution continues.`
    : (tick === 0 ? "Waiting for the first scan. " : "Scan " + tick + " · ") + "Select Break to pause when a value changes.";
  updateWatch(debug, tick, mode === "ld" ? null : location, note, command, !!state?.fault);
}

function changed() {
  session.checked = null;
  session.shownFault = undefined;
  report();
  editor.setDiagnostic(null);
  paint();
}

function showMode(next) {
  const s = session;
  if (next === s.mode) return;
  const wasGenerated = s.mode === "generated";
  const generated = next === "generated";
  const diagram = next !== "st";
  s.mode = next;
  $("#st-mode").setAttribute("aria-pressed", !diagram);
  $("#ld-mode").setAttribute("aria-pressed", diagram);
  $("#ladder").hidden = $("#ld-tools").hidden = next !== "ld";
  $("#st-source").hidden = next === "ld";
  $("#st-tools").hidden = diagram;
  $("#generated-tools").hidden = !generated;
  if (generated) editor.preview(s.checked.program);
  else if (wasGenerated) editor.endPreview(s.text);
  if ((!generated && !wasGenerated) || (wasGenerated && !diagram)) changed();
  else paint();
}

function initialize() {
  const s = session;
  s.text = s.project.program ?? s.model.zplc.program;
  s.diagram = s.project.ladder ?? s.model.zplc.ladder;
  s.initialText = s.text;
  s.initialDiagram = key({ ladder: s.diagram });
  s.mode = null;
  ladder.setDiagram(s.diagram, s.model.zplc);
  editor.setSource(s.text);
  editor.setSymbols([...s.model.zplc.inputs, ...s.model.zplc.outputs].map(pin => pin.name.replaceAll(".", "_")));
  showMode(s.project.ladder ? "ld" : "st");
}

export async function openStudio(options) {
  if (dialog.open) return;
  try {
    if (!editor) {
      const { createEditor } = await import("./st-editor.js");
      editor = createEditor($("#st-source"), text => {
        session.text = text;
        // CodeMirror's update listener runs inside a transaction.
        queueMicrotask(() => { if (session) changed(); });
      });
      ladder = createLadder($("#ladder"), diagram => { session.diagram = diagram; changed(); });
    }
  } catch (error) {
    alert("Could not open PLC Studio. " + error.message);
    return;
  }
  session = { ...options, busy: false, pending: false };
  $("#studio-unit").textContent = options.title;
  initWatch(options.model, paint);
  dialog.showModal();
  initialize();
  if (options.live && options.project.program) options.command();
  else await check();
}

// Request an optional debug snapshot only for the matching, open studio.
export function inspecting(unit) {
  return !!(session?.live && session.project.unit === unit.unit && session.project.revision === unit.revision);
}

export function monitor(unit, state) {
  if (!session?.live) return;
  session.stale = !inspecting(unit);
  session.offline = !state;
  session.state = session.stale ? undefined : state;
  // Only the restore response carries pins. Other browsers keep their own stars.
  const pins = session.state?.debug?.restoredPins;
  if (pins) restorePins(pins);
  paint();
}

async function check(action) {
  const s = session;
  if (s.busy) return;
  const project = draft();
  const stamp = key(project);
  s.busy = true;
  paint();
  try {
    const result = await api("check", "POST", { model: s.model.model, ...project });
    if (session !== s || stamp !== key(draft())) return;
    s.checked = result;
    if (!s.shownFault) editor.setDiagnostic(null);
    editor.setSymbols(result.debug.variables.map(v => v.name));
    const warnings = result.warnings.map(w => `Line ${w.line} · ${w.message}`);
    report([`Compiled and verified · ${result.codeSize} bytes`, ...warnings].join("\n"), warnings.length ? "warning" : "ok");
    if (action === "preview") showMode("generated");
    if (action !== "save") return;
    const validated = { program: result.program, ladder: project.ladder };
    if (!s.live || !s.project.custom || s.stale) {
      const otherEdited = project.ladder ? s.text !== s.initialText : key({ ladder: s.diagram }) !== s.initialDiagram;
      if (otherEdited && !confirm("Only the active program will be applied. Discard edits in the other language?")) return;
      close();
      s.accept(validated);
      return;
    }
    const { unit, name, description, model, initial, cycle, revision } = s.project;
    const saved = await api("units/" + unit, "PUT", { unit, name, description, model, initial, cycle, ...project }, revision);
    if (session !== s) return;
    s.project = saved;
    if (project.ladder) s.initialDiagram = key(project);
    else s.initialText = project.program;
    s.state = undefined;
    s.stale = false;
    s.accept(saved);
    if (stamp === key(draft())) report("Saved. The controller was reset.", "ok");
  } catch (error) {
    if (session !== s || stamp !== key(draft())) return;
    if (error.status === 412 || error.status === 404) s.stale = true;
    report(error.message);
    if (s.mode === "st") editor.setDiagnostic(error.message);
  } finally {
    if (session === s) { s.busy = false; paint(); }
  }
}

function close() {
  session = null;
  dialog.close();
}
function dismiss() {
  if (session.busy || hasEdits() && !confirm("Discard unsaved controller edits?")) return;
  close();
}

async function control(command) {
  const s = session;
  if (s.pending || s.busy || !s.live || s.stale || s.offline) return false;
  if (command.action === "saveSession") command = { ...command, pins: watchPins(s.state.debug.variables) };
  s.pending = true;
  report();
  paint();
  try { return !!(await s.command(typeof command === "string" ? { action: command } : command)); }
  catch (error) {
    if (s === session) report(error.message);
    return false;
  }
  finally { if (s === session) { s.pending = false; paint(); } }
}

$("#studio-run").onclick = () => control(session.state.paused ? "resume" : "pause");
$("#studio-step").onclick = () => control("step");
$("#studio-next").onclick = () => control("next");
$("#clear-breakpoints").onclick = () => control("clearBreakpoints");
$("#clear-watchpoints").onclick = () => control("clearWatchpoints");
$("#release-all").onclick = () => control("releaseAll");
$("#studio-reset").onclick = () => {
  if (confirm("Reset the program and process and clear active forces, breakpoints and watchpoints for everyone on this unit? Saved debug sessions will stay available.")) control("reset");
};
$("#studio-check").onclick = () => check();
$("#studio-save").onclick = () => check("save");
$("#studio-close").onclick = dismiss;
$("#studio-revert").onclick = () => { if (confirm("Discard edits and restore the original program?")) initialize(); };
dialog.oncancel = e => { e.preventDefault(); dismiss(); };
$("#st-mode").onclick = () => showMode("st");
$("#ld-mode").onclick = $("#diagram-back").onclick = () => showMode("ld");
$("#view-generated").onclick = () => check("preview");
$("#convert-st").onclick = () => {
  if (editor.getSource().length > 8192) return report("Generated code exceeds 8,192 characters. Simplify the diagram before converting.");
  if (session.text !== session.initialText && !confirm("Replace the Structured Text draft with this generated code?")) return;
  session.text = editor.getSource();
  showMode("st");
};
$("#st-find").onclick = () => editor.find();
$("#st-undo").onclick = () => editor.undo();
$("#st-redo").onclick = () => editor.redo();

// Files are local drafts. A diagram is validated against this model's pins
// before it can enter the graphical editor. Only Save changes a running unit.
function replaceDraft(content) {
  const isDiagram = !!content.ladder;
  const edited = isDiagram ? key({ ladder: session.diagram }) !== session.initialDiagram
    : session.text !== session.initialText;
  if (edited && !confirm("Replace the current draft for this language?")) return;
  showMode(isDiagram ? "ld" : "st");
  if (isDiagram) {
    session.diagram = content.ladder;
    ladder.setDiagram(content.ladder, session.model.zplc);
  } else {
    session.text = content.program;
    editor.setSource(content.program);
  }
  changed();
}

$("#studio-file").onchange = event => {
  const action = event.target.value;
  event.target.value = "";
  const { mode, model } = session;
  const diagram = mode === "ld";
  if (action === "download") {
    const data = diagram ? JSON.stringify(session.diagram, null, 2) : editor.getSource();
    const link = document.createElement("a");
    link.download = model.model + (diagram ? ".ld.json" : ".st");
    link.href = URL.createObjectURL(new Blob([data], { type: diagram ? "application/json" : "text/plain" }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  } else if (action === "open") {
    $("#studio-import").click();
  } else if (action === "example") {
    replaceDraft(diagram ? { ladder: model.zplc.ladder } : { program: model.zplc.program });
  } else if (action === "new") {
    const output = model.zplc.outputs[0].name;
    replaceDraft(diagram ? { ladder: { locals: ["Relay1"], rungs: [{
      comment: "", branches: [[{ op: "NO", variable: "Relay1" }]], coil: { op: "OUT", variable: output },
    }] } } : { program: "PROGRAM Main\nVAR\n  command AT %QX0.0 : BOOL;\nEND_VAR\n\ncommand := FALSE;\nEND_PROGRAM" });
  }
};

$("#studio-import").onchange = async event => {
  const s = session;
  const file = event.target.files[0];
  event.target.value = "";
  if (!file) return;
  try {
    if (file.size > 131072) throw new Error("Choose a program file up to 128 KiB.");
    const text = (await file.text()).replace(/\r\n?/g, "\n");
    if (/\.json$/i.test(file.name)) {
      const diagram = JSON.parse(text);
      await api("check", "POST", { model: s.model.model, ladder: diagram });
      if (s === session) replaceDraft({ ladder: diagram });
    } else {
      if (text.length > 8192) throw new Error("Use up to 8,192 Structured Text characters.");
      if (s === session) replaceDraft({ program: text });
    }
  } catch (error) {
    if (s === session) report(error.message);
  }
};
