// resources.vimp.app on one Cloudflare Worker: the API (docs/API.md), the sign-in, the downloads, and the site's
// own files (public/, served by the ASSETS binding). Bindings (wrangler.toml.example): DB (D1), FILES (R2), ASSETS;
// DISCORD_CLIENT_ID; secrets DISCORD_CLIENT_SECRET, PUBLISH_TOKEN; ADMINS (user ids, comma separated).
import { linkPage, linkMake, pass as gamePass, redeem as gameRedeem, unlink as gameUnlink } from "./gamelink.js";
import { syncRoles } from "./roles.js";
import { check, compareVersions, PackageError, LIMITS, NAME_RE, VERSION_RE, PERSONAL, LICENSE_RE, TAG_RE, MEDIA_TYPE, ext } from "./package.js";

const DAY = 86400000;
const SESSION_DAYS = 30;
const UPLOADS_PER_DAY = 20;
const COOKIE = "vimp_sid";
const OFFICIAL = "vimp:official";

const SECURITY = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "x-frame-options": "DENY",
};

const json = (o, status = 200, extra = {}) =>
  new Response(JSON.stringify(o), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...SECURITY, ...extra },
  });
const fail = (status, error, more = {}) => json({ error, ...more }, status);

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (bytes) => hex(await crypto.subtle.digest("SHA-256", bytes));
const token = () => hex(crypto.getRandomValues(new Uint8Array(32)));
const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

function cookies(req) {
  const out = {};
  for (const part of (req.headers.get("cookie") || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
const setCookie = (name, value, maxAge) =>
  `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

const admins = (env) => new Set(String(env.ADMINS || "").split(",").map((s) => s.trim()).filter(Boolean));

/** Who asks: { user, admin, viaToken } or null. A cookie session counts for writes only from our own pages. */
async function who(req, env, write) {
  const auth = req.headers.get("authorization") || "";
  if (env.PUBLISH_TOKEN && auth === `Bearer ${env.PUBLISH_TOKEN}`) {
    await env.DB.prepare("INSERT OR IGNORE INTO users (id, name, created_at) VALUES (?, 'VI:MP', ?)").bind(OFFICIAL, Date.now()).run();
    return { user: { id: OFFICIAL, name: "VI:MP", avatar: "" }, admin: true, viaToken: true };
  }
  const sid = cookies(req)[COOKIE];
  if (!sid) return null;
  if (write) {
    const origin = req.headers.get("origin");
    if (origin !== new URL(req.url).origin) return null; // no cross-site writes with our cookie
  }
  const row = await env.DB.prepare(
    "SELECT u.id, u.name, u.avatar, u.banned FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?",
  ).bind(await sha256(new TextEncoder().encode(sid)), Date.now()).first();
  if (!row || row.banned) return null;
  return { user: { id: row.id, name: row.name, avatar: row.avatar }, admin: admins(env).has(row.id), viaToken: false };
}

// ---- sign-in ----------------------------------------------------------------------------------------------

async function discordStart(req, env) {
  if (!env.DISCORD_CLIENT_ID) return fail(503, "Discord sign-in is not set up on this server");
  const url = new URL(req.url);
  const state = token();
  const to = new URL("https://discord.com/oauth2/authorize");
  to.search = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/discord/callback`,
    response_type: "code",
    scope: "identify",
    state,
    prompt: "none",
  });
  return new Response(null, { status: 302, headers: { location: to.toString(), "set-cookie": setCookie("vimp_oauth", state, 600) } });
}

async function discordDone(req, env) {
  const url = new URL(req.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (!state || !code || state !== cookies(req).vimp_oauth) return fail(400, "the sign-in did not come back as it left: try again");
  const tok = await fetch("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: "authorization_code",
      code,
      redirect_uri: `${url.origin}/auth/discord/callback`,
    }),
  });
  if (!tok.ok) return fail(502, "Discord did not accept the sign-in");
  const { access_token } = await tok.json();
  const me = await fetch("https://discord.com/api/users/@me", { headers: { authorization: `Bearer ${access_token}` } });
  if (!me.ok) return fail(502, "Discord did not say who you are");
  const d = await me.json();
  const id = `discord:${d.id}`;
  const name = String(d.global_name || d.username || "player").slice(0, 48);
  const avatar = d.avatar ? `https://cdn.discordapp.com/avatars/${d.id}/${d.avatar}.png?size=64` : "";
  return signIn(env, id, name, avatar, cookies(req).vimp_next || "");
}

