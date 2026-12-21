import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import worker from "../src/worker.js";
import { fakeEnv } from "./fake-env.js";

const origin = "https://test.example";
const hash = (s) => createHash("sha256").update(s).digest("hex");
const call = (env, path, options = {}) => worker.fetch(new Request(origin + path, options), env);

function player(env, id) {
  const sid = `session-${id}`;
  env.sql.prepare("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)").run(id, id, Date.now());
  env.sql.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)").run(hash(sid), id, Date.now() + 600000);
  return { cookie: `vimp_sid=${sid}`, origin };
}

test("GitHub OAuth links verified identities to the same Discord session, once", async () => {
  const env = fakeEnv({ GITHUB_CLIENT_ID: "client", GITHUB_CLIENT_SECRET: "secret", PUBLISH_TOKEN: "publish" });
  const ana = player(env, "discord:1");
  const bob = player(env, "discord:2");
  const originalFetch = globalThis.fetch;
  let requests = [];
  let account = { id: 123, login: "Alice" };
  globalThis.fetch = async (input, init) => {
    requests.push({ input: String(input), init });
    if (String(input).includes("access_token")) return Response.json({ access_token: "github-token" });
    return Response.json(account);
  };
  const start = async (headers = ana) => {
    const res = await call(env, "/auth/github", { method: "POST", headers });
    assert.equal(res.status, 303);
    return new URL(res.headers.get("location"));
  };
  const done = (url, headers = ana) => call(env, `/auth/github/callback?state=${url.searchParams.get("state")}&code=abc`, { headers });
  try {
    assert.equal((await call(env, "/auth/github", { method: "POST", headers: { ...ana, origin: "https://evil.example" } })).status, 401);
    assert.equal((await call(env, "/auth/github", { method: "POST", headers: { authorization: "Bearer publish" } })).status, 401);
    const url = await start();
    assert.equal(url.origin, "https://github.com");
    const page = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    const formAction = page.match(/form-action\s+([^";]+)/);
    assert.ok(formAction && formAction[1].split(/\s+/).includes(url.origin),
      "the site's form-action CSP must permit the GitHub OAuth redirect");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("scope"), "");
    assert.equal((await done(url, bob)).status, 400);
    assert.equal(requests.length, 0);
    assert.equal((await done(url)).status, 303);
    const verifier = requests[0].init.body.get("code_verifier");
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), url.searchParams.get("code_challenge"));
    assert.equal(requests[1].init.headers.authorization, "Bearer github-token");
    assert.equal((await done(url)).status, 400, "state cannot be reused");
    const me = await (await call(env, "/api/me", { headers: ana })).json();
    assert.deepEqual(me.github, { enabled: true, login: "Alice" });
    assert.deepEqual({ ...env.sql.prepare("SELECT github_id, login FROM github_links").get() }, { github_id: "123", login: "Alice" });
    assert.equal((await done(await start())).status, 303, "relinking the same account remains possible");
    assert.equal((await done(await start(bob), bob)).status, 409, "identity cannot be claimed twice");
    account = { id: 456, login: "Other" };
    assert.equal((await done(await start(), ana)).status, 409, "existing link cannot be replaced implicitly");
    const pending = await start();
    assert.equal((await call(env, "/auth/github/unlink", { method: "POST", headers: { ...ana, origin: "https://evil.example" } })).status, 401);
    assert.equal((await call(env, "/auth/github/unlink", { method: "POST", headers: ana })).status, 200);
    assert.equal((await done(pending)).status, 400, "unlink invalidates pending authorizations");
    assert.equal(env.sql.prepare("SELECT COUNT(*) AS n FROM github_links").get().n, 0);
    const expired = await start();
    env.sql.prepare("UPDATE github_oauth_states SET expires_at = 0").run();
    assert.equal((await done(expired)).status, 400);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub linking is disabled until configured", async () => {
  const env = fakeEnv();
  const ana = player(env, "discord:1");
  assert.equal((await call(env, "/auth/github", { method: "POST", headers: ana })).status, 503);
  assert.equal((await (await call(env, "/api/me", { headers: ana })).json()).github, undefined);
});

test("GitHub errors and invalid identities do not create a link", async () => {
  const env = fakeEnv({ GITHUB_CLIENT_ID: "client", GITHUB_CLIENT_SECRET: "secret" });
  const ana = player(env, "discord:1");
  const originalFetch = globalThis.fetch;
  let response = Response.json({ error: "bad_verification_code" });
  globalThis.fetch = async (input) => String(input).includes("access_token") ? response : Response.json({ id: 0, login: "Alice" });
  const attempt = async () => {
    const start = await call(env, "/auth/github", { method: "POST", headers: ana });
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    return call(env, `/auth/github/callback?state=${state}&code=abc`, { headers: ana });
  };
  try {
    assert.equal((await attempt()).status, 502);
    response = Response.json({ access_token: "github-token" });
    assert.equal((await attempt()).status, 502);
    assert.equal(env.sql.prepare("SELECT COUNT(*) AS n FROM github_links").get().n, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unlink cancels an OAuth callback already exchanging its code", async () => {
  const env = fakeEnv({ GITHUB_CLIENT_ID: "client", GITHUB_CLIENT_SECRET: "secret" });
  const ana = player(env, "discord:1");
  const originalFetch = globalThis.fetch;
  let release, started;
  const exchanging = new Promise((resolve) => { started = resolve; });
  const wait = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (input) => {
    if (String(input).includes("access_token")) {
      started();
      await wait;
      return Response.json({ access_token: "github-token" });
    }
    return Response.json({ id: 123, login: "Alice" });
  };
  try {
    const start = await call(env, "/auth/github", { method: "POST", headers: ana });
    const state = new URL(start.headers.get("location")).searchParams.get("state");
    const path = `/auth/github/callback?state=${state}&code=abc`;
    const callback = call(env, path, { headers: ana });
    await exchanging;
    assert.equal((await call(env, path, { headers: ana })).status, 400, "claimed state cannot be replayed");
    assert.equal((await call(env, "/auth/github", { method: "POST", headers: ana })).status, 303);
    assert.equal(env.sql.prepare("SELECT COUNT(*) AS n FROM github_oauth_states").get().n, 2,
      "starting another authorization does not discard an active callback");
    assert.equal((await call(env, "/auth/github/unlink", { method: "POST", headers: ana })).status, 200);
    release();
    assert.equal((await callback).status, 409);
    assert.equal(env.sql.prepare("SELECT COUNT(*) AS n FROM github_links").get().n, 0);
  } finally {
    release();
    globalThis.fetch = originalFetch;
  }
});
