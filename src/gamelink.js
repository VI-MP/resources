// A player's Discord account, proven to the game servers they join (docs/GAME-LINK.md).
//
// 1. Once per PC, the launcher links itself: it opens /auth/game in the browser (Discord sign-in, then a button),
//    and gets back a link token on its own loopback address. Only the token's SHA-256 is kept here.
// 2. Before it starts the game for a server, the launcher trades the token for a pass bound to that server's
//    address (`host:port`, as the player dialed it), good for a day.
// 3. The game says the pass to the server; the server redeems it here and learns the player's Discord id. A pass
//    only redeems from the address it was made for: a server that got it cannot use it at another one.

const PASS_HOURS = 24;
const LINKS_PER_USER = 10;
const HEX = /^[0-9a-f]{64}$/;

const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha = async (s) => hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const random = () => hex(crypto.getRandomValues(new Uint8Array(32)));

let tablesMade = false;
/** The tables, made on first use too, so a database older than this code needs no step by hand. */
export async function tables(env) {
  if (tablesMade) return;
  await env.DB.batch([
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS game_links (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, created_at INTEGER NOT NULL, used_at INTEGER NOT NULL DEFAULT 0)",
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS game_links_user ON game_links(user_id)"),
    env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS game_passes (id TEXT PRIMARY KEY, link_id TEXT NOT NULL, user_id TEXT NOT NULL, server TEXT NOT NULL, player_ip TEXT NOT NULL, expires_at INTEGER NOT NULL)",
    ),
    env.DB.prepare("CREATE INDEX IF NOT EXISTS game_passes_link ON game_passes(link_id)"),
  ]);
  tablesMade = true;
}

// ---- addresses ------------------------------------------------------------------------------------------------

/** "host:port" as a player dials it, made plain: lower case, IPv6 in brackets. null if it is not one. */
export function serverAddress(s) {
  s = String(s || "").trim().toLowerCase();
  let host, port;
  const v6 = s.match(/^\[([0-9a-f:.]+)\]:(\d{1,5})$/);
  if (v6) {
    host = canonIp(v6[1]);
    if (!host) return null;
    port = v6[2];
    host = `[${host}]`;
  } else {
    const m = s.match(/^([a-z0-9.-]{1,253}):(\d{1,5})$/);
    if (!m) return null;
    [, host, port] = m;
    if (/^[0-9.]+$/.test(host) && !canonIp(host)) return null;
    if (!/^[0-9.]+$/.test(host) && !/^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(host)) return null;
  }
  const p = Number(port);
  if (p < 1 || p > 65535) return null;
  return `${host}:${p}`;
}