async function signIn(env, id, name, avatar, next = "") {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO users (id, name, avatar, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, avatar = excluded.avatar",
  ).bind(id, name, avatar, now).run();
  const u = await env.DB.prepare("SELECT banned FROM users WHERE id = ?").bind(id).first();
  if (u && u.banned) return fail(403, "this account cannot sign in here");
  const sid = token();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(now),
    env.DB.prepare("INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)")
      .bind(await sha256(new TextEncoder().encode(sid)), id, now + SESSION_DAYS * DAY),
  ]);
  // Back where the sign-in was asked for: only the game link's page (gamelink.js), else the player's page.
  const h = new Headers({ location: /^\/auth\/game\?port=\d{4,5}&state=[0-9a-f]{32,64}$/.test(next) ? next : "/#/mine" });
  h.append("set-cookie", setCookie(COOKIE, sid, SESSION_DAYS * 86400));
  h.append("set-cookie", setCookie("vimp_next", "", 0));
  h.append("set-cookie", setCookie("vimp_oauth", "", 0));
  return new Response(null, { status: 302, headers: h });
}

async function signOut(req, env) {
  const sid = cookies(req)[COOKIE];
  if (sid) await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256(new TextEncoder().encode(sid))).run();
  return json({ ok: true }, 200, { "set-cookie": setCookie(COOKIE, "", 0) });
}

// ---- GitHub account link ----------------------------------------------------------------------------------

async function githubStart(req, env) {
  const me = await who(req, env, true);
  if (!me || me.viaToken || !me.user.id.startsWith("discord:")) return fail(401, "sign in with Discord first");
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return fail(503, "GitHub linking is not set up on this server");
  const state = token();
  const verifier = token();
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = btoa(String.fromCharCode(...digest)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const sid = await sha256(new TextEncoder().encode(cookies(req)[COOKIE]));
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM github_oauth_states WHERE ABS(expires_at) < ?").bind(now),
    env.DB.prepare("INSERT INTO github_oauth_states (id, session_id, user_id, verifier, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(await sha256(new TextEncoder().encode(state)), sid, me.user.id, verifier, now + 600000),
  ]);
  const to = new URL("https://github.com/login/oauth/authorize");
  to.search = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID,
    redirect_uri: `${new URL(req.url).origin}/auth/github/callback`,
    state,
    scope: "",
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return new Response(null, { status: 303, headers: { location: to.toString(), "cache-control": "no-store" } });
}

async function githubDone(req, env) {
  const me = await who(req, env, false);
  if (!me || me.viaToken || !me.user.id.startsWith("discord:")) return fail(401, "sign in with the same Discord session first");
  const url = new URL(req.url);
  const state = url.searchParams.get("state");
  if (!state || !/^[0-9a-f]{64}$/.test(state)) return fail(400, "invalid GitHub authorization state");
  const sid = await sha256(new TextEncoder().encode(cookies(req)[COOKIE]));
  const saved = await env.DB.prepare(
    `UPDATE github_oauth_states SET expires_at = -expires_at
     WHERE id = ? AND session_id = ? AND user_id = ? AND expires_at > ? RETURNING verifier`,
  ).bind(await sha256(new TextEncoder().encode(state)), sid, me.user.id, Date.now()).first();
  if (!saved) return fail(400, "GitHub authorization expired or does not match this session");
  const code = url.searchParams.get("code");
  if (!code) return fail(400, "GitHub authorization was not completed");
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) return fail(503, "GitHub linking is not set up on this server");
  const tok = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GITHUB_CLIENT_ID, client_secret: env.GITHUB_CLIENT_SECRET, code, code_verifier: saved.verifier,
      redirect_uri: `${url.origin}/auth/github/callback`,
    }),
  });
  if (!tok.ok) return fail(502, "GitHub did not accept the authorization");
  const result = await tok.json();
  if (typeof result.access_token !== "string" || !result.access_token) return fail(502, "GitHub did not provide an access token");
  const response = await fetch("https://api.github.com/user", {
    headers: { authorization: `Bearer ${result.access_token}`, accept: "application/vnd.github+json", "user-agent": "vimp-resources" },
  });
  if (!response.ok) return fail(502, "GitHub did not say who you are");
  const account = await response.json();
  if (!Number.isSafeInteger(account.id) || account.id <= 0 || typeof account.login !== "string" || !/^[a-z\d-]{1,39}$/i.test(account.login))
    return fail(502, "GitHub returned an invalid account");
  const id = String(account.id);
  const owner = await env.DB.prepare("SELECT user_id FROM github_links WHERE github_id = ?").bind(id).first();
  if (owner && owner.user_id !== me.user.id) return fail(409, "this GitHub account is already linked to another Discord account");
  // The UNIQUE constraint also prevents concurrent attempts from linking one GitHub account twice.
  const stateId = await sha256(new TextEncoder().encode(state));
  const active = `EXISTS (
    SELECT 1 FROM github_oauth_states o JOIN sessions s ON s.id = o.session_id AND s.user_id = o.user_id
    JOIN users u ON u.id = o.user_id
    WHERE o.id = ? AND o.session_id = ? AND o.user_id = ? AND o.expires_at < 0 AND -o.expires_at > ?
      AND s.expires_at > ? AND u.banned = 0
  )`;
  const now = Date.now();
  const linked = await env.DB.prepare(
    `INSERT INTO github_links (user_id, github_id, login, linked_at)
     SELECT ?, ?, ?, ? WHERE ${active}
     ON CONFLICT DO NOTHING RETURNING user_id`,
  ).bind(me.user.id, id, account.login, now, stateId, sid, me.user.id, now, now).first();
  if (!linked) {
    const updated = await env.DB.prepare(
      `UPDATE github_links SET login = ?, linked_at = ? WHERE user_id = ? AND github_id = ? AND ${active} RETURNING user_id`,
    ).bind(account.login, now, me.user.id, id, stateId, sid, me.user.id, now, now).first();
    if (!updated) return fail(409, "GitHub authorization was cancelled or the account is already linked");
  }
  await env.DB.prepare("DELETE FROM github_oauth_states WHERE id = ?").bind(stateId).run();
  return new Response(null, { status: 303, headers: { location: "/#/mine", "cache-control": "no-store", ...SECURITY } });
}

