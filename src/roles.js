// Periodic, bounded reconciliation. A failed eligibility check must never revoke a role.
const BATCH_SIZE = 8;
const REPO = "VI-MP/VI-MP";
const SNOWFLAKE = /^\d{1,20}$/;
const LOGIN = /^[a-z\d-]{1,39}$/i;

function config(env) {
  if (env.ROLE_SYNC_ENABLED !== "true") return null;
  const { DISCORD_GUILD_ID: guild, DISCORD_CONTRIBUTOR_ROLE_ID: contributor, DISCORD_CREATOR_ROLE_ID: creator,
    DISCORD_BOT_TOKEN: bot, GITHUB_API_TOKEN: github } = env;
  if (![guild, contributor, creator].every((v) => typeof v === "string" && SNOWFLAKE.test(v)) ||
      contributor === creator || contributor === guild || creator === guild ||
      typeof bot !== "string" || !bot.trim() || typeof github !== "string" || !github.trim())
    throw new Error("role synchronization configuration is incomplete or invalid");
  return { guild, contributor, creator, bot, github };
}

async function githubRequest(url, cfg) {
  const response = await fetch(url, {
    headers: { authorization: `Bearer ${cfg.github}`, accept: "application/vnd.github+json", "user-agent": "vimp-resources" },
  });
  if (!response.ok) throw new Error(`GitHub API returned ${response.status}`);
  return response.json();
}

async function isContributor(githubId, cfg) {
  if (!/^\d+$/.test(githubId)) throw new Error("invalid linked GitHub ID");
  const account = await githubRequest(`https://api.github.com/user/${githubId}`, cfg);
  if (!Number.isSafeInteger(account.id) || String(account.id) !== githubId || typeof account.login !== "string" || !LOGIN.test(account.login))
    throw new Error("GitHub identity could not be verified");
  const query = new URLSearchParams({ q: `repo:${REPO} is:pr is:merged author:${account.login}`, per_page: "1" });
  const result = await githubRequest(`https://api.github.com/search/issues?${query}`, cfg);
  if (result.incomplete_results !== false || !Number.isSafeInteger(result.total_count) || result.total_count < 0 ||
      !Array.isArray(result.items) || (result.total_count > 0 &&
      (!result.items[0] || String(result.items[0].user?.id) !== githubId)))
    throw new Error("GitHub contribution search was incomplete or invalid");
  return result.total_count > 0;
}

async function member(discordId, cfg) {
  const url = `https://discord.com/api/v10/guilds/${cfg.guild}/members/${discordId}`;
  const response = await fetch(url, { headers: { authorization: `Bot ${cfg.bot}` } });
  if (response.status === 404) {
    const data = await response.json();
    if (data.code === 10007) return null;
  }
  if (!response.ok) throw new Error(`Discord member lookup returned ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data.roles) || !data.roles.every((r) => typeof r === "string" && SNOWFLAKE.test(r)))
    throw new Error("Discord returned invalid member roles");
  return new Set(data.roles);
}

async function setRole(discordId, role, shouldHave, roles, cfg) {
  if (roles.has(role) === shouldHave) return;
  const response = await fetch(`https://discord.com/api/v10/guilds/${cfg.guild}/members/${discordId}/roles/${role}`, {
    method: shouldHave ? "PUT" : "DELETE",
    headers: { authorization: `Bot ${cfg.bot}`, "x-audit-log-reason": encodeURIComponent("VI:MP resource role synchronization") },
  });
  if (!response.ok) throw new Error(`Discord role update returned ${response.status}`);
}

async function syncUser(env, user, cfg, verifyRepo) {
  const discordId = user.id.slice("discord:".length);
  if (!SNOWFLAKE.test(discordId)) throw new Error("invalid Discord user ID");
  const roles = await member(discordId, cfg);
  if (!roles) return;
  const publicResource = await env.DB.prepare(
    `SELECT 1 FROM resources r WHERE r.owner_id = ? AND r.hidden = 0 AND r.latest != ''
     AND EXISTS (SELECT 1 FROM versions v WHERE v.name = r.name AND v.version = r.latest AND v.status = 'approved') LIMIT 1`,
  ).bind(user.id).first();
  try {
    await setRole(discordId, cfg.creator, !!publicResource, roles, cfg);
  } catch (e) {
    console.error(`Role sync creator ${user.id}: ${e.message}`);
  }
  try {
    const link = await env.DB.prepare("SELECT github_id FROM github_links WHERE user_id = ?").bind(user.id).first();
    if (link) await verifyRepo();
    const eligible = link ? await isContributor(link.github_id, cfg) : false;
    await setRole(discordId, cfg.contributor, eligible, roles, cfg);
  } catch (e) {
    console.error(`Role sync contributor ${user.id}: ${e.message}`);
  }
}

export async function syncRoles(env) {
  const cfg = config(env);
  if (!cfg) return;
  let repoCheck;
  const verifyRepo = () => {
    if (!repoCheck) repoCheck = githubRequest(`https://api.github.com/repos/${REPO}`, cfg).then((repo) => {
      if (typeof repo.full_name !== "string" || repo.full_name.toLowerCase() !== REPO.toLowerCase())
        throw new Error("GitHub repository could not be verified");
    });
    return repoCheck;
  };
  const state = await env.DB.prepare("SELECT cursor FROM role_sync_state WHERE id = 1").first();
  const cursor = state ? state.cursor : "";
  const { results } = await env.DB.prepare(
    "SELECT id FROM users WHERE id > ? AND id LIKE 'discord:%' ORDER BY id LIMIT ?",
  ).bind(cursor, BATCH_SIZE).all();
  for (const user of results) {
    try {
      await syncUser(env, user, cfg, verifyRepo);
    } catch (e) {
      console.error(`Role sync ${user.id}: ${e.message}`);
    }
  }
  const next = results.length === BATCH_SIZE ? results[results.length - 1].id : "";
  await env.DB.prepare(
    "INSERT INTO role_sync_state (id, cursor) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET cursor = excluded.cursor",
  ).bind(next).run();
}
