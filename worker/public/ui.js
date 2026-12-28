export const $ = selector => document.querySelector(selector);
export const pad = n => String(n).padStart(2, "0");
export const label = name => name.replace(/^thresholds\.|^reduction_rates\./, "").replace(/[._]/g, " ")
  .replace("override enable", "override").replace("ml s", "(mL/s)").replace("ml", "(mL)")
  .replace(/^./, letter => letter.toUpperCase()) + (name.startsWith("reduction_rates") ? " release (%)" : "");

export function add(parent, tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  parent.append(element);
  return element;
}

export function conditionLabel({ name, op, other, value, conditions }, variables) {
  if (conditions) {
    return conditions.map(child => {
      const label = conditionLabel(child, variables);
      return child.conditions ? `(${label})` : label;
    }).join(` ${op} `);
  }
  if (!name) return "Always";
  const type = variables.find(v => v.name === name)?.type;
  const literal = typeof value === "boolean" ? String(value).toUpperCase()
    : /^W?STRING\b/.test(type) ? JSON.stringify(value) : value === "" ? "…" : value;
  return `${name} ${op} ${other ?? literal}`;
}

export function conditionLabels({ conditions = [], variables = [] }) {
  const labels = new Map();
  for (const c of conditions) {
    labels.set(c.position, conditionLabel(c, variables));
  }
  return labels;
}

export async function api(path, method = "GET", data, revision) {
  const headers = {};
  if (data !== undefined) headers["Content-Type"] = "application/json";
  if (revision) headers["If-Match"] = `"${revision}"`;
  const response = await fetch("/api/" + path, { method, headers, body: JSON.stringify(data) });
  if (!response.ok) {
    const error = new Error(await response.text() || `Request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  if (response.status !== 204) return response.json();
}
