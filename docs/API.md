# API

All endpoints require authentication when any sign-in method is set up: `AUTH_USER`/`AUTH_PASS`, proxy auth (`AUTH_PROXY_HEADER` + `AUTH_TRUSTED_PROXIES`), LDAP (`LDAP_URL`) or OpenID Connect (`OIDC_ISSUER`).
Only `/health` and the sign-in routes below are public. Without a session (or a trusted
proxy header), `/api/*` answers `401 {"error":"unauthorized"}` and pages redirect to `/login`.

Request bodies are JSON (`Content-Type: application/json`, up to 4 MB), except the favicon
upload. Errors come back as `{ "error": "..." }`.

## Signing in

These are browser routes, not JSON:

| Method | Path                    | Description |
|--------|-------------------------|-------------|
| GET    | `/login`                | Login page. Redirects to `/` when already signed in or when auth is off; `401` text when only proxy auth is set up |
| POST   | `/login`                | Form fields `username`, `password` (`application/x-www-form-urlencoded`). Checks `AUTH_USER`/`AUTH_PASS`, then LDAP. Sets the `tbsession` cookie and redirects to `/`; `401` page on a wrong login, `429` after five failures in 15 minutes, `502` when the directory does not answer |
| GET    | `/login/oidc`           | Starts an OpenID Connect sign in (redirect to the provider) |
| GET    | `/login/oidc/callback`  | Where the provider sends the browser back; starts the session |
| GET    | `/logout`               | Ends the session and redirects to `/login` |

Scripts can sign in with the form and keep the cookie:

```bash
curl -c cookies.txt -d 'username=admin' -d 'password=changeme' http://localhost:3000/login
curl -b cookies.txt http://localhost:3000/api/config
```

## Roles

When `AUTH_ADMINS` or `AUTH_ADMIN_GROUPS` is set, signed-in users not named there (or in none of those groups) are read-only **viewers**:

- Every `PUT`, `POST` and `DELETE` endpoint, and `GET /api/config/export`, returns
  `403` for viewers.
- `GET /api/config` returns only the groups, links and widgets shared with the viewer,
  without `share` fields, link `pingUrl`s or `weather.apiKey`.
- `GET /api/status` only lists the viewer's visible links.
- `GET /api/rss` and `GET /api/ical` only fetch URLs of feeds/calendars shared with the
  viewer (`403` otherwise).

`GET /api/auth` returns `{ enabled, logoutUrl, proxy, via, user, groups, role, sharing, users, shareGroups }`:
`via` is how they signed in (`password`, `proxy`, `ldap` or `oidc`), `enabled` is true for
Tailboard's own sessions, `logoutUrl` is where *Sign out* goes (`/logout`, the SSO portal's
logout page from `AUTH_PROXY_LOGOUT_URL`, or null), `role` is `admin` or `viewer`, `sharing` is
true for admins when viewers can exist, and `users` / `shareGroups` list the non-admin
people and the groups known so far (for the share picker; empty for viewers).

## Endpoints