async function githubUnlink(req, env) {
  const me = await who(req, env, true);
  if (!me || me.viaToken || !me.user.id.startsWith("discord:")) return fail(401, "sign in with Discord first");
  await env.DB.batch([
    env.DB.prepare("DELETE FROM github_links WHERE user_id = ?").bind(me.user.id),
    env.DB.prepare("DELETE FROM github_oauth_states WHERE user_id = ?").bind(me.user.id),
  ]);
  return json({ ok: true });
}

// ---- reading ----------------------------------------------------------------------------------------------

/** A version's pictures, as this server's addresses: { cover, screenshots } from its vimp-resource.json (`meta`, the
 * JSON text or the object). upload() keeps them in R2 as "<name>/<version>/cover.<ext>" and "shot-N.<ext>". */
function mediaOf(name, version, meta) {
  const m = typeof meta === "string" ? parse(meta, {}) : meta || {};
  const url = (role, path) => {
    const x = ext(path);
    return MEDIA_TYPE[x] ? `/media/${name}/${version}/${role}.${x === "jpeg" ? "jpg" : x}` : undefined;
  };
  const cover = typeof m.cover === "string" ? url("cover", m.cover) : undefined;
  const screenshots = Array.isArray(m.screenshots)
    ? m.screenshots.map((p, i) => (typeof p === "string" ? url(`shot-${i + 1}`, p) : undefined)).filter(Boolean)
    : [];
  return { cover, screenshots };
}

const resourceOut = (r) => ({
  name: r.name, title: r.title, kind: r.kind, personal: PERSONAL.includes(r.kind), summary: r.summary,
  authors: parse(r.authors, []), tags: parse(r.tags, []), license: r.license, homepage: r.homepage,
  official: !!r.official, latest: r.latest, downloads: r.downloads, owner: r.owner_name || undefined,
  cover: r.latest_meta ? mediaOf(r.name, r.latest, r.latest_meta).cover : undefined,
  updatedAt: r.updated_at,
});
const versionOut = (v, name) => ({
  version: v.version, status: v.status, sha256: v.sha256, size: v.size, unpacked: v.unpacked, files: v.files,
  minVimp: v.min_vimp || undefined, dependencies: parse(v.dependencies, []), convars: parse(v.convars, []),
  page: v.page || undefined, createdAt: v.created_at, reason: v.reason || undefined,
  url: `/dl/${name}/${v.version}.zip`,
  ...(v.meta ? mediaOf(name, v.version, v.meta) : {}),
});

