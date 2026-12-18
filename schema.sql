-- resources.vimp.app's database (Cloudflare D1, SQLite). Apply with:
--   npx wrangler d1 execute vimp-resources --remote --file schema.sql
-- Every statement can run again on a database that has them.

CREATE TABLE IF NOT EXISTS users (
  id          TEXT PRIMARY KEY,            -- "discord:<id>", "fluxer:<id>", or "vimp:official" (the publish token)
  name        TEXT NOT NULL,
  avatar      TEXT NOT NULL DEFAULT '',    -- an https:// address, or ''
  created_at  INTEGER NOT NULL,            -- ms since 1970
  banned      INTEGER NOT NULL DEFAULT 0
);

-- A session is a random token in an HttpOnly cookie; only its SHA-256 is kept here.
CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,            -- hex SHA-256 of the token
  user_id     TEXT NOT NULL REFERENCES users(id),
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

-- GitHub identities are verified by OAuth; tokens are never stored.
CREATE TABLE IF NOT EXISTS github_links (
  user_id     TEXT PRIMARY KEY REFERENCES users(id),
  github_id   TEXT NOT NULL UNIQUE,
  login       TEXT NOT NULL,
  linked_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS github_oauth_states (
  id          TEXT PRIMARY KEY,
  session_id  TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  verifier    TEXT NOT NULL,
  expires_at  INTEGER NOT NULL             -- negative while the callback is being completed
);

-- A bounded role reconciliation resumes here on the next scheduled run.
CREATE TABLE IF NOT EXISTS role_sync_state (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  cursor      TEXT NOT NULL DEFAULT ''
);

-- A resource: its name (the folder's, what servers ensure) is owned by whoever published it first.
CREATE TABLE IF NOT EXISTS resources (
  name        TEXT PRIMARY KEY,
  owner_id    TEXT NOT NULL REFERENCES users(id),
  title       TEXT NOT NULL,
  kind        TEXT NOT NULL,               -- server, page, theme
  summary     TEXT NOT NULL,
  readme      TEXT NOT NULL DEFAULT '',
  authors     TEXT NOT NULL DEFAULT '[]',  -- JSON
  tags        TEXT NOT NULL DEFAULT '[]',  -- JSON
  license     TEXT NOT NULL DEFAULT '',
  homepage    TEXT NOT NULL DEFAULT '',
  official    INTEGER NOT NULL DEFAULT 0,
  hidden      INTEGER NOT NULL DEFAULT 0,  -- taken down by an admin
  latest      TEXT NOT NULL DEFAULT '',    -- newest approved version, '' while none is
  downloads   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS resources_owner ON resources(owner_id);

-- A version never changes once uploaded: its zip is at R2 key "<name>/<version>.zip".
CREATE TABLE IF NOT EXISTS versions (
  name          TEXT NOT NULL REFERENCES resources(name),
  version       TEXT NOT NULL,
  status        TEXT NOT NULL,             -- pending, approved, rejected
  sha256        TEXT NOT NULL,
  size          INTEGER NOT NULL,          -- the zip's bytes
  unpacked      INTEGER NOT NULL,
  files         INTEGER NOT NULL,
  min_vimp      TEXT NOT NULL DEFAULT '',
  dependencies  TEXT NOT NULL DEFAULT '[]',-- JSON
  convars       TEXT NOT NULL DEFAULT '[]',-- JSON
  page          TEXT NOT NULL DEFAULT '',  -- page kind: its HTML file
  meta          TEXT NOT NULL,             -- vimp-resource.json as uploaded
  readme        TEXT NOT NULL DEFAULT '',  -- the folder's README.md (20000 characters at most)
  uploaded_by   TEXT NOT NULL REFERENCES users(id),
  created_at    INTEGER NOT NULL,
  reviewed_by   TEXT NOT NULL DEFAULT '',
  reviewed_at   INTEGER NOT NULL DEFAULT 0,
  reason        TEXT NOT NULL DEFAULT '',  -- why it was rejected
  PRIMARY KEY (name, version)
);
CREATE INDEX IF NOT EXISTS versions_status ON versions(status, created_at);

CREATE TABLE IF NOT EXISTS reports (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  version     TEXT NOT NULL DEFAULT '',
  user_id     TEXT NOT NULL REFERENCES users(id),
  reason      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  resolved    INTEGER NOT NULL DEFAULT 0
);

-- What an owner or an admin changed on a resource's page, kept apart from the packages: a field here wins over the
-- newest approved version's vimp-resource.json and README, and stays when a new version comes. JSON object of
-- title, summary, homepage, authors, tags, license, readme; a field taken out goes back to the package's.
CREATE TABLE IF NOT EXISTS resource_edits (
  name        TEXT PRIMARY KEY REFERENCES resources(name),
  fields      TEXT NOT NULL DEFAULT '{}',
  edited_by   TEXT NOT NULL DEFAULT '',
  edited_at   INTEGER NOT NULL DEFAULT 0
);

-- The game link (src/gamelink.js, docs/GAME-LINK.md): a launcher linked to a Discord account (only its token's
-- SHA-256 is kept), and the passes it got for the servers its player joins. The Worker also makes these on first use.
CREATE TABLE IF NOT EXISTS game_links (
  id          TEXT PRIMARY KEY,            -- hex SHA-256 of the launcher's token
  user_id     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  used_at     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS game_links_user ON game_links(user_id);
CREATE TABLE IF NOT EXISTS game_passes (
  id          TEXT PRIMARY KEY,            -- hex SHA-256 of the pass
  link_id     TEXT NOT NULL,
  user_id     TEXT NOT NULL,
  server      TEXT NOT NULL,               -- host:port, as the player dialed it
  player_ip   TEXT NOT NULL,               -- where the launcher asked from
  expires_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS game_passes_link ON game_passes(link_id);
