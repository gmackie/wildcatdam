import { plant } from "./plant.js";
import { $, label, pad, add, api } from "./ui.js";
import { openEditor } from "./editor.js";
import { openStudio, inspecting, monitor, debugSummary } from "./studio.js";

let models, catalog, unit, paused, timer, revision = 0;
const fields = new Map();

function select(number, action) {
  unit = catalog.find(entry => entry.unit === number) ?? catalog[0];
  if (!inspecting(unit)) monitor(unit, null);
  history.replaceState(null, "", "#unit-" + unit.unit);
  $("#edit").hidden = !unit.custom;
  $("#picker").value = unit.unit;
  for (const button of document.querySelectorAll("#units button")) {
    button.setAttribute("aria-current", button.value === String(unit.unit));
  }
  $("#panel").hidden = true;
  $("#show-map").disabled = true;
  $("h1").textContent = unit.name;
  $("#description").textContent = unit.description;
  $("#description").hidden = !unit.description;
  $("#cycle-status").hidden = !unit.cycle;
  $("#phase-track").replaceChildren();
  for (const phase of unit.cycle?.phases ?? []) {
    add($("#phase-track"), "span").style.flex = phase.seconds;
  }
  $("#unit").textContent = "Unit " + pad(unit.unit);
  $("#controller").hidden = !unit.program;
  $("#map-unit").textContent = `${unit.name} · Unit ${pad(unit.unit)} · Zero-based addresses`;
  fields.clear();
  for (const selector of ["#coils", "#registers", "#metrics", "#signals", "tbody"]) {
    $(selector).replaceChildren();
  }

  for (const { name, table, addr } of unit.points) {
    const tr = add($("tbody"), "tr");
    for (const text of [label(table), addr, name]) add(tr, "td", text);
    const cell = add(tr, "td");
    let update;
    if (table === "input_registers") {
      const metric = add($("#metrics"), "div", label(name));
      const reading = add(metric, "strong");
      const suffix = name === unit.metric.name ? unit.metric.unit : name === "ambient" ? "°C" : "";
      update = value => reading.textContent = value + (suffix ? " " + suffix : "");
    } else if (table === "discrete_inputs") {
      const signal = add($("#signals"), "span", label(name).replace(" state", ""));
      const state = add(signal, "b");
      update = value => {
        signal.classList.toggle("on", !!value);
        state.textContent = name.endsWith(".state") ? (value ? "Open" : "Closed") : (value ? "On" : "Off");
      };
    } else {
      const coil = table === "coils";
      const row = add(coil ? $("#coils") : $("#registers"), coil ? "div" : "form", undefined, "row");
      add(row, "span", (coil ? "C" : "HR") + pad(addr), "addr");
      const write = value => refresh({ action: "write", table, addr, value });
      if (coil) {
        add(row, "span", label(name));
        const toggle = add(row, "button", "", "switch");
        toggle.setAttribute("role", "switch");
        toggle.setAttribute("aria-label", label(name));
        toggle.onclick = () => write(Number(toggle.getAttribute("aria-checked") !== "true"));
        update = value => toggle.setAttribute("aria-checked", !!value);
      } else {
        const inputLabel = add(row, "label", label(name));
        const input = add(row, "input");
        inputLabel.htmlFor = input.id = "hr" + addr;
        Object.assign(input, { type: "number", min: 0, max: 65535, required: true });
        const save = add(row, "button", "Set");
        save.type = "submit";
        save.hidden = true;
        input.oninput = () => save.hidden = false;
        input.onkeydown = event => {
          if (event.key === "Escape") { save.hidden = true; input.value = cell.textContent; }
        };
        row.onsubmit = event => {
          event.preventDefault();
          save.hidden = true;
          write(input.valueAsNumber);
        };
        update = value => { if (save.hidden) input.value = value; };
      }
    }
    fields.set(name, value => { cell.textContent = value; update(value); });
  }
  refresh(action);
}