| Method | Path                              | Description                          |
|--------|-----------------------------------|--------------------------------------|
| GET    | `/api/auth`                       | Who is signed in and their role (see above) |
| GET    | `/api/features`                   | Flags set by environment variables: `{ "splitLinks": bool }` |
| GET    | `/api/config`                     | Load full config                     |
| PUT    | `/api/config`                     | Update global settings               |
| GET    | `/api/config/export`              | Download config as JSON              |
| POST   | `/api/config/import`              | Restore config from JSON             |
| GET    | `/api/status`                     | Ping status and resolved active URL per link |
| GET    | `/api/weather`                    | Proxied OpenWeatherMap data          |
| GET    | `/api/rss?url=<url>`              | Proxied and parsed RSS/Atom feed     |
| GET    | `/api/ical?url=<url>`            | Proxied and parsed iCal feed         |
| GET    | `/api/icon/:slug`                 | Dashboard icon (cached SVG)          |
| GET    | `/api/favicon`, `/favicon.ico`    | Current favicon (uploaded, or bundled default) |
| POST   | `/api/favicon`                    | Upload custom favicon: the raw image as the body, `Content-Type: image/*`, up to 2 MB |
| DELETE | `/api/favicon`                    | Remove custom favicon                |
| POST   | `/api/groups`                     | Create a link group                  |
| PUT    | `/api/groups/:id`                 | Update a link group                  |
| DELETE | `/api/groups/:id`                 | Delete a link group                  |
| PUT    | `/api/groups/reorder`             | Reorder groups                       |
| POST   | `/api/groups/:id/links`           | Add a link to a group                |
| PUT    | `/api/groups/:gid/links/:lid`     | Update a link                        |
| DELETE | `/api/groups/:gid/links/:lid`     | Delete a link                        |
| PUT    | `/api/groups/:gid/links/reorder`  | Reorder links within a group         |
| POST   | `/api/links/move`                 | Move a link between groups           |
| POST   | `/api/notes`                      | Create a notes widget                |
| PUT    | `/api/notes/:id`                  | Update a notes widget                |
| DELETE | `/api/notes/:id`                  | Delete a notes widget                |
| POST   | `/api/feeds`                      | Create an RSS feed widget            |
| PUT    | `/api/feeds/:id`                  | Update an RSS feed widget            |
| DELETE | `/api/feeds/:id`                  | Delete an RSS feed widget            |
| POST   | `/api/iframes`                    | Create an iframe widget              |
| PUT    | `/api/iframes/:id`                | Update an iframe widget              |
| DELETE | `/api/iframes/:id`                | Delete an iframe widget              |
| POST   | `/api/countdowns`                 | Create a countdown widget            |
| PUT    | `/api/countdowns/:id`             | Update a countdown widget            |
| DELETE | `/api/countdowns/:id`             | Delete a countdown widget            |
| POST   | `/api/calendars`                  | Create a calendar widget             |
| PUT    | `/api/calendars/:id`              | Update a calendar widget             |
| DELETE | `/api/calendars/:id`              | Delete a calendar widget             |
| PUT    | `/api/widgetOrder`                | Update widget order                  |
| PUT    | `/api/widgetColumns`              | Update the grid column layout        |
| GET    | `/manifest.json`                  | PWA manifest built from the title, palette and theme |
| GET    | `/health`                         | Health check, `{ "ok": true }` (always public) |

Routes with an id answer `404` when it does not exist.

## Request bodies

Fields not listed are ignored. On `PUT`, only the fields you send change (`weather` and
`background` in `PUT /api/config` are replaced whole). Text is trimmed and cut to the
length shown.

| Endpoint | Fields |
|----------|--------|
| `PUT /api/config` | `title` (100), `basePalette`, `darkMode`, `pingInterval` (seconds, `0` stops pinging), `viewMode` (`grid`/`list`), `showClock`, `showWeather`, `showFilters`, `clockAccent`, `weatherAccent`, `sharpCorners`, `gap` (0-64 px), `showCardTags`, `sidebarMode` (`overlay`/`docked`), `customCss`, `weather` (`{ apiKey, city, units: "metric"/"imperial" }`), `background` (`{ type: "none"/"gradient"/"image", value }`), `widgetOrder`, `colSpan`, `hiddenNotes`, `hiddenGroups`. Returns the whole config |
| `POST /api/config/import` | A config as exported. `groups` (array) is required, else `400`; other top-level fields replace the current ones when present, checked as in `PUT /api/config` |
| `POST`/`PUT /api/groups[/:id]` | `name` (80, required on create), `accent` (palette name), `icon` (dashboard-icons slug), `collapsed` (PUT only), `share` |
| `PUT /api/groups/reorder` | `{ "order": [groupId, ...] }`. Groups left out of the list keep their place after the listed ones; nothing is removed |
| `POST`/`PUT /api/groups/:gid/links[/:lid]` | `name` (80) and `url` required on create; `altUrls` (up to 5), `mobileUrl`, `icon` (slug), `iconBg`, `customIcon` (image data URL, 2 MB), `description` (200), `ping` (default `true`), `pingUrl`, `pinned`, `hotkey` (one letter or digit), `tags` (up to 10), `openMode` (`tab`/`self`/`modal`), `share` |
| `PUT /api/groups/:gid/links/reorder` | `{ "order": [linkId, ...] }`. Links left out of the list keep their place after the listed ones; nothing is removed |
| `POST /api/links/move` | `linkId`, `sourceGroupId`, `targetGroupId` required; `targetLinkId` and `position` (`before`/`after`) to place it, else it goes last |
| `POST`/`PUT /api/notes[/:id]` | `title` (80), `content` (Markdown, 10000), `accent`, `share` |
| `POST`/`PUT /api/feeds[/:id]` | `title`, `url` (required on create), `maxItems` (1-20, default 5), `accent`, `share` |
| `POST`/`PUT /api/iframes[/:id]` | `title`, `url` (required on create), `height` (100-2000 px, default 300), `accent`, `share` |
| `POST`/`PUT /api/countdowns[/:id]` | `title`, `targetDate` (required on create, e.g. `2027-06-21T09:00`), `description` (200), `accent`, `share` |
| `POST`/`PUT /api/calendars[/:id]` | `title`, `url` (required on create), `maxItems` (1-20, default 10), `accent`, `share` |
| `PUT /api/widgetOrder` | `order` (array of ids), `colSpan` (object, merged into the current one) |
| `PUT /api/widgetColumns` | `{ "columns": [[id, ...], ...] }`. The first column is the widget drawer; `clock` and `weather` are ids too |