async function list(req, env) {
  const q = new URL(req.url).searchParams;
  const where = ["r.hidden = 0", "r.latest != ''"];
  const args = [];
  const kind = q.get("kind");
  if (kind === "personal") where.push("r.kind IN ('page', 'theme')");
  else if (kind) { where.push("r.kind = ?"); args.push(kind); }
  if (q.get("official") === "1") where.push("r.official = 1");
  const text = (q.get("q") || "").trim().slice(0, 64);
  if (text) {
    where.push("(r.name LIKE ? ESCAPE '\\' OR r.title LIKE ? ESCAPE '\\' OR r.summary LIKE ? ESCAPE '\\' OR r.tags LIKE ? ESCAPE '\\')");
    const like = `%${text.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
    args.push(like, like, like, like);
  }
  const offset = Math.max(0, Math.min(10000, Number(q.get("offset")) || 0));
  const { results } = await env.DB.prepare(
    `SELECT r.*, u.name AS owner_name, v.meta AS latest_meta FROM resources r JOIN users u ON u.id = r.owner_id
     LEFT JOIN versions v ON v.name = r.name AND v.version = r.latest WHERE ${where.join(" AND ")}
     ORDER BY r.official DESC, r.downloads DESC, r.updated_at DESC LIMIT 100 OFFSET ?`,
  ).bind(...args, offset).all();
  return json({ resources: results.map(resourceOut) });
}

async function one(req, env, name) {
  const me = await who(req, env, false);
  const r = await env.DB.prepare("SELECT r.*, u.name AS owner_name FROM resources r JOIN users u ON u.id = r.owner_id WHERE r.name = ?")
    .bind(name).first();
  const mine = r && me && (me.admin || me.user.id === r.owner_id);
  if (!r || (!mine && (r.hidden || !r.latest))) return fail(404, "no such resource");
  const { results } = await env.DB.prepare(
    `SELECT * FROM versions WHERE name = ? ${mine ? "" : "AND status = 'approved'"} ORDER BY created_at DESC LIMIT 100`,
  ).bind(name).all();
  results.sort((a, b) => compareVersions(b.version, a.version));
  const edited = mine ? Object.keys(await editsOf(env, name)) : undefined;
  const top = results.find((v) => v.version === r.latest);
  const pictures = top ? mediaOf(name, top.version, top.meta) : { cover: undefined, screenshots: [] };
  return json({
    resource: { ...resourceOut(r), ...pictures, readme: r.readme, hidden: mine ? !!r.hidden : undefined, edited },
    versions: results.map((v) => versionOut(v, name)), mine: !!mine, admin: !!(me && me.admin),
  });
}

/** The launcher's list: every resource with an approved version, its newest, with what installing it needs. */
async function catalog(env) {
  const { results } = await env.DB.prepare(
    `SELECT r.name, r.title, r.kind, r.summary, r.official, r.downloads, r.tags, v.version, v.sha256, v.size, v.min_vimp,
            v.dependencies, v.convars, v.page, v.meta
     FROM resources r JOIN versions v ON v.name = r.name AND v.version = r.latest
     WHERE r.hidden = 0 AND v.status = 'approved' ORDER BY r.official DESC, r.downloads DESC`,
  ).all();
  return json({
    format: 1,
    resources: results.map((r) => ({
      name: r.name, title: r.title, kind: r.kind, personal: PERSONAL.includes(r.kind), summary: r.summary,
      official: !!r.official, downloads: r.downloads, tags: parse(r.tags, []), version: r.version, sha256: r.sha256,
      size: r.size, minVimp: r.min_vimp || undefined, dependencies: parse(r.dependencies, []), convars: parse(r.convars, []),
      page: r.page || undefined, url: `/dl/${r.name}/${r.version}.zip`, cover: mediaOf(r.name, r.version, r.meta).cover,
    })),
  }, 200, { "cache-control": "public, max-age=60", "access-control-allow-origin": "*" });
}

async function download(req, env, name, version) {
  const v = await env.DB.prepare("SELECT v.status, v.sha256, r.hidden, r.owner_id FROM versions v JOIN resources r ON r.name = v.name WHERE v.name = ? AND v.version = ?")
    .bind(name, version).first();
  if (!v) return fail(404, "no such version");
  if (v.status !== "approved" || v.hidden) {
    const me = await who(req, env, false);
    if (!me || !(me.admin || me.user.id === v.owner_id)) return fail(404, "no such version");
  }
  const obj = await env.FILES.get(`${name}/${version}.zip`);
  if (!obj) return fail(404, "the file is missing");
  if (v.status === "approved") await env.DB.prepare("UPDATE resources SET downloads = downloads + 1 WHERE name = ?").bind(name).run();
  return new Response(obj.body, {
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${name}-${version}.zip"`,
      "x-sha256": v.sha256,
      "cache-control": v.status === "approved" ? "public, max-age=31536000, immutable" : "no-store",
      ...SECURITY,
    },
  });
}

/** A version's cover or screenshot. Like its zip: anyone for an approved version, its owner and the admins otherwise. */
async function picture(req, env, name, version, file) {
  const v = await env.DB.prepare("SELECT v.status, r.hidden, r.owner_id FROM versions v JOIN resources r ON r.name = v.name WHERE v.name = ? AND v.version = ?")
    .bind(name, version).first();
  if (!v) return fail(404, "no such picture");
  const open = v.status === "approved" && !v.hidden;
  if (!open) {
    const me = await who(req, env, false);
    if (!me || !(me.admin || me.user.id === v.owner_id)) return fail(404, "no such picture");
  }
  const obj = await env.FILES.get(`${name}/${version}/${file}`);
  if (!obj) return fail(404, "no such picture");
  return new Response(obj.body, {
    headers: {
      "content-type": MEDIA_TYPE[ext(file)] || "application/octet-stream",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": open ? "public, max-age=31536000, immutable" : "no-store",
      ...SECURITY,
    },
  });
}

