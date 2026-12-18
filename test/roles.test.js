import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import worker from "../src/worker.js";
import { fakeEnv } from "./fake-env.js";
import { zip } from "../tools/zipwrite.mjs";

const settings = {
  ROLE_SYNC_ENABLED: "true", DISCORD_GUILD_ID: "100", DISCORD_CONTRIBUTOR_ROLE_ID: "200",
  DISCORD_CREATOR_ROLE_ID: "300", DISCORD_BOT_TOKEN: "bot-secret", GITHUB_API_TOKEN: "github-secret",
};

function addUser(env, id, githubId) {
  env.sql.prepare("INSERT INTO users (id, name, created_at) VALUES (?, ?, ?)").run(`discord:${id}`, `User ${id}`, 1);
  if (githubId) env.sql.prepare("INSERT INTO github_links (user_id, github_id, login, linked_at) VALUES (?, ?, ?, ?)")
    .run(`discord:${id}`, githubId, `user${githubId}`, 1);
}

function addResource(env, name, owner, hidden, status) {
  env.sql.prepare("INSERT INTO resources (name, owner_id, title, kind, summary, hidden, latest, created_at, updated_at) VALUES (?, ?, ?, 'server', '', ?, ?, 1, 1)")
    .run(name, `discord:${owner}`, name, hidden, status === "approved" ? "1.0.0" : "");
  env.sql.prepare(`INSERT INTO versions (name, version, status, sha256, size, unpacked, files, meta, uploaded_by, created_at)
    VALUES (?, '1.0.0', ?, '', 0, 0, 0, '{}', ?, 1)`).run(name, status, `discord:${owner}`);
}

function session(env, id) {
  const sid = `session-${id}`;
  env.sql.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)")
    .run(createHash("sha256").update(sid).digest("hex"), `discord:${id}`, Date.now() + 600000);
  return { cookie: `vimp_sid=${sid}`, origin: "https://test.example" };
}

function mockApis() {
  const members = new Map();
  const github = new Map();
  const calls = [];
  let githubStatus = 200;
  let searchOverride;
  let discordWriteStatus = 204;
  const fetch = async (input, init = {}) => {
    const url = new URL(input);
    calls.push({ url, method: init.method || "GET" });
    if (url.hostname === "api.github.com") {
      assert.equal(init.headers.authorization, "Bearer github-secret");
      if (githubStatus !== 200) return Response.json({}, { status: githubStatus });
      if (url.pathname === "/repos/VI-MP/VI-MP") return Response.json({ full_name: "VI-MP/VI-MP" });
      if (url.pathname.startsWith("/user/")) {
        const id = url.pathname.split("/").pop();
        return Response.json({ id: Number(id), login: `user${id}` });
      }
      assert.equal(url.pathname, "/search/issues");
      assert.match(url.searchParams.get("q"), /^repo:VI-MP\/VI-MP is:pr is:merged author:user\d+$/);
      const id = url.searchParams.get("q").match(/user(\d+)$/)[1];
      if (searchOverride) return Response.json(searchOverride);
      return Response.json({ total_count: github.get(id) ? 1 : 0, incomplete_results: false,
        items: github.get(id) ? [{ user: { id: Number(id) } }] : [] });
    }
    assert.equal(url.hostname, "discord.com");
    assert.equal(init.headers.authorization, "Bot bot-secret");
    const parts = url.pathname.split("/");
    const id = parts[6];
    if (!members.has(id)) return Response.json({ code: 10007 }, { status: 404 });
    const roles = members.get(id);
    if (!init.method) return Response.json({ roles: [...roles] });
    if (discordWriteStatus !== 204) return Response.json({}, { status: discordWriteStatus });
    const role = parts[8];
    if (init.method === "PUT") roles.add(role);
    else if (init.method === "DELETE") roles.delete(role);
    else assert.fail("unexpected Discord method");
    return new Response(null, { status: 204 });
  };
  return { members, github, calls, fetch, setGithubStatus: (status) => { githubStatus = status; },
    setSearch: (value) => { searchOverride = value; }, setDiscordWriteStatus: (status) => { discordWriteStatus = status; } };
}

