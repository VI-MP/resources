# resources.vimp.app API

Every answer is JSON, except the downloads. An error is `{ "error": "..." }` with a 4xx or 5xx status; a refused
package adds `"problems": ["...", ...]`.

Who asks:

- **Nobody signed in**: reading and downloading approved versions.
- **A player**: the `vimp_sid` cookie that signing in sets (HttpOnly, Secure, SameSite=Lax, 30 days). A write with the
  cookie must come from the site itself (its `Origin`): other sites cannot write with it.
- **An admin**: a player whose id is in `ADMINS`. Their versions are approved as they are uploaded.
- **The publish token**: `Authorization: Bearer <PUBLISH_TOKEN>`, for VI:MP's own CI. It publishes as the `VI:MP`
  user, approved and **official**.

## For the launcher

### `GET /api/catalog`

Every resource that has an approved version, with its newest one. It is cached for a minute and any site may read it.

```json
{
  "format": 1,
  "resources": [
    {
      "name": "vimp-speedometer", "title": "Speedometer", "kind": "server", "personal": false,
      "summary": "...", "official": true, "downloads": 12, "tags": ["hud"],
      "version": "1.0.3", "sha256": "410da0...", "size": 117760, "minVimp": "0.2.9",
      "dependencies": [], "convars": [{ "name": "speedo_units", "default": "kmh", "description": "..." }],
      "url": "/dl/vimp-speedometer/1.0.3.zip", "cover": "/media/vimp-speedometer/1.0.3/cover.webp"
    }
  ]
}
```

`page` is there for the `page` kind (its HTML file). The launcher must:

1. Download `url` (relative to `https://resources.vimp.app`).
2. Check that the bytes' SHA-256 is `sha256`. Refuse anything else.
3. Check the zip again as `docs/FORMAT.md` says (one folder named `name`, nothing forbidden for its kind).
4. Put the folder in the server's `resources` (kind `server`, then `ensure <name>` in `server.cfg`, its dependencies
   first) or in the player's `personal` folder (kinds `page` and `theme`).

`cover`, when the resource has one, is its main picture (relative to `https://resources.vimp.app`).

### `GET /media/<name>/<version>/<picture>`

A version's pictures: `cover.<ext>` and `shot-1.<ext>` to `shot-8.<ext>`, `ext` being `png`, `jpg` or `webp`. Served
like the zip: an approved version's pictures to anyone (`cache-control: immutable`), a waiting or rejected one's only
to its owner and the admins.

### `GET /dl/<name>/<version>.zip`

The zip. `x-sha256` repeats its SHA-256. Approved versions never change (`cache-control: immutable`). A version still
waiting, or rejected, is only served to its owner and the admins. Each download of an approved version counts.

## For the site

| Call | Who | What |
|---|---|---|
| `GET /api/resources?q=&kind=&official=1&offset=` | anyone | Up to 100 resources. `kind`: `server`, `page`, `theme` or `personal` (page and theme). |
| `GET /api/resources/<name>` | anyone | `{ resource, versions, mine }`. `resource.cover` and `resource.screenshots` are the newest approved version's pictures; each version carries its own. Its owner and the admins see every version, with `status` and `reason`. |
| `GET /api/me` | anyone | `{ user: { id, name, avatar } \| null, admin }` |
| `GET /api/mine` | player | Their resources, each with every version. |
| `POST /api/versions` | player | The body is the zip (`content-type: application/zip`, 25 MB at most). `201 { name, version, status, sha256 }`. 422 with `problems` when refused, 403 when the name is someone else's, 409 when that version exists or the kind changed, 429 past 20 uploads a day. |
| `POST /api/report` | player | `{ name, version?, reason }` |
| `POST /api/resource` | its owner, an admin | `{ name, fields?, official?, hidden?, owner? }` changes what a resource's page shows. `fields` may hold `title`, `summary`, `homepage`, `license`, `authors`, `tags` and `readme`, with the same rules as `vimp-resource.json`; `null` takes a change out, so the package's value comes back. Changes win over every version's package and stay when a new one is approved. `official`, `hidden` and `owner` (a user id) are for admins. 422 with `problems` when a value is refused, and then nothing changes. |
| `GET /auth/discord` | anyone | Signs in with Discord (scope `identify` only: the site never sees the e-mail). |
| `POST /auth/github` | Discord player | Starts GitHub account linking, when configured. Requires a same-origin form submission. |
| `GET /auth/github/callback` | same Discord session | Completes the single-use GitHub OAuth flow and returns to My resources. |
| `POST /auth/github/unlink` | Discord player | Removes the linked GitHub identity and outstanding link attempts. |
| `POST /auth/logout` | player | Ends the session. |

When GitHub linking is configured, `/api/me` additionally returns `github: { enabled: true, login }`, where `login`
is null until linked. One GitHub identity can be linked to only one Discord account. The OAuth token is not stored.

## For the admins

| Call | Body | What |
|---|---|---|
| `GET /api/admin/queue` | | `{ pending, reports }` |
| `GET /api/admin/all` | | `{ resources, users }`: every resource, hidden ones and ones with no approved version too, with `ownerId`, `versions` and `pending` counts; and the players. |
| `POST /api/admin/review` | `{ name, version, approve, reason? }` | Approves, or rejects with a reason the publisher sees. |
| `POST /api/admin/resource` | `{ name, official?, hidden? }` | Marks a resource official, or hides it (from the list, the catalog and the downloads). |
| `POST /api/admin/report` | `{ id }` | Marks a report done. |
| `POST /api/admin/ban` | `{ user, banned? }` | Bans a player (`banned: false` lifts it) and ends their sessions. |

## For game servers and the launcher: the game link

`/auth/game`, `/api/game/pass`, `/api/game/redeem` and `/api/game/unlink` prove a player's Discord account to the
game servers they join. They are described in [GAME-LINK.md](GAME-LINK.md).
