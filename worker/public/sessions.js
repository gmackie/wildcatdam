import { $, add, api, conditionLabel } from "./ui.js";

const dialog = add(document.body, "dialog");
dialog.id = "sessions-dialog";
dialog.setAttribute("aria-labelledby", "sessions-title");
dialog.setAttribute("aria-describedby", "sessions-help");
dialog.innerHTML = `
  <div class="session-heading">
    <h2 id="sessions-title">Debug sessions</h2>
    <span id="sessions-unit"></span>
    <button id="session-close" aria-label="Close debug sessions">✕</button>
  </div>
  <p id="sessions-help">Everyone on this unit can restore the saved debugger settings, pinned variables and simulation checkpoint.</p>
  <form id="session-form">
    <label for="session-name">New session name</label>
    <input id="session-name" type="text" maxlength="64" required autocomplete="off" placeholder="Compressor startup">
    <button id="session-save" type="submit">Save new</button>
  </form>
  <form id="session-import-form" aria-labelledby="session-import-title" hidden>
    <h3 id="session-import-title">Import session</h3>
    <label for="session-import-name">Save as</label>
    <input id="session-import-name" type="text" maxlength="64" required autocomplete="off">
    <label for="session-import-mode">Import</label>
    <select id="session-import-mode" aria-describedby="session-import-note">
      <option value="settings">Debugger settings only</option>
      <option value="checkpoint">Full checkpoint</option>
    </select>
    <div id="session-import-summary">
      <span id="session-import-counts"></span>
      <ul id="session-import-points"></ul>
      <div id="session-import-forces"></div>
    </div>
    <p id="session-import-note"></p>
    <div id="session-import-actions">
      <button id="session-import-cancel" type="button">Cancel</button>
      <button id="session-import-confirm" type="submit" class="primary">Import session</button>
    </div>
  </form>
  <section id="session-saved" aria-labelledby="session-label">
    <div class="session-heading">
      <label id="session-label" for="session-list">Saved sessions</label>
      <span id="session-count"></span>
      <button id="session-import">Import…</button>
      <input id="session-file" type="file" accept=".json,application/json" aria-label="Debug session file" hidden>
    </div>
    <p id="session-empty">No sessions saved on this unit yet.</p>
    <div id="session-actions" hidden>
      <select id="session-list"></select>
      <button id="session-update" title="Replace with the current session">Update</button>
      <button id="session-delete">Delete</button>
    </div>
    <div id="session-details" hidden>
      <div id="session-summary">
        <span id="session-time"></span>
        <strong id="session-location"></strong>
        <span id="session-counts"></span>
        <div id="session-forces"></div>
      </div>
      <div id="session-options">
        <label for="session-mode">Restore or export</label>
        <select id="session-mode" aria-describedby="session-note">
          <option value="settings">Debugger settings only</option>
          <option value="checkpoint">Full checkpoint</option>
        </select>
        <button id="session-export">Export</button>
        <button id="session-restore" class="primary">Restore</button>
      </div>
      <p id="session-note"></p>
    </div>
  </section>
  <p id="session-status" role="status" hidden></p>
  <p id="session-error" role="alert" hidden></p>`;

const name = $("#session-name"), list = $("#session-list"), mode = $("#session-mode");
const importForm = $("#session-import-form"), importName = $("#session-import-name"), importMode = $("#session-import-mode");
let debug, ladder, send, unit, revision, faulted, listKey, incoming, busy = false;

function message(text = "", error = false) {
  const status = $("#session-status"), alert = $("#session-error");
  status.hidden = !text || error;
  alert.hidden = !text || !error;
  status.textContent = error ? "" : text;
  alert.textContent = error ? text : "";
}