test("scheduled sync assigns and removes roles according to verified PRs and public approved owned resources", async () => {
  const env = fakeEnv(settings);
  addUser(env, "1", "11");
  addUser(env, "2", "22");
  addUser(env, "3", null);
  addResource(env, "public", "1", 0, "approved");
  addResource(env, "hidden", "2", 1, "approved");
  addResource(env, "pending", "2", 0, "pending");
  const api = mockApis();
  api.members.set("1", new Set());
  api.members.set("2", new Set(["200", "300", "999"]));
  api.members.set("3", new Set(["200"]));
  api.github.set("11", true);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = api.fetch;
  try {
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")].sort(), ["200", "300"]);
    assert.deepEqual([...api.members.get("2")], ["999"]);
    assert.deepEqual([...api.members.get("3")], []);
    const writes = api.calls.filter((c) => c.method !== "GET").length;
    await worker.scheduled({}, env);
    assert.equal(api.calls.filter((c) => c.method !== "GET").length, writes, "already correct roles are not rewritten");

    env.sql.prepare("DELETE FROM github_links WHERE user_id = 'discord:1'").run();
    env.sql.prepare("UPDATE resources SET hidden = 1 WHERE name = 'public'").run();
    env.sql.prepare("UPDATE versions SET status = 'approved' WHERE name = 'pending'").run();
    env.sql.prepare("UPDATE resources SET latest = '1.0.0' WHERE name = 'pending'").run();
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")], [], "unlink and hidden resource remove roles");
    assert.deepEqual([...api.members.get("2")].sort(), ["300", "999"], "approval grants creator role");
    env.sql.prepare("UPDATE resources SET owner_id = 'discord:3' WHERE name = 'pending'").run();
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("2")], ["999"]);
    assert.deepEqual([...api.members.get("3")], ["300"], "ownership transfer reconciles both users");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("real publication, moderation and unlink endpoints feed the scheduled reconciliation", async () => {
  const env = fakeEnv({ ...settings, ADMINS: "discord:9" });
  addUser(env, "1", "11");
  addUser(env, "9", null);
  const ana = session(env, "1");
  const admin = session(env, "9");
  const api = mockApis();
  api.members.set("1", new Set());
  api.github.set("11", true);
  const call = (path, init) => worker.fetch(new Request(`https://test.example${path}`, init), env);
  const post = (path, data, headers) => call(path, { method: "POST", headers, body: JSON.stringify(data) });
  const pack = zip([
    ["radio/vimp-resource.json", JSON.stringify({ name: "radio", version: "1.0.0", title: "Radio",
      kind: "server", summary: "Radio", authors: ["Ana"], license: "MIT" })],
    ["radio/fxmanifest.lua", "fx_version 'cerulean'\n"],
  ]);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = api.fetch;
  try {
    assert.equal((await call("/api/versions", { method: "POST", headers: ana, body: pack })).status, 201);
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")], ["200"], "pending version does not grant creator role");
    assert.equal((await post("/api/admin/review", { name: "radio", version: "1.0.0", approve: true }, admin)).status, 200);
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")].sort(), ["200", "300"]);
    assert.equal((await post("/api/admin/resource", { name: "radio", hidden: true }, admin)).status, 200);
    assert.equal((await post("/auth/github/unlink", {}, ana)).status, 200);
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")], []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("GitHub failure never revokes contributor roles and does not block creator or unlink reconciliation", async () => {
  const env = fakeEnv(settings);
  addUser(env, "1", "11");
  addUser(env, "2", null);
  addResource(env, "public", "1", 0, "approved");
  const api = mockApis();
  api.members.set("1", new Set(["200"]));
  api.members.set("2", new Set(["200"]));
  api.setGithubStatus(503);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = api.fetch;
  try {
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")].sort(), ["200", "300"]);
    assert.deepEqual([...api.members.get("2")], []);
    api.setGithubStatus(200);
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")], ["300"], "next sweep retries after a failure");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("incomplete or mismatched GitHub results cannot change a contributor role", async () => {
  const env = fakeEnv(settings);
  addUser(env, "1", "11");
  const api = mockApis();
  api.members.set("1", new Set(["200"]));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = api.fetch;
  try {
    api.setSearch({ total_count: 0, incomplete_results: true, items: [] });
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")], ["200"]);
    api.setSearch({ total_count: 1, incomplete_results: false, items: [{ user: { id: 99 } }] });
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")], ["200"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("failed Discord writes are retried on the next sweep", async () => {
  const env = fakeEnv(settings);
  addUser(env, "1", null);
  addResource(env, "public", "1", 0, "approved");
  const api = mockApis();
  api.members.set("1", new Set(["200"]));
  api.setDiscordWriteStatus(429);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = api.fetch;
  try {
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")], ["200"]);
    api.setDiscordWriteStatus(204);
    await worker.scheduled({}, env);
    assert.deepEqual([...api.members.get("1")], ["300"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("sync is opt-in, validates configuration and advances bounded batches", async () => {
  const env = fakeEnv(settings);
  for (let i = 1; i <= 10; i++) addUser(env, String(i), null);
  const api = mockApis();
  for (let i = 1; i <= 10; i++) api.members.set(String(i), new Set(["200"]));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = api.fetch;
  try {
    await worker.scheduled({}, { ...env, ROLE_SYNC_ENABLED: "" });
    assert.equal(api.calls.length, 0);
    await assert.rejects(worker.scheduled({}, { ...env, DISCORD_CREATOR_ROLE_ID: "200" }), /configuration/);
    await worker.scheduled({}, env);
    assert.equal([...api.members.values()].filter((roles) => roles.has("200")).length, 2);
    await worker.scheduled({}, env);
    assert.equal([...api.members.values()].filter((roles) => roles.has("200")).length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