function chart(history, ticks) {
  const width = $("#chart").clientWidth - 46;
  const span = [10, 30, 60, 120].find(n => n >= history.length - 1);
  const start = ticks - history.length + 1;
  const max = Math.ceil(Math.max(unit.model === "dam" ? 100 : 1, ...history) / 4) * 4;
  const xy = history.map((value, i) => [width * i / span, 125 - 120 * value / max]);
  const [x, y] = xy.at(-1);
  const lines = [0, 1, 2, 3, 4].map(i => `
    <path d="M0 ${5 + 30 * i}h${width}" stroke="#e6ebf3"/>
    <text x="-8" y="${9 + 30 * i}" text-anchor="end">${max * (4 - i) / 4}</text>
    ${i % 2 ? "" : `<text x="${width * i / 4}" y="149" text-anchor="middle">${start + i * span / 4}s</text>`}`);
  $("#chart").innerHTML = `<svg aria-label="${label(unit.metric.name)} history" role="img">
    <linearGradient id="fade" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#c6d9ff"/><stop offset="100%" stop-color="#f8fbff"/>
    </linearGradient>
    <g transform="translate(31 0)" font-size="11" fill="#647691">
      ${lines.join("")}
      <polygon points="0,125 ${xy.join(" ")} ${x},125" fill="url(#fade)" opacity=".75"/>
      <polyline points="${xy.join(" ")}" stroke="currentColor" stroke-width="2.5" fill="none" stroke-linejoin="round"/>
      <circle cx="${x}" cy="${y}" r="4" fill="currentColor" stroke="white" stroke-width="1.5"/>
    </g></svg>`;
}