// ---- writing ----------------------------------------------------------------------------------------------

/** The approved versions decide the resource's newest one, and its page shows that version's metadata. */
async function refreshLatest(env, name) {
  const { results } = await env.DB.prepare("SELECT version, meta, readme FROM versions WHERE name = ? AND status = 'approved'").bind(name).all();
  results.sort((a, b) => compareVersions(b.version, a.version));
  const top = results[0];
  if (!top) {
    await env.DB.prepare("UPDATE resources SET latest = '', updated_at = ? WHERE name = ?").bind(Date.now(), name).run();
    return;
  }
  const m = { ...parse(top.meta, {}), readme: top.readme || "", ...(await editsOf(env, name)) };
  await env.DB.prepare(
    "UPDATE resources SET latest = ?, title = ?, summary = ?, authors = ?, tags = ?, license = ?, homepage = ?, readme = ?, updated_at = ? WHERE name = ?",
  ).bind(top.version, m.title, m.summary, JSON.stringify(m.authors || []), JSON.stringify(m.tags || []), m.license || "",
    m.homepage || "", m.readme || "", Date.now(), name).run();
}

async function editsOf(env, name) {
  const row = await env.DB.prepare("SELECT fields FROM resource_edits WHERE name = ?").bind(name).first();
  return row ? parse(row.fields, {}) : {};
}

