import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/worker.js";
import { fakeEnv } from "./fake-env.js";
import { serverAddress, canonIp, nearby } from "../src/gamelink.js";

const ORIGIN = "https://resources.vimp.app";
const call = (env, path, init = {}) => worker.fetch(new Request(ORIGIN + path, init), env);
const post = (env, path, o, ip) =>
  call(env, path, { method: "POST", body: JSON.stringify(o), headers: { "content-type": "application/json", "cf-connecting-ip": ip } });
const STATE = "ab".repeat(16);

async function player(env, id, name) {
  const sid = `sid-${id}`;
  env.sql.prepare("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)").run(id, name, Date.now());
  env.sql.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)")
    .run(createHash("sha256").update(sid).digest("hex"), id, Date.now() + 1e9);
  return `vimp_sid=${sid}`;
}

/** Links a launcher as the browser would, and returns its token. */
async function link(env, cookie) {
  const page = await call(env, `/auth/game?port=50123&state=${STATE}`, { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Link VI:MP to Discord/);
  // Under no-referrer a browser sends `Origin: null` with the form below, and the write is refused as signed out.
  assert.notEqual(page.headers.get("referrer-policy"), "no-referrer", "the Link form must carry our origin");
  const form = new URLSearchParams({ port: "50123", state: STATE });
  const res = await call(env, "/auth/game", { method: "POST", body: form, headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(res.status, 303);
  const to = new URL(res.headers.get("location"));
  assert.equal(to.origin, "http://127.0.0.1:50123", "the token only goes to the launcher on this PC");
  assert.equal(to.searchParams.get("state"), STATE);
  return to.searchParams.get("token");
}

test("addresses are read one way", () => {
  assert.equal(serverAddress(" Play.Example.com:7788 "), "play.example.com:7788");
  assert.equal(serverAddress("1.2.3.4:7788"), "1.2.3.4:7788");
  assert.equal(serverAddress("[::1]:7788"), "[0000:0000:0000:0000:0000:0000:0000:0001]:7788");
  for (const bad of ["1.2.3.4", "999.1.1.1:7788", "a b:1", "x:0", "x:70000", "-a.com:1", "[zz]:1"]) assert.equal(serverAddress(bad), null, bad);
  assert.equal(canonIp("2001:db8::1"), "2001:0db8:0000:0000:0000:0000:0000:0001");
  assert.equal(canonIp("::ffff:1.2.3.4"), "0000:0000:0000:0000:0000:ffff:0102:0304");
  assert.ok(nearby("192.168.1.186") && nearby("10.0.0.1") && nearby("100.64.0.1") && nearby("127.0.0.1"));
  assert.ok(!nearby("1.2.3.4") && !nearby("172.32.0.1"));
});

test("not signed in: the link page sends to Discord and comes back", async () => {
  const env = fakeEnv();
  const res = await call(env, `/auth/game?port=50123&state=${STATE}`);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/auth/discord");
  assert.match(res.headers.get("set-cookie"), /vimp_next=%2Fauth%2Fgame%3Fport%3D50123/);
  assert.equal((await call(env, "/auth/game?port=80&state=x")).status, 400);
});

test("a pass redeems only from the server it was made for", async () => {
  const env = fakeEnv({ RESOLVE: async (name) => (name === "play.example.com" ? ["5.6.7.8"] : []) });
  const tok = await link(env, await player(env, "discord:123456", "Atomik"));
  const res = await post(env, "/api/game/pass", { token: tok, server: "play.example.com:7788" }, "9.9.9.9");
  assert.equal(res.status, 200);
  const { pass, user } = await res.json();
  assert.deepEqual(user, { id: "123456", name: "Atomik" });
  const ok = await post(env, "/api/game/redeem", { pass }, "5.6.7.8");
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), { discord: "123456", name: "Atomik", server: "play.example.com:7788" });
  assert.equal((await post(env, "/api/game/redeem", { pass }, "6.6.6.6")).status, 403, "another server cannot use it");
  assert.equal((await post(env, "/api/game/redeem", { pass: "00".repeat(32) }, "5.6.7.8")).status, 404);
  assert.equal((await post(env, "/api/game/pass", { token: "11".repeat(32), server: "a.b:1" }, "9.9.9.9")).status, 401);
});

test("a server on the player's own network redeems from the player's address", async () => {
  const env = fakeEnv();
  const tok = await link(env, await player(env, "discord:1", "A"));
  const { pass } = await (await post(env, "/api/game/pass", { token: tok, server: "192.168.1.186:7790" }, "9.9.9.9")).json();
  assert.equal((await post(env, "/api/game/redeem", { pass }, "9.9.9.9")).status, 200);
  assert.equal((await post(env, "/api/game/redeem", { pass }, "8.8.8.8")).status, 403);
});

test("unlink and bans end the passes", async () => {
  const env = fakeEnv();
  const tok = await link(env, await player(env, "discord:7", "B"));
  const { pass } = await (await post(env, "/api/game/pass", { token: tok, server: "1.2.3.4:7788" }, "9.9.9.9")).json();
  env.sql.prepare("UPDATE users SET banned = 1 WHERE id = 'discord:7'").run();
  assert.equal((await post(env, "/api/game/redeem", { pass }, "1.2.3.4")).status, 403);
  env.sql.prepare("UPDATE users SET banned = 0 WHERE id = 'discord:7'").run();
  assert.equal((await post(env, "/api/game/redeem", { pass }, "1.2.3.4")).status, 200);
  await post(env, "/api/game/unlink", { token: tok }, "9.9.9.9");
  assert.equal((await post(env, "/api/game/redeem", { pass }, "1.2.3.4")).status, 404);
  assert.equal((await post(env, "/api/game/pass", { token: tok, server: "1.2.3.4:7788" }, "9.9.9.9")).status, 401);
});

test("a link made from another site is refused", async () => {
  const env = fakeEnv();
  const cookie = await player(env, "discord:9", "C");
  const form = new URLSearchParams({ port: "50123", state: STATE });
  const res = await call(env, "/auth/game", { method: "POST", body: form, headers: { cookie, origin: "https://evil.example", "content-type": "application/x-www-form-urlencoded" } });
  assert.equal(res.status, 403);
});