function render(state) {
  monitor(unit, state);
  paused = state.paused;
  $("#panel").hidden = false;
  $("#show-map").disabled = !!state.unavailable;
  for (const node of document.querySelectorAll("#panel .actions, #panel time, #panel > .card, #panel .cards")) {
    node.hidden = !!state.unavailable;
  }
  $("#cycle-status").hidden = !unit.cycle || !!state.unavailable;
  const stop = state.debugging?.stoppedAt || state.debugging?.changedBy;
  $("#mode").textContent = state.fault ? "Faulted" : stop ? "Stopped" : paused ? "Paused" : "Running";
  const banner = $("#debug-banner");
  banner.hidden = !state.debugging;
  if (state.debugging) banner.textContent = debugSummary(state.debugging, unit) + " · Shared unit. Manage in PLC Studio.";
  const fault = $("#fault");
  fault.hidden = !state.fault;
  const recovery = state.unavailable ? "Edit the saved program to run this unit." : "Reset the unit or change the program to run again.";
  const message = state.fault ? `${state.fault} ${recovery}` : "";
  if (fault.textContent !== message) fault.textContent = message;
  if (state.unavailable) return;
  const t = state.ticks;
  if (state.phase) {
    const { phases, point } = unit.cycle;
    const { index, remaining } = state.phase;
    $("#cycle-status strong").textContent = `${label(point)} · Phase ${index + 1} of ${phases.length}`;
    $("#cycle-status > span").textContent = `${remaining} s left`;
    Array.from($("#phase-track").children).forEach((item, i) => item.classList.toggle("current", i === index));
  }
  $("time").textContent = [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map(pad).join(":");
  $("#run span").textContent = stop ? "Continue" : paused ? "Run" : "Pause";
  $("#play-icon").setAttribute("d", paused ? "M7 5v14l11-7Z" : "M8 5v14m8-14v14");
  $("#run").disabled = !!state.fault;
  $("#step").disabled = !paused || !!state.fault;
  const values = {};
  for (const { table, addr, name } of unit.points) {
    values[name] = state.tables[table][addr];
    fields.get(name)(values[name]);
  }
  chart(state.history, t);
  $("#plant").innerHTML = plant(unit.model, values);
}

function failure(error) {
  monitor(unit, null);
  $("#status").textContent = "Offline";
  $("#status").className = "";
  $("#error").hidden = false;
  $("#error").textContent = error.message;
}

function drawCatalog(entries) {
  catalog = entries;
  $("#units").replaceChildren();
  $("#picker").replaceChildren();
  let custom = false;
  for (const entry of entries) {
    if (entry.custom && !custom) {
      add($("#units"), "div", "Custom scenarios", "category");
      custom = true;
    }
    const button = add($("#units"), "button");
    add(button, "span", pad(entry.unit));
    add(button, "span", entry.name);
    button.value = entry.unit;
    button.onclick = () => select(entry.unit);
    button.setAttribute("aria-current", entry.unit === unit?.unit);
    add($("#picker"), "option", `${pad(entry.unit)} · ${entry.name}`).value = entry.unit;
  }
  if (unit) $("#picker").value = unit.unit;
  for (const button of [$("#new-scenario"), $("#duplicate")]) {
    button.disabled = entries.length >= 247;
    button.title = button.disabled ? "All 247 unit IDs are in use" : "";
  }
}

function saved(entry, previousUnit) {
  const id = entry?.unit ?? previousUnit;
  const next = catalog.filter(s => s.unit !== id);
  if (entry) next.push(entry);
  const custom = next.filter(s => s.custom).sort((a, b) => a.unit - b.unit);
  drawCatalog([...next.filter(s => !s.custom), ...custom]);
  select(entry?.unit);
  $('#units [aria-current="true"]').scrollIntoView({ block: "nearest" });
}

async function syncCatalog() {
  const current = revision;
  const entries = await api("units");
  if (current !== revision) return;
  drawCatalog(entries);
  const latest = entries.find(s => s.unit === unit.unit);
  if (!latest || latest.revision !== unit.revision) select(unit.unit);
}

// A late poll must never overwrite a newer command or a different unit.
async function refresh(action, studioCommand = false) {
  clearTimeout(timer);
  const current = ++revision;
  const started = performance.now();
  try {
    const path = "units/" + unit.unit + (inspecting(unit) ? "?debug=1" : "");
    const state = action ? await api(path, "POST", action, unit.revision) : await api(path);
    if (revision !== current) return;
    if (state.revision !== unit.revision) return await syncCatalog();
    $("#status").textContent = "Connected";
    $("#status").className = "online";
    $("#error").hidden = true;
    render(state);
    return true;
  } catch (error) {
    if (revision !== current) return;
    if (error.status === 404 || error.status === 412) await syncCatalog().catch(failure);
    else if (studioCommand && (error.status === 400 || error.status === 409)) throw error;
    else failure(error);
  } finally {
    if (revision === current && !document.hidden) {
      timer = setTimeout(refresh, Math.max(100, 1000 - (performance.now() - started)));
    }
  }
}

$("#show-map").onclick = () => $("#map").showModal();
$("#studio-button").onclick = () => {
  const project = unit;
  openStudio({
    live: true, project, model: models.find(m => m.model === project.model),
    command(action) {
      if (inspecting(unit)) return refresh(action, !!action);
      monitor(unit, null);
    },
    title: `${project.name} · Unit ${project.unit}`,
    accept(result) {
      if (result.revision) saved(result, project.unit);
      else openEditor({ models, catalog, source: { ...project, ...result }, saved });
    },
  });
};
$("#run").onclick = () => refresh({ action: paused ? "resume" : "pause" });
$("#step").onclick = () => refresh({ action: "step" });
$("#reset").onclick = () => {
  if (confirm(`Reset ${unit.name} for everyone using unit ${unit.unit}? This clears its history and pauses it.`)) {
    select(unit.unit, { action: "reset" });
  }
};
$("#picker").onchange = event => select(Number(event.target.value));
$("#new-scenario").onclick = () => openEditor({ models, catalog, saved });
$("#duplicate").onclick = () => openEditor({ models, catalog, source: unit, saved });
$("#edit").onclick = () => openEditor({ models, catalog, source: unit, edit: true, saved });
$("#editor").onclose = () => syncCatalog().catch(failure);
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) clearTimeout(timer);
  else if (unit) {
    await syncCatalog().catch(failure);
    refresh();
  }
});

try {
  [models, catalog] = await Promise.all([api("models"), api("units")]);
  drawCatalog(catalog);
  select(Number(location.hash.match(/^#unit-(\d+)$/)?.[1]));
} catch (error) {
  failure(error);
}