function location(item) {
  const position = item.stoppedAt && (item.compatible ? ladder ? "rung " : "line " : "position ") + item.stoppedAt;
  if (!item.checkpoint) return "Debugger settings only";
  if (item.fault) return `Scan ${item.ticks + 1} · Faulted`;
  if (item.changedBy) return `Scan ${item.ticks + 1} · Watchpoint` + (position ? " on " + position : "");
  if (position) return `Scan ${item.ticks + 1} · Stopped before ${position}`;
  return "Completed scans · " + item.ticks;
}

function count(n, label) {
  return n + " " + label + (n === 1 ? "" : "s");
}

function forceLabel({ name, value }) {
  return name + " = " + (typeof value === "boolean" ? String(value).toUpperCase() : value);
}

function selected() {
  return debug.sessions.find(item => item.id === list.value);
}

function controls() {
  const item = selected();
  const locked = busy || !send;
  const full = debug.sessions.length >= debug.sessionLimit;
  $("#session-close").disabled = $("#session-import-cancel").disabled = busy;
  $("#session-import").disabled = locked || full;
  importName.disabled = importMode.disabled = locked;
  $("#session-import-confirm").disabled = locked || full || !importName.value.trim();
  name.disabled = list.disabled = mode.disabled = locked;
  $("#session-save").disabled = locked || full || !name.value.trim();
  $("#session-update").disabled = $("#session-delete").disabled = locked || !item;
  $("#session-details").hidden = !item;
  if (!item) return;
  const checkpoint = mode.value === "checkpoint";
  mode.options[1].disabled = !item.checkpoint;
  $("#session-export").disabled = locked || !item.compatible;
  $("#session-options").hidden = !item.compatible;
  $("#session-restore").disabled = locked || !item.compatible || (faulted && !checkpoint);
  const note = $("#session-note");
  note.classList.toggle("session-warning", !item.compatible || checkpoint || faulted);
  note.textContent = !item.compatible ? "This session belongs to a different program or simulation version. You can update or delete it."
    : !checkpoint && faulted ? "This unit has a fault. " + (item.checkpoint ? "Choose Full checkpoint or reset" : "Reset") + " the unit before restoring."
    : checkpoint ? "Replaces the simulation, Modbus values and history with the saved state. The unit will pause for everyone."
      + (item.fault ? " The saved fault will return." : "")
    : "Keeps the current scan and process values. Replaces debugger settings and pauses the unit for everyone."
      + (item.forces.length ? " Saved forces take effect when execution continues." : "");
}

function details() {
  const item = selected();
  list.title = item?.name ?? "";
  if (item) {
    const saved = new Date(item.savedAt);
    $("#session-time").title = saved.toISOString();
    $("#session-time").textContent = "Saved " + saved.toLocaleString();
    $("#session-location").textContent = location(item);
    $("#session-counts").textContent = [count(item.breakpoints, "breakpoint"), count(item.watchpoints, "watchpoint"),
      count(item.pins, "pin"), count(item.forces.length, "force")].join(" · ");
    const forces = $("#session-forces");
    forces.replaceChildren();
    for (const f of item.forces) add(forces, "code", forceLabel(f) + (f.pending ? " (pending)" : ""));
  }
  controls();
}

// Preserve the selected session, restore mode and typed name across live polls.
// An update in another browser invalidates the old ID, even for the same name.
function render(preferred) {
  const { sessions, sessionLimit } = debug;
  const key = JSON.stringify(sessions);
  if (key === listKey) return controls();
  listKey = key;
  const preserve = preferred === undefined;
  const id = preferred ?? list.value;
  const stale = id && !sessions.some(item => item.id === id);
  list.replaceChildren();
  if (stale) {
    list.add(new Option("Choose a session", ""));
    message("The selected session changed elsewhere. Review the saved sessions before restoring.", true);
  }
  for (const item of sessions) list.add(new Option(item.name, item.id));
  if (id && !stale) list.value = id;
  if (!preserve || stale) mode.value = "settings";
  $("#session-actions").hidden = !sessions.length;
  $("#session-empty").hidden = !!sessions.length;
  $("#session-count").textContent = `${sessions.length} of ${sessionLimit}` +
    (sessions.length >= sessionLimit ? " · Update or delete a session" : "");
  details();
}