Creating returns `201` with the new item, including its `id`. Updating returns the item;
deleting returns `{ "ok": true }`.

```bash
# a group shared with the "family" group, then a link in it
GROUP=$(curl -s -b cookies.txt -H 'Content-Type: application/json' \
  -d '{"name":"Media","accent":"violet","icon":"jellyfin","share":{"users":[],"groups":["family"]}}' \
  http://localhost:3000/api/groups | sed 's/.*"id":"\([^"]*\)".*/\1/')
curl -s -b cookies.txt -H 'Content-Type: application/json' \
  -d '{"name":"Jellyfin","url":"https://jellyfin.example.com","icon":"jellyfin","pinned":true,"hotkey":"j"}' \
  http://localhost:3000/api/groups/$GROUP/links
```

## Responses

- `GET /api/status`: `{ "<linkId>": { "status": "up" | "down" | null, "activeUrl": "..." } }`.
  `null` means the link has pinging turned off. Statuses are kept in memory and refreshed
  every `pingInterval` seconds.
- `GET /api/weather`: `{ temp, feels, tempMin, tempMax, humidity, pressure, wind, clouds,
  sunrise, sunset, description, icon, city, units }`; `204` when no API key or city is set,
  `502` when OpenWeatherMap fails. Cached for 10 minutes.
- `GET /api/rss`: `{ items: [{ title, link, date }], time }`, at most 10 items.
- `GET /api/ical`: `{ events: [{ summary, date, description, location }], time }`, sorted by date.
- RSS and iCal results are cached for 15 minutes per URL; `502` when the URL cannot be fetched.
- `GET /api/icon/:slug`: the SVG from [dashboard-icons](https://github.com/homarr-labs/dashboard-icons),
  downloaded once and then served from `ICONS_DIR`; `404` when it does not exist.

## Sharing (`share` field)

Groups, links and widget items (notes, feeds, iframes, countdowns, calendars) accept an
optional `share` field on create/update and in imported configs:

| Value                     | Visible to                       |
|---------------------------|----------------------------------|
| _(absent)_ or `null`      | Admins only                      |
| `{ "all": true }`         | Every signed-in user             |
| `{ "users": ["alice"] }`  | Those users (admins always see everything) |
| `{ "users": [], "groups": ["family"] }` | Members of those groups, plus any users listed |

A link without its own `share` inherits its group's. A link's own `share` overrides the
group's, and a group with no visible share is still shown to a user (containing only those
links) when one of its links is shared with them. On links, `{ "users": [] }` means
"admins only" even inside a shared group. Sending `"share": null` removes the field;
omitting it leaves it unchanged. Anything else is dropped.

## Link failover URLs

Each link may define up to 5 alternative URLs in addition to its primary `url`. The
server pings the primary and alternatives in order and reports, in `/api/status`, the
first reachable URL as `activeUrl` (or the primary when none respond). Clients open
`activeUrl`, so a link stays usable when its primary address is down.