/** An IP address in one spelling (IPv6 with its eight groups written out), or null. */
export function canonIp(s) {
  s = String(s || "").trim().toLowerCase();
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const parts = s.split(".").map(Number);
    return parts.every((n) => n <= 255) ? parts.join(".") : null;
  }
  if (!/^[0-9a-f:.]+$/.test(s) || !s.includes(":")) return null;
  const v4 = s.match(/:(\d{1,3}(\.\d{1,3}){3})$/);
  if (v4) {
    const ip = canonIp(v4[1]);
    if (!ip) return null;
    const n = ip.split(".").map(Number);
    s = s.slice(0, -v4[1].length) + `${((n[0] << 8) | n[1]).toString(16)}:${((n[2] << 8) | n[3]).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups;
  if (halves.length === 2) {
    const fill = 8 - left.length - right.length;
    if (fill < 0) return null;
    groups = [...left, ...Array(fill).fill("0"), ...right];
  } else {
    groups = left;
  }
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, "0")).join(":");
}

/** Loopback, private, link-local or carrier-grade NAT: an address only reachable from near the player. */
export function nearby(ip) {
  if (ip.includes(":")) {
    return ip === "0000:0000:0000:0000:0000:0000:0000:0001" || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip);
  }
  const [a, b] = ip.split(".").map(Number);
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a === 0;
}

/** A name's addresses (A and AAAA), through DNS over HTTPS. Tests set env.RESOLVE. */
async function resolve(env, name) {
  if (env.RESOLVE) return (await env.RESOLVE(name)).map(canonIp).filter(Boolean);
  const out = [];
  for (const type of ["A", "AAAA"]) {
    const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, {
      headers: { accept: "application/dns-json" },
    });
    if (!r.ok) continue;
    const d = await r.json();
    for (const a of d.Answer || []) if (a.type === 1 || a.type === 28) out.push(canonIp(a.data));
  }
  return out.filter(Boolean);
}

/** Whether `from` (who redeems) is the server `server` names. Near addresses are the player's own network: then the
 * server must reach us from the same address the player did. */
export async function isServer(env, server, from, playerIp) {
  const host = server.slice(0, server.lastIndexOf(":")).replace(/^\[|\]$/g, "");
  const ips = canonIp(host) ? [canonIp(host)] : await resolve(env, host);
  if (!ips.length || !from) return false;
  if (ips.some(nearby)) return from === playerIp;
  return ips.includes(from);
}

const clientIp = (req) => canonIp(req.headers.get("cf-connecting-ip") || "");

// ---- the browser side: link this PC ---------------------------------------------------------------------------

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title, inner, status = 200) =>
  new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title>` +
      `<style>body{font-family:system-ui,sans-serif;background:#0f0f14;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}` +
      `main{max-width:420px;padding:32px;background:#1a1a22;border-radius:12px;text-align:center}button{font:inherit;padding:10px 20px;border:0;` +
      `border-radius:8px;background:#5865f2;color:#fff;cursor:pointer}p{color:#bbb}</style></head><body><main>${inner}</main></body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' http://127.0.0.1:*",
        "x-frame-options": "DENY",
        // Not no-referrer: under it the browser sends `Origin: null` with the Link form, and the sign-in check, which
        // wants our own origin on a write, takes the player for signed out ("Sign in again"). same-origin still sends
        // nothing to any other site.
        "referrer-policy": "same-origin",
      },
    },
  );

function linkParams(url) {
  const port = Number(url.searchParams.get("port"));
  const state = String(url.searchParams.get("state") || "");
  if (!(port >= 1024 && port <= 65535) || !/^[0-9a-f]{32,64}$/.test(state)) return null;
  return { port, state };
}

/** GET /auth/game?port=&state=: sign in first if needed, then ask. */
export async function linkPage(req, env, who, setCookie) {
  const url = new URL(req.url);
  const p = linkParams(url);
  if (!p) return page("VI:MP", "<h1>This link is not right</h1><p>Start again from the launcher.</p>", 400);
  const me = await who(req, env, false);
  if (!me) {
    return new Response(null, {
      status: 302,
      headers: { location: "/auth/discord", "set-cookie": setCookie("vimp_next", `/auth/game?port=${p.port}&state=${p.state}`, 600) },
    });
  }
  if (!String(me.user.id).startsWith("discord:")) {
    return page("VI:MP", "<h1>Discord only</h1><p>Game servers know players by Discord: sign in with Discord.</p>", 400);
  }
  return page(
    "Link VI:MP to Discord",
    `<h1>Link VI:MP to Discord</h1><p>The VI:MP launcher on this PC will tell the game servers you join that you are ` +
      `<b>${esc(me.user.name)}</b> on Discord. Servers see your Discord id, nothing else.</p>` +
      `<form method="post" action="/auth/game"><input type="hidden" name="port" value="${p.port}">` +
      `<input type="hidden" name="state" value="${p.state}"><button>Link</button></form>` +
      `<p>Not you? Sign out on resources.vimp.app first.</p>`,
  );
}

/** POST /auth/game (the form above): make the link token and hand it to the launcher on this PC. */
export async function linkMake(req, env, who) {
  const me = await who(req, env, true);
  if (!me || !String(me.user.id).startsWith("discord:")) return page("VI:MP", "<h1>Sign in again</h1><p>Start again from the launcher.</p>", 403);
  const form = await req.formData();
  const p = linkParams(new URL(`https://x/?port=${form.get("port")}&state=${form.get("state")}`));
  if (!p) return page("VI:MP", "<h1>This link is not right</h1><p>Start again from the launcher.</p>", 400);
  await tables(env);
  const tok = random();
  const now = Date.now();
  const old = await env.DB.prepare("SELECT id FROM game_links WHERE user_id = ? ORDER BY created_at DESC LIMIT -1 OFFSET ?")
    .bind(me.user.id, LINKS_PER_USER - 1).all();
  const drop = (old.results || []).map((r) => r.id);
  await env.DB.batch([
    ...drop.flatMap((id) => [
      env.DB.prepare("DELETE FROM game_passes WHERE link_id = ?").bind(id),
      env.DB.prepare("DELETE FROM game_links WHERE id = ?").bind(id),
    ]),
    env.DB.prepare("INSERT INTO game_links (id, user_id, created_at) VALUES (?, ?, ?)").bind(await sha(tok), me.user.id, now),
  ]);
  const to = `http://127.0.0.1:${p.port}/vimp-link?token=${tok}&state=${p.state}&name=${encodeURIComponent(me.user.name)}`;
  return new Response(null, { status: 303, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

// ---- the launcher and the servers ------------------------------------------------------------------------------

async function linkOf(env, tok) {
  if (!HEX.test(String(tok || ""))) return null;
  await tables(env);
  return env.DB.prepare(
    "SELECT l.id, l.user_id, u.name, u.banned FROM game_links l JOIN users u ON u.id = l.user_id WHERE l.id = ?",
  ).bind(await sha(tok)).first();
}

/** POST /api/game/pass { token, server }: a pass for that server. */
export async function pass(req, env, json, fail) {
  const b = await req.json().catch(() => ({}));
  const server = serverAddress(b.server);
  if (!server) return fail(400, "server must be host:port");
  const link = await linkOf(env, b.token);
  if (!link) return fail(401, "this PC is not linked: link it again from the launcher");
  if (link.banned) return fail(403, "this account cannot be used here");
  const ip = clientIp(req);
  if (!ip) return fail(400, "no address");
  const p = random();
  const now = Date.now();
  const expires = now + PASS_HOURS * 3600000;
  await env.DB.batch([
    env.DB.prepare("DELETE FROM game_passes WHERE expires_at < ?").bind(now),
    env.DB.prepare("DELETE FROM game_passes WHERE link_id = ? AND server = ?").bind(link.id, server),
    env.DB.prepare("INSERT INTO game_passes (id, link_id, user_id, server, player_ip, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(await sha(p), link.id, link.user_id, server, ip, expires),
    env.DB.prepare("UPDATE game_links SET used_at = ? WHERE id = ?").bind(now, link.id),
  ]);
  return json({ pass: p, server, expires_at: expires, user: { id: link.user_id.slice(8), name: link.name } });
}

/** POST /api/game/redeem { pass }: who the pass is for, if the server asking is the one it was made for. */
export async function redeem(req, env, json, fail) {
  const b = await req.json().catch(() => ({}));
  if (!HEX.test(String(b.pass || ""))) return fail(400, "no pass");
  await tables(env);
  const row = await env.DB.prepare(
    "SELECT p.server, p.player_ip, p.expires_at, u.id, u.name, u.banned FROM game_passes p JOIN users u ON u.id = p.user_id WHERE p.id = ?",
  ).bind(await sha(b.pass)).first();
  if (!row || row.expires_at < Date.now()) return fail(404, "no such pass, or it is too old");
  if (row.banned) return fail(403, "this account cannot be used here");
  if (!(await isServer(env, row.server, clientIp(req), row.player_ip))) {
    return fail(403, `this pass is for ${row.server}, and this request does not come from there`);
  }
  return json({ discord: String(row.id).slice(8), name: row.name, server: row.server });
}

/** POST /api/game/unlink { token }: this PC is not linked any more. */
export async function unlink(req, env, json) {
  const b = await req.json().catch(() => ({}));
  const link = await linkOf(env, b.token);
  if (link) {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM game_passes WHERE link_id = ?").bind(link.id),
      env.DB.prepare("DELETE FROM game_links WHERE id = ?").bind(link.id),
    ]);
  }
  return json({ ok: true });
}