function closeImport() {
  incoming = null;
  importForm.hidden = true;
  $("#session-form").hidden = $("#session-saved").hidden = false;
}

function importNote() {
  const checkpoint = importMode.value === "checkpoint";
  $("#session-import-note").textContent = (checkpoint
    ? "Checkpoints open only in the lab that exported them. For a file from another lab, choose Debugger settings only."
    : "Works with the same program and simulation settings in any lab.")
    + " Importing adds a saved session. The live unit changes only when you restore it.";
}

// Suggest a free name so importing never replaces an existing save.
function freeName(wanted) {
  const taken = new Set(debug.sessions.map(item => item.name.toLowerCase()));
  let result = wanted.slice(0, 64);
  for (let n = 2; taken.has(result.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    result = wanted.slice(0, 64 - suffix.length) + suffix;
  }
  return result;
}

// This only reads enough to show a preview. The Worker validates every field.
async function readFile(file) {
  if (file.size > 524288) throw new Error("Choose a session file up to 512 KiB.");
  let data;
  try { data = JSON.parse(await file.text()); } catch { /* Report every unreadable file the same way. */ }
  if (data?.format !== "wildcat-debug-session") throw new Error("Choose a Wildcat debug session file.");
  if (data.version !== 1) throw new Error("This session file uses an unsupported version.");
  const lists = [data.pins, data.watchpoints, data.breakpoints, data.forces];
  if (typeof data.name !== "string" || !lists.every(Array.isArray) ||
      [...data.breakpoints, ...data.forces].some(item => !item || typeof item !== "object")) {
    throw new Error("This session file is damaged.");
  }
  return data;
}

function preview(data) {
  importName.value = freeName(data.name);
  importMode.options[1].disabled = !data.checkpoint;
  importMode.value = data.checkpoint ? "checkpoint" : "settings";
  $("#session-import-counts").textContent = [count(data.breakpoints.length, "breakpoint"),
    count(data.watchpoints.length, "watchpoint"), count(data.pins.length, "pin"), count(data.forces.length, "force")].join(" · ");
  const points = $("#session-import-points"), forces = $("#session-import-forces");
  points.replaceChildren();
  forces.replaceChildren();
  for (const { position, condition } of data.breakpoints) {
    add(points, "li", `${ladder ? "Rung" : "Line"} ${position}` +
      (condition ? " when " + conditionLabel(condition, debug.variables) : ""));
  }
  for (const watched of data.watchpoints) add(points, "li", `When ${watched} changes`);
  for (const force of data.forces) add(forces, "code", forceLabel(force));
  incoming = data;
  importNote();
  importForm.hidden = false;
  $("#session-form").hidden = $("#session-saved").hidden = true;
  controls();
  importName.focus();
}

async function exportSession(item) {
  if (!send || busy) return;
  const exportMode = mode.value;
  busy = true;
  message();
  controls();
  try {
    const file = await api("units/" + unit, "POST", { action: "exportSession", id: item.id, mode: exportMode }, revision);
    const link = document.createElement("a");
    const slug = item.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "session";
    link.download = slug + (exportMode === "checkpoint" ? ".checkpoint" : "") + ".debug.json";
    link.href = URL.createObjectURL(new Blob([JSON.stringify(file, null, 2)], { type: "application/json" }));
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    message(exportMode === "checkpoint" ? "Exported. Only this lab can restore the full checkpoint. Other labs can import its debugger settings."
      : "Exported debugger settings.");
  } catch (error) {
    message(error.message, true);
  } finally {
    busy = false;
    if (dialog.open) render();
  }
}

async function run(command) {
  if (!send || busy) return;
  busy = true;
  message();
  controls();
  try {
    if (!await send(command)) return message($("#studio-diagnostic").textContent || "Could not update debug sessions.", true);
    if (!dialog.open) return;
    if (command.action === "restoreSession") return dialog.close();
    if (command.action === "deleteSession") {
      render("");
      message("Session deleted.");
    } else if (command.action === "importSession") {
      closeImport();
      render(debug.sessions.find(item => item.name === command.name)?.id);
      message("Session imported. Review it, then choose Restore to use it.");
    } else {
      if (!command.replaceId) name.value = "";
      render(debug.sessions.find(item => item.name === command.name)?.id);
      message(command.replaceId ? "Session updated." : "Session saved.");
    }
  } finally {
    busy = false;
    if (dialog.open) render();
  }
}

export function updateSessions(snapshot, isLadder, command, { unit: unitId, revision: unitRevision }, hasFault) {
  if (dialog.open && (!snapshot || unitId !== unit || ladder !== isLadder)) dialog.close();
  debug = snapshot;
  ladder = isLadder;
  send = command;
  unit = unitId;
  revision = unitRevision;
  faulted = hasFault;
  if (dialog.open && !busy) render();
}

$("#studio-sessions").onclick = () => {
  if (busy || !send || !debug || dialog.open) return;
  $("#sessions-unit").textContent = "Unit " + unit;
  name.value = "";
  listKey = null;
  closeImport();
  message();
  render("");
  dialog.showModal();
  dialog.scrollTop = 0;
};
$("#session-close").onclick = () => dialog.close();
dialog.oncancel = event => { if (busy) event.preventDefault(); };
list.onchange = () => { mode.value = "settings"; message(); details(); };
mode.onchange = name.oninput = () => { message(); controls(); };
$("#session-form").onsubmit = event => {
  event.preventDefault();
  if (!$("#session-save").disabled) run({ action: "saveSession", name: name.value.trim() });
};
$("#session-export").onclick = () => exportSession(selected());
$("#session-import").onclick = () => $("#session-file").click();
$("#session-file").onchange = async event => {
  const file = event.target.files[0];
  event.target.value = "";
  if (!file || busy) return;
  const target = unit;
  message();
  try {
    const data = await readFile(file);
    if (!dialog.open || busy || unit !== target) return;
    try { preview(data); } catch { throw new Error("This session file is damaged."); }
  } catch (error) {
    if (dialog.open && unit === target) message(error.message, true);
  }
};
importMode.onchange = () => { message(); importNote(); controls(); };
importName.oninput = () => { message(); controls(); };
$("#session-import-cancel").onclick = () => { closeImport(); message(); controls(); };
importForm.onsubmit = event => {
  event.preventDefault();
  if ($("#session-import-confirm").disabled) return;
  run({ action: "importSession", name: importName.value.trim(), mode: importMode.value, file: incoming });
};
$("#session-update").onclick = () => {
  const item = selected();
  if (confirm(`Replace “${item.name}” with the current debugger settings and checkpoint for everyone on unit ${unit}? The previous save will be lost.`)) {
    run({ action: "saveSession", name: item.name, replaceId: item.id });
  }
};
$("#session-delete").onclick = () => {
  const item = selected();
  if (confirm(`Delete “${item.name}” for everyone on unit ${unit}? The live simulation will stay unchanged.`)) {
    run({ action: "deleteSession", id: item.id });
  }
};
$("#session-restore").onclick = () => {
  const item = selected();
  const effects = mode.value === "checkpoint"
    ? `Replace PLC memory, Modbus values and history with the saved checkpoint.\n${location(item)}`
    : "Keep the current scan, process and history.";
  const forces = item.forces.length ? "Replace current forces with " + item.forces.map(forceLabel).join(", ") + "."
    : "Clear all current forces.";
  if (confirm(`Restore “${item.name}” and pause unit ${unit} for everyone?\n\n${effects}\nReplace all breakpoints, watchpoints and your pins. ${forces}`)) {
    run({ action: "restoreSession", id: item.id, mode: mode.value });
  }
};