const oneLine = (s, min, max) => typeof s === "string" && s.trim().length >= min && s.length <= max && !/[\r\n]/.test(s);
/** The fields of a page that can be changed, with what each takes (as in vimp-resource.json, docs/FORMAT.md): [value] or an error. */
const EDITABLE = {
  title: (v) => (oneLine(v, 1, 48) ? [v.trim()] : "title: 1 to 48 characters, one line"),
  summary: (v) => (oneLine(v, 1, 140) ? [v.trim()] : "summary: 1 to 140 characters, one line"),
  homepage: (v) => (typeof v === "string" && /^https:\/\/[^\s<>"]{3,200}$/.test(v.trim()) ? [v.trim()] : "homepage: an https:// address"),
  license: (v) => (typeof v === "string" && LICENSE_RE.test(v.trim()) ? [v.trim()] : "license: an SPDX id (MIT, GPL-3.0-only, ...) or proprietary"),
  authors: (v) => (Array.isArray(v) && v.length >= 1 && v.length <= 8 && v.every((a) => oneLine(a, 1, 48)) ? [v.map((a) => a.trim())] : "authors: 1 to 8 names"),
  tags: (v) => (Array.isArray(v) && v.length <= 8 && v.every((t) => typeof t === "string" && TAG_RE.test(t)) ? [v] : "tags: up to 8 lowercase words"),
  readme: (v) => (typeof v === "string" && v.length <= 20000 ? [v.replace(/\r\n?/g, "\n")] : "readme: 20000 characters at most"),
};

/**
 * POST /api/resource: its owner or an admin changes what its page shows. `fields`: a value sets it, null takes the
 * change out (back to the package's). Admins can also set `official`, `hidden` and `owner` (a user id).
 */
async function editResource(req, env) {
  const me = await who(req, env, true);
  if (!me || me.viaToken) return fail(401, "sign in first");
  const b = parse(await req.text(), {});
  const r = typeof b.name === "string" && (await env.DB.prepare("SELECT owner_id FROM resources WHERE name = ?").bind(b.name).first());
  if (!r) return fail(404, "no such resource");
  if (!me.admin && r.owner_id !== me.user.id) return fail(403, "only its owner or an admin can change it");
  const asAdmin = ["official", "hidden", "owner"].filter((k) => b[k] !== undefined);
  if (asAdmin.length && !me.admin) return fail(403, `admins only: ${asAdmin.join(", ")}`);
  const edits = await editsOf(env, b.name);
  const problems = [];
  for (const [k, v] of Object.entries(b.fields && typeof b.fields === "object" ? b.fields : {})) {
    if (!EDITABLE[k]) { problems.push(`${k}: cannot be changed here`); continue; }
    if (v === null) { delete edits[k]; continue; }
    const out = EDITABLE[k](v);
    if (Array.isArray(out)) edits[k] = out[0];
    else problems.push(out);
  }
  if (b.owner !== undefined && !(typeof b.owner === "string" && (await env.DB.prepare("SELECT 1 FROM users WHERE id = ?").bind(b.owner).first())))
    problems.push("owner: no such user");
  if (problems.length) return fail(422, "nothing was changed", { problems });
  const now = Date.now();
  const stmts = [env.DB.prepare(
    `INSERT INTO resource_edits (name, fields, edited_by, edited_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET fields = excluded.fields, edited_by = excluded.edited_by, edited_at = excluded.edited_at`,
  ).bind(b.name, JSON.stringify(edits), me.user.id, now)];
  if (typeof b.official === "boolean") stmts.push(env.DB.prepare("UPDATE resources SET official = ? WHERE name = ?").bind(b.official ? 1 : 0, b.name));
  if (typeof b.hidden === "boolean") stmts.push(env.DB.prepare("UPDATE resources SET hidden = ? WHERE name = ?").bind(b.hidden ? 1 : 0, b.name));
  if (typeof b.owner === "string") stmts.push(env.DB.prepare("UPDATE resources SET owner_id = ? WHERE name = ?").bind(b.owner, b.name));
  await env.DB.batch(stmts);
  await refreshLatest(env, b.name);
  return json({ ok: true, edited: Object.keys(edits) });
}

async function upload(req, env) {
  const me = await who(req, env, true);
  if (!me) return fail(401, "sign in first");
  const declared = Number(req.headers.get("content-length") || 0);
  if (declared > LIMITS.zip) return fail(413, `the zip is over ${LIMITS.zip / 1048576} MB`);
  const buf = new Uint8Array(await req.arrayBuffer());
  if (buf.length > LIMITS.zip) return fail(413, `the zip is over ${LIMITS.zip / 1048576} MB`);
  if (!me.viaToken) {
    const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM versions WHERE uploaded_by = ? AND created_at > ?")
      .bind(me.user.id, Date.now() - DAY).first();
    if (n.n >= UPLOADS_PER_DAY) return fail(429, `${UPLOADS_PER_DAY} uploads a day at most`);
  }
  let pkg;
  try {
    pkg = await check(buf);
  } catch (e) {
    if (e instanceof PackageError) return fail(422, "the package was refused", { problems: e.problems });
    throw e;
  }
  const m = pkg.meta;
  const now = Date.now();
  const existing = await env.DB.prepare("SELECT owner_id, kind, readme FROM resources WHERE name = ?").bind(m.name).first();
  if (existing && existing.owner_id !== me.user.id && !me.admin) return fail(403, `the name ${m.name} belongs to someone else`);
  if (existing && existing.kind !== m.kind) return fail(409, `${m.name} is a ${existing.kind} resource: its kind cannot change`);
  if (await env.DB.prepare("SELECT 1 FROM versions WHERE name = ? AND version = ?").bind(m.name, m.version).first())
    return fail(409, `${m.name} ${m.version} is already published: raise the version`);
  const sum = await sha256(buf);
  await env.FILES.put(`${m.name}/${m.version}.zip`, buf, { httpMetadata: { contentType: "application/zip" }, customMetadata: { sha256: sum } });
  for (const x of pkg.media) {
    await env.FILES.put(`${m.name}/${m.version}/${x.role}.${x.ext}`, x.bytes, { httpMetadata: { contentType: x.type } });
  }
  const status = me.admin ? "approved" : "pending";
  const stmts = [];
  if (!existing) {
    stmts.push(env.DB.prepare(
      `INSERT INTO resources (name, owner_id, title, kind, summary, readme, authors, tags, license, homepage, official, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(m.name, me.user.id, m.title, m.kind, m.summary, pkg.readme.slice(0, 20000), JSON.stringify(m.authors), JSON.stringify(m.tags || []),
      m.license, m.homepage || "", me.viaToken ? 1 : 0, now, now));
  }
  stmts.push(env.DB.prepare(
    `INSERT INTO versions (name, version, status, sha256, size, unpacked, files, min_vimp, dependencies, convars, page, meta, readme,
      uploaded_by, created_at, reviewed_by, reviewed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(m.name, m.version, status, sum, buf.length, pkg.size, pkg.files, m.minVimp || "", JSON.stringify(m.dependencies || []),
    JSON.stringify(m.convars || []), m.page || "", JSON.stringify(m), pkg.readme.slice(0, 20000), me.user.id, now, status === "approved" ? me.user.id : "",
    status === "approved" ? now : 0));
  await env.DB.batch(stmts);
  if (status === "approved") await refreshLatest(env, m.name);
  return json({ name: m.name, version: m.version, status, sha256: sum }, 201);
}

async function report(req, env) {
  const me = await who(req, env, true);
  if (!me) return fail(401, "sign in first");
  const b = parse(await req.text(), {});
  const reason = String(b.reason || "").trim().slice(0, 1000);
  if (!NAME_RE.test(b.name || "") || !reason) return fail(400, "need name and reason");
  await env.DB.prepare("INSERT INTO reports (name, version, user_id, reason, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(b.name, VERSION_RE.test(b.version || "") ? b.version : "", me.user.id, reason, Date.now()).run();
  return json({ ok: true }, 201);
}

async function mine(req, env) {
  const me = await who(req, env, false);
  if (!me) return fail(401, "sign in first");
  const { results: res } = await env.DB.prepare("SELECT * FROM resources WHERE owner_id = ? ORDER BY updated_at DESC").bind(me.user.id).all();
  const { results: vers } = await env.DB.prepare(
    "SELECT v.* FROM versions v JOIN resources r ON r.name = v.name WHERE r.owner_id = ? ORDER BY v.created_at DESC",
  ).bind(me.user.id).all();
  return json({
    resources: res.map((r) => ({ ...resourceOut(r), hidden: !!r.hidden, versions: vers.filter((v) => v.name === r.name).map((v) => versionOut(v, r.name)) })),
  });
}

// ---- moderation -------------------------------------------------------------------------------------------

async function adminOnly(req, env, write) {
  const me = await who(req, env, write);
  return me && me.admin ? me : null;
}

async function queue(env) {
  const { results } = await env.DB.prepare(
    `SELECT v.*, r.title, r.kind, r.official, u.name AS uploader FROM versions v JOIN resources r ON r.name = v.name
     JOIN users u ON u.id = v.uploaded_by WHERE v.status = 'pending' ORDER BY v.created_at LIMIT 200`,
  ).all();
  const { results: reports } = await env.DB.prepare(
    "SELECT p.*, u.name AS user_name FROM reports p JOIN users u ON u.id = p.user_id WHERE p.resolved = 0 ORDER BY p.created_at LIMIT 200",
  ).all();
  return json({
    pending: results.map((v) => ({ ...versionOut(v, v.name), name: v.name, title: v.title, kind: v.kind, uploader: v.uploader, meta: parse(v.meta, {}) })),
    reports: reports.map((p) => ({ id: p.id, name: p.name, version: p.version, user: p.user_name, reason: p.reason, createdAt: p.created_at })),
  });
}

async function review(req, env, me) {
  const b = parse(await req.text(), {});
  const v = await env.DB.prepare("SELECT status, meta FROM versions WHERE name = ? AND version = ?").bind(b.name, b.version).first();
  if (!v) return fail(404, "no such version");
  const approve = b.approve === true;
  const reason = String(b.reason || "").slice(0, 500);
  if (!approve && !reason) return fail(400, "say why it is rejected");
  await env.DB.prepare("UPDATE versions SET status = ?, reviewed_by = ?, reviewed_at = ?, reason = ? WHERE name = ? AND version = ?")
    .bind(approve ? "approved" : "rejected", me.user.id, Date.now(), approve ? "" : reason, b.name, b.version).run();
  await refreshLatest(env, b.name);
  return json({ ok: true });
}

async function setResource(req, env) {
  const b = parse(await req.text(), {});
  if (!(await env.DB.prepare("SELECT 1 FROM resources WHERE name = ?").bind(b.name).first())) return fail(404, "no such resource");
  if (typeof b.official === "boolean") await env.DB.prepare("UPDATE resources SET official = ? WHERE name = ?").bind(b.official ? 1 : 0, b.name).run();
  if (typeof b.hidden === "boolean") await env.DB.prepare("UPDATE resources SET hidden = ? WHERE name = ?").bind(b.hidden ? 1 : 0, b.name).run();
  return json({ ok: true });
}

async function resolveReport(req, env) {
  const b = parse(await req.text(), {});
  await env.DB.prepare("UPDATE reports SET resolved = 1 WHERE id = ?").bind(Number(b.id) || 0).run();
  return json({ ok: true });
}

/** Every resource, hidden ones and ones with no approved version too, for the admins' page. */
async function allResources(env) {
  const { results } = await env.DB.prepare(
    `SELECT r.*, u.name AS owner_name,
            (SELECT COUNT(*) FROM versions v WHERE v.name = r.name) AS versions,
            (SELECT COUNT(*) FROM versions v WHERE v.name = r.name AND v.status = 'pending') AS pending
     FROM resources r JOIN users u ON u.id = r.owner_id ORDER BY r.official DESC, r.name`,
  ).all();
  const { results: users } = await env.DB.prepare(
    `SELECT u.id, u.name, u.banned, u.created_at, (SELECT COUNT(*) FROM resources r WHERE r.owner_id = u.id) AS resources
     FROM users u ORDER BY u.created_at DESC LIMIT 500`,
  ).all();
  return json({
    resources: results.map((r) => ({ ...resourceOut(r), ownerId: r.owner_id, hidden: !!r.hidden, versions: r.versions, pending: r.pending })),
    users: users.map((u) => ({ id: u.id, name: u.name, banned: !!u.banned, admin: admins(env).has(u.id), resources: u.resources, createdAt: u.created_at })),
  });
}

async function ban(req, env) {
  const b = parse(await req.text(), {});
  if (typeof b.user !== "string" || b.user === OFFICIAL) return fail(400, "need user");
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET banned = ? WHERE id = ?").bind(b.banned === false ? 0 : 1, b.user),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(b.user),
  ]);
  return json({ ok: true });
}

// ---- routing ----------------------------------------------------------------------------------------------

export default {
  async scheduled(_controller, env) {
    await syncRoles(env);
  },
  async fetch(req, env) {
    const url = new URL(req.url);
    const p = url.pathname;
    const m = req.method;
    try {
      if (p === "/api/catalog" && m === "GET") return await catalog(env);
      if (p === "/api/resources" && m === "GET") return await list(req, env);
      let r = p.match(/^\/api\/resources\/([a-z0-9_-]{2,48})$/);
      if (r && m === "GET") return await one(req, env, r[1]);
      r = p.match(/^\/dl\/([a-z0-9_-]{2,48})\/([0-9a-z.-]{5,40})\.zip$/);
      if (r && m === "GET") return VERSION_RE.test(r[2]) ? await download(req, env, r[1], r[2]) : fail(404, "no such version");
      r = p.match(/^\/media\/([a-z0-9_-]{2,48})\/([0-9a-z.-]{5,40})\/((?:cover|shot-[1-8])\.(?:png|jpg|webp))$/);
      if (r && m === "GET") return VERSION_RE.test(r[2]) ? await picture(req, env, r[1], r[2], r[3]) : fail(404, "no such picture");
      if (p === "/api/me" && m === "GET") {
        const me = await who(req, env, false);
        if (!me) return json({ user: null });
        if (!me.viaToken && me.user.id.startsWith("discord:") && env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET) {
          const link = await env.DB.prepare("SELECT login FROM github_links WHERE user_id = ?").bind(me.user.id).first();
          return json({ user: me.user, admin: me.admin, github: { enabled: true, login: link ? link.login : null } });
        }
        return json({ user: me.user, admin: me.admin });
      }
      if (p === "/api/mine" && m === "GET") return await mine(req, env);
      if (p === "/api/versions" && m === "POST") return await upload(req, env);
      if (p === "/api/report" && m === "POST") return await report(req, env);
      if (p === "/api/resource" && m === "POST") return await editResource(req, env);
      if (p === "/auth/discord" && m === "GET") return await discordStart(req, env);
      if (p === "/auth/discord/callback" && m === "GET") return await discordDone(req, env);
      if (p === "/auth/github" && m === "POST") return await githubStart(req, env);
      if (p === "/auth/github/callback" && m === "GET") return await githubDone(req, env);
      if (p === "/auth/github/unlink" && m === "POST") return await githubUnlink(req, env);
      if (p === "/auth/game" && m === "GET") return await linkPage(req, env, who, setCookie);
      if (p === "/auth/game" && m === "POST") return await linkMake(req, env, who);
      if (p === "/api/game/pass" && m === "POST") return await gamePass(req, env, json, fail);
      if (p === "/api/game/redeem" && m === "POST") return await gameRedeem(req, env, json, fail);
      if (p === "/api/game/unlink" && m === "POST") return await gameUnlink(req, env, json);
      if (p === "/auth/fluxer") return fail(501, "Fluxer sign-in is coming: use Discord for now");
      if (p === "/auth/logout" && m === "POST") return await signOut(req, env);
      if (p.startsWith("/api/admin/")) {
        const write = m !== "GET";
        const me = await adminOnly(req, env, write);
        if (!me) return fail(403, "admins only");
        if (p === "/api/admin/queue" && m === "GET") return await queue(env);
        if (p === "/api/admin/all" && m === "GET") return await allResources(env);
        if (p === "/api/admin/review" && m === "POST") return await review(req, env, me);
        if (p === "/api/admin/resource" && m === "POST") return await setResource(req, env);
        if (p === "/api/admin/report" && m === "POST") return await resolveReport(req, env);
        if (p === "/api/admin/ban" && m === "POST") return await ban(req, env);
      }
      if (p.startsWith("/api/") || p.startsWith("/auth/") || p.startsWith("/dl/") || p.startsWith("/media/")) return fail(404, "not found");
      return env.ASSETS ? env.ASSETS.fetch(req) : fail(404, "not found");
    } catch (e) {
      console.error(e && e.stack || e);
      return fail(500, "something went wrong");
    }
  },
};
