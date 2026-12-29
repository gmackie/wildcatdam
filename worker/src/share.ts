import type { Condition, Value } from "./debug.ts";
import type { Saved } from "./sessions.ts";

export const format = "wildcat-debug-session";
export const formatVersion = 1;
// A sealed checkpoint is a few kilobytes. This leaves room for dense memory.
export const maxCheckpoint = 262144;

export type Settings = {
  pins: string[];
  watchpoints: string[];
  breakpoints: { position: number; condition?: Condition }[];
  forces: { name: string; value: NonNullable<Value> }[];
};
export type SessionFile = Settings & {
  format: typeof format;
  version: typeof formatVersion;
  name: string;
  scenario: string;
  checkpoint?: string;
};

const utf8 = new TextEncoder();

function encode(bytes: Uint8Array) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decode(text: string) {
  return Uint8Array.from(atob(text), c => c.charCodeAt(0));
}

async function pipe(bytes: Uint8Array<ArrayBuffer>, transform: CompressionStream | DecompressionStream) {
  return new Uint8Array(await new Response(new Response(bytes).body!.pipeThrough(transform)).arrayBuffer());
}

// Identify the program, model and starting state without disclosing the source.
export async function fingerprint(version: string) {
  return "sha256:" + encode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(version))));
}

function importKey(secret: Uint8Array<ArrayBuffer>, usage: "encrypt" | "decrypt") {
  return crypto.subtle.importKey("raw", secret, "AES-GCM", false, [usage]);
}

// Bind the image to its scenario, so it cannot be relabeled for another program.
function algorithm(iv: Uint8Array<ArrayBuffer>, scenario: string) {
  return { name: "AES-GCM", iv, additionalData: utf8.encode([format, formatVersion, scenario].join("\n")) };
}

// An execution image contains VM registers and raw force addresses. Only
// images produced by this lab may ever be loaded into the shared Wasm heap.
export async function seal(secret: Uint8Array<ArrayBuffer>, scenario: string, saved: Saved) {
  const json = JSON.stringify(saved, (_, value) => value instanceof Uint8Array ? { base64: encode(value) } : value);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(algorithm(iv, scenario), await importKey(secret, "encrypt"),
    await pipe(utf8.encode(json), new CompressionStream("gzip")));
  const sealed = new Uint8Array(iv.length + data.byteLength);
  sealed.set(iv);
  sealed.set(new Uint8Array(data), iv.length);
  return encode(sealed);
}

// Returns undefined for damaged files and checkpoints from any other lab.
export async function open(secret: Uint8Array<ArrayBuffer>, scenario: string, text: string): Promise<Saved | undefined> {
  let packed: ArrayBuffer;
  try {
    const sealed = decode(text);
    packed = await crypto.subtle.decrypt(algorithm(sealed.slice(0, 12), scenario),
      await importKey(secret, "decrypt"), sealed.slice(12));
  } catch {
    return;
  }
  const json = new TextDecoder().decode(await pipe(new Uint8Array(packed), new DecompressionStream("gzip")));
  return JSON.parse(json, (_, value) => typeof value?.base64 === "string" ? decode(value.base64) : value);
}
