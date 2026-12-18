# Putting resources.vimp.app online

It is one Cloudflare Worker, on the account that has `vimp.app`, with a D1 database (the list) and an R2 bucket (the
zips). Every step is run once, from this folder, with `npx wrangler` signed in (`npx wrangler login`).

## 1. Database and storage

```sh
npx wrangler d1 create vimp-resources        # prints the database_id
npx wrangler r2 bucket create vimp-resources
```

Copy `wrangler.toml.example` to `wrangler.toml` (git ignores it) and put the `database_id` in it. Then make the tables:

```sh
npx wrangler d1 execute vimp-resources --remote --file schema.sql
```

`schema.sql` can run again at any time: it only adds what is missing.

## 2. The Discord application

1. https://discord.com/developers/applications → **New Application** → "VI:MP Resources" (once).
2. **OAuth2** → **Redirects**: add `https://resources.vimp.app/auth/discord/callback` and save.
3. Copy the **Application ID** into `wrangler.toml` (`DISCORD_CLIENT_ID`).
4. `ADMINS` in `wrangler.toml`: who reviews, as `discord:<Discord user id>`, comma separated (Discord: Settings →
   Advanced → Developer Mode, then right-click yourself → Copy User ID).

## 3. Publish

```sh
npx wrangler deploy
```

`routes` in `wrangler.toml` puts it on `resources.vimp.app` (Cloudflare makes the DNS record and the certificate).
The site works from here; signing in waits for the secrets below.

## 4. Secrets

Each one is typed or pasted into the terminal when wrangler asks: never in a file, a commit or a chat.

- Discord: **OAuth2** → **Reset Secret**, copy it, then:

  ```sh
  npx wrangler secret put DISCORD_CLIENT_SECRET
  ```

- The publish token, which lets VI:MP publish its official resources. Make a long random one, put it in Cloudflare,
  and keep a copy in a password manager (it is needed again for each official release):

  ```sh
  node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
  npx wrangler secret put PUBLISH_TOKEN
  ```

## 5. The official resources

With a VI-MP checkout beside this repo (`../VI-MP`), in PowerShell:

```powershell
$env:PUBLISH_TOKEN = "<the publish token>"
node tools/publish-official.mjs
```

It publishes the speedometer, oxmysql and mysql-async, the optional parts chat, playerlist, playernames and playerblips, the pvp commands, the trainer when `bcortezf/vimp-resources` is checked out
beside this repo as `bcortezf-vimp-resources`, and the personal resources in this repo's `official/` (the compass,
the performance meter and two themes; `tools/official.mjs`), as official, approved versions. A version the hub
already has is skipped: to publish a change to one in `official/`, raise `version` in its `vimp-resource.json`.
`official/previews/` holds the pictures their READMEs show; it is not part of any package.

**Automatically:** the workflow `Publish official resources` (`.github/workflows/publish-official.yml`) does the same
from GitHub every 6 hours, on demand and when these tools or `official/` change, from VI-MP's `develop` and the trainer's `main`. It
needs the publish token as this repo's Actions secret `PUBLISH_TOKEN`:

```powershell
gh secret set PUBLISH_TOKEN -R VI-MP/resources
```

A changed resource is published once its `version` in fxmanifest.lua is raised: versions never change once published.

## On this PC

```sh
npm test                 # the package checks and the whole API, over SQLite
node tools/dev.mjs       # the site on http://localhost:8787, with the official resources of ../VI-MP
```

`tools/dev.mjs` signs in without Discord at `/auth/dev?as=<name>` (add `&admin=1` for an admin). That route exists
only there, never in the Worker.

## GitHub account linking and Discord roles (optional; test environment first)

Use a separate test Worker, D1 database, Discord application and GitHub OAuth application. Do not point the test
Worker at production bindings. Apply `schema.sql` to the test D1 database before configuring the feature. Create a
GitHub OAuth app with callback `https://<test-worker-origin>/auth/github/callback`, set `GITHUB_CLIENT_ID` in the
test Worker's variables, and put `GITHUB_CLIENT_SECRET` in its secrets. For a test configuration named
`wrangler.test.toml`, use `npx wrangler secret put GITHUB_CLIENT_SECRET --config wrangler.test.toml`.
Never put secrets in chat or committed files. In the account menu, the Discord-signed-in user can link or unlink
their GitHub account. The flow requests no extra GitHub scopes, keeps only the GitHub numeric ID and login, and
does not retain the access token.

### Role synchronization

The contributor role requires at least one merged pull request authored by the linked GitHub user in
`VI-MP/VI-MP`. The creator role requires ownership of at least one non-hidden resource with an approved version.
Pending and rejected versions alone do not qualify. Each role is removed when its condition no longer holds;
unlinking GitHub removes the contributor role but does not affect the creator role. Signing out does not unlink
the Discord identity. Other roles are untouched.

Use the **test server and bot only**. Invite the bot to that server with Manage Roles; position its highest role
above both distinct target roles. Users must already be members of the server. In the **test Worker's** configuration,
set `ROLE_SYNC_ENABLED = "true"` and set `DISCORD_GUILD_ID`, `DISCORD_CONTRIBUTOR_ROLE_ID` and
`DISCORD_CREATOR_ROLE_ID` to the test server and role IDs. Add a scheduled trigger such as `[triggers]` with
`crons = ["*/5 * * * *"]`. Set the following as Worker secrets in that same isolated configuration:

```sh
npx wrangler secret put DISCORD_BOT_TOKEN --config wrangler.test.toml
npx wrangler secret put GITHUB_API_TOKEN --config wrangler.test.toml
```

The GitHub token must be able to read `VI-MP/VI-MP` and search its pull requests; a fine-grained token needs
read-only access to repository metadata, issues and pull requests. Never paste either token in chat or commit it.
Do not enable these settings or a schedule on production until testing is explicitly authorized.

The schedule processes at most eight Discord users per invocation, resuming where it left off; a complete sweep may
take multiple invocations. Changes are therefore eventual, not immediate, and GitHub's search index can add delay.
Users not on the server are skipped and checked again on a later sweep. GitHub lookup failures leave the contributor
role unchanged; Discord failures are logged and retried on a later sweep. Creator and unlinked-user reconciliation
continue even if GitHub is unavailable. Invalid or incomplete configuration fails the scheduled run without
changing roles. Monitor Worker logs for failures and rate limits. A bot token can manage roles on its server, so
store it only as a secret and restrict the test bot to the test server.
