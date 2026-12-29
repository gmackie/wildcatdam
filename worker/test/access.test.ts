import assert from "node:assert/strict";
import { test } from "node:test";
import { listed, refuse } from "../src/access.ts";

const env = { CLIENT_IPS: "127.0.0.1, ::1", DEMO_PASSWORD: "pässword:with:colons" };

function status(settings: typeof env | { CLIENT_IPS: string }, ip?: string, authorization?: string) {
  const headers = new Headers();
  if (ip) headers.set("CF-Connecting-IP", ip);
  if (authorization) headers.set("Authorization", authorization);
  return refuse(new Request("https://plc.example/api/units", { headers }), settings).then(r => r?.status ?? "allowed");
}
const basic = (text: string) => "Basic " + Buffer.from(text).toString("base64");

test("listed addresses need no password and an empty list admits nobody", async () => {
  assert.equal(await status(env, "::1"), "allowed");
  assert.equal(await status({ CLIENT_IPS: "" }, "203.0.113.5"), 403);
  assert.equal(listed({ CLIENT_IPS: "" }, ""), false);
  assert.equal(listed({ CLIENT_IPS: "" }), false);
});

test("other addresses need the shared password with any username", async () => {
  const ip = "203.0.113.5";
  for (const user of ["", "demo"]) assert.equal(await status(env, ip, basic(user + ":" + env.DEMO_PASSWORD)), "allowed");
  for (const header of [undefined, "Basic !", "Bearer x", basic("nocolon"), basic("demo:"), basic("demo:wrong"),
    basic("demo:" + env.DEMO_PASSWORD + "x")]) {
    assert.equal(await status(env, ip, header), 401, header);
  }
  const challenge = await refuse(new Request("https://plc.example/"), env);
  assert.match(challenge!.headers.get("WWW-Authenticate")!, /^Basic realm=/);
});

test("without a configured password unlisted addresses stay forbidden", async () => {
  for (const settings of [{ CLIENT_IPS: "127.0.0.1" }, { ...env, DEMO_PASSWORD: "" }]) {
    assert.equal(await status(settings, "203.0.113.5", basic("demo:")), 403);
    assert.equal(await status(settings, undefined, basic("demo:undefined")), 403);
  }
});
