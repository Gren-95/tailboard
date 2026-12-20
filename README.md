# Tailboard

A self-hosted homelab dashboard. Organize links into groups, monitor service uptime, and embed widgets - all from a single Docker container.

[![Docker Hub](https://img.shields.io/docker/pulls/fossfrog/tailboard?logo=docker&label=Docker+Hub)](https://hub.docker.com/r/fossfrog/tailboard)

## Features

- **Link groups** - organize services into collapsible, color-accented groups with drag-to-reorder
- **Service ping** - periodic HEAD-request uptime checks with green/red indicators; tolerates self-signed TLS certs
- **Pinned bar** - pin frequently-used links to a persistent top bar
- **Hotkeys** - assign a single-character hotkey to any link; press it on the dashboard to open the link instantly
- **Link tags** - tag links with comma-separated labels; a filter bar appears automatically to show only matching groups
- **Keyboard navigation** - Tab through link rows, Enter to open; `Ctrl+K` / `/` for search; `Esc` to close
- **Zoom** - `Ctrl+`/`Ctrl-`/`Ctrl+0` or the hamburger menu controls to scale the entire dashboard
- **Widgets** - notes (Markdown), RSS feeds, iframes, countdown timers, and iCal calendars alongside link groups; all draggable
- **Countdown widget** - live days/hours/minutes/seconds timer to any target date
- **Calendar widget** - fetches any iCal/ICS URL and shows upcoming events (15-minute server-side cache)
- **Clock & weather** - optional clock with OpenWeatherMap integration
- **Themes** - 22 Tailwind color palettes, dark/light mode, gradient or image backgrounds
- **Sharp corners** - toggle to remove all border-radius for a flat UI aesthetic
- **Custom CSS** - inject arbitrary CSS from the settings panel
- **Dashboard icons** - auto-fetched from [homarr-labs/dashboard-icons](https://github.com/homarr-labs/dashboard-icons) and cached locally
- **Sort links** - sort any group alphabetically A-Z in one click (edit mode)
- **PWA** - installable as a progressive web app
- **Config export/import** - full JSON backup and restore
- **Optional auth** - session-cookie login (7-day sessions) enabled by setting `AUTH_USER`/`AUTH_PASS`
- **Optional SSO** - trust the user header from an auth proxy (Authelia, Authentik, oauth2-proxy) - see below
- **Multiple users** - admins edit, everyone else gets a read-only view of the groups, links and widgets shared with them

## Quick Start

```bash
docker run -d --name tailboard -p 3000:3000 -v tailboard-data:/data fossfrog/tailboard
```

Open `http://localhost:3000`.

## Docker Compose

```yaml
services:
  tailboard:
    image: fossfrog/tailboard:latest
    container_name: tailboard
    restart: unless-stopped
    ports:
      - "3000:3000"
    volumes:
      - tailboard-data:/data
    environment:
      - NODE_ENV=production
      - AUTH_USER=admin      # optional - omit to disable auth
      - AUTH_PASS=changeme

volumes:
  tailboard-data:
```

## Environment Variables

| Variable       | Default              | Description                                      |
|----------------|----------------------|--------------------------------------------------|
| `PORT`         | `3000`               | HTTP port to listen on                           |
| `DATA_FILE`    | `/data/config.json`  | Path to the persisted config file                |
| `ICONS_DIR`    | `/data/icons`        | Directory for cached dashboard icons             |
| `AUTH_USER`    | _(unset)_            | Login username - auth disabled when blank        |
| `AUTH_PASS`    | _(unset)_            | Login password - auth disabled when blank        |
| `AUTH_PROXY_HEADER`    | _(unset)_    | Header an SSO proxy sets to the signed-in user, e.g. `Remote-User` - see below |
| `AUTH_GROUPS_HEADER`   | _(unset)_    | Header the proxy sets to the user's groups, e.g. `Remote-Groups` (comma-separated) |
| `AUTH_PROXY_LOGOUT_URL` | _(unset)_   | The SSO portal's logout page, e.g. `https://auth.example.com/logout`: gives proxy users a *Sign out* item |
| `AUTH_TRUSTED_PROXIES` | _(unset)_    | Comma-separated IPs/CIDRs the proxy connects from; its headers are ignored from anywhere else |
| `AUTH_PROXY_USERS`     | _(unset)_    | Who may sign in, by name (any method). Blank, with `AUTH_GROUPS` blank too = anyone who signs in |
| `AUTH_GROUPS`          | _(unset)_    | Who may sign in, by group (any method) |
| `AUTH_ADMINS`          | _(unset)_    | Who can edit, by name; everyone else is read-only. Blank, with `AUTH_ADMIN_GROUPS` blank too = everyone signed in |
| `AUTH_ADMIN_GROUPS`    | _(unset)_    | Who can edit, by group |
| `LDAP_URL`             | _(unset)_    | LDAP server for the login form, e.g. `ldap://lldap:3890` or `ldaps://...` - see below |
| `LDAP_BASE_DN`         | _(unset)_    | Where to look for people, e.g. `dc=example,dc=com` |
| `LDAP_BIND_DN`         | _(unset)_    | A read-only service account that finds people, e.g. `uid=tailboard,ou=people,dc=example,dc=com` |
| `LDAP_BIND_PASSWORD`   | _(unset)_    | Its password |
| `LDAP_USER_FILTER`     | `(&(objectClass=person)(uid={username}))` | How to find someone; `{username}` is filled in, escaped |
| `LDAP_USERNAME_ATTRIBUTE` | `uid`     | The attribute that is their name in Tailboard |
| `LDAP_GROUP_ATTRIBUTE` | `memberOf`   | The attribute listing their groups (each group's first DN part is its name) |
| `OIDC_ISSUER`          | _(unset)_    | OpenID Connect provider, e.g. `https://auth.example.com` - see below |
| `OIDC_CLIENT_ID`       | _(unset)_    | The client registered there |
| `OIDC_CLIENT_SECRET`   | _(unset)_    | Its secret (blank for a public client) |
| `OIDC_REDIRECT_URL`    | _(unset)_    | `https://<tailboard>/login/oidc/callback`, registered with the provider |
| `OIDC_SCOPES`          | `openid profile email groups` | Scopes asked for |
| `OIDC_USERNAME_CLAIM`  | `preferred_username` | Claim that is the user's name |
| `OIDC_GROUPS_CLAIM`    | `groups`     | Claim that lists their groups (read from userinfo when the ID token leaves it out) |
| `OIDC_NAME`            | `single sign-on` | Shown on the button: "Sign in with ..." |
| `SPLIT_LINKS`  | `false`              | Enable per-link **Mobile URL** - see below       |

## SSO via an auth proxy

If Tailboard sits behind a login proxy that sets the signed-in user in a header (Authelia
or Authentik with forward auth, oauth2-proxy, ...), it can trust that header instead of
asking for its own password:

```yaml
    environment:
      - AUTH_PROXY_HEADER=Remote-User
      - AUTH_TRUSTED_PROXIES=172.18.0.1/32   # where the proxy's requests come from
      - AUTH_PROXY_USERS=alice,bob           # optional allow-list
      - AUTH_USER=admin                       # optional: keep password login as a fallback
      - AUTH_PASS=changeme
```

- The header only counts when the request comes from `AUTH_TRUSTED_PROXIES`. Make sure the
  proxy removes any copy of the header sent by the browser.
- With proxy auth alone (no `AUTH_USER`/`AUTH_PASS`), requests without a trusted header get
  401 and are not offered a login form.
- Proxy users sign out at the SSO portal. Set `AUTH_PROXY_LOGOUT_URL` to its logout page
  (Authelia: `https://auth.example.com/logout`) and the menu gets a *Sign out* item that goes there.

## Groups from the proxy

Most SSO proxies send the user's groups too (Authelia and Authentik: `Remote-Groups`).
With `AUTH_GROUPS_HEADER`, groups decide who gets in and who can edit, so adding someone
to a group in your directory (LLDAP, Active Directory, Keycloak...) is all it takes:

```yaml
    environment:
      - AUTH_PROXY_HEADER=Remote-User
      - AUTH_GROUPS_HEADER=Remote-Groups
      - AUTH_TRUSTED_PROXIES=172.18.0.1/32
      - AUTH_GROUPS=tailboard               # who may use it
      - AUTH_ADMIN_GROUPS=tailboard_admin   # who may edit
```

## LDAP login (LLDAP and others)

Without a proxy, the login form can check names and passwords against an LDAP directory.
Tailboard finds the person with a read-only service account, then signs in as them with
the password typed, so it never stores passwords. Their groups come from `memberOf`.

```yaml
    environment:
      - LDAP_URL=ldap://lldap:3890
      - LDAP_BASE_DN=dc=example,dc=com
      - LDAP_BIND_DN=uid=tailboard,ou=people,dc=example,dc=com   # in LLDAP: a user in lldap_strict_readonly
      - LDAP_BIND_PASSWORD=...
      - AUTH_GROUPS=tailboard
      - AUTH_ADMIN_GROUPS=tailboard_admin
```

- Use `ldaps://` (or a private network) where the password would otherwise cross a network
  in the clear.
- A wrong name and a wrong password get the same answer. Five wrong tries in 15 minutes
  from one address make it wait.
- `AUTH_USER`/`AUTH_PASS` still work in the same form, as the owner's fallback.

## OpenID Connect login

Tailboard can also sign people in through an identity provider (Authelia, Authentik,
Keycloak, Pocket ID, Kanidm...): the login page gets a **Sign in with ...** button.

```yaml
    environment:
      - OIDC_ISSUER=https://auth.example.com
      - OIDC_CLIENT_ID=tailboard
      - OIDC_CLIENT_SECRET=...
      - OIDC_REDIRECT_URL=https://tailboard.example.com/login/oidc/callback
      - OIDC_NAME=Authelia
      - AUTH_GROUPS=tailboard
      - AUTH_ADMIN_GROUPS=tailboard_admin
```

- The code flow with PKCE, a state tied to the browser, and a nonce; the ID token's
  signature, issuer, audience and expiry are checked by `openid-client`. After that the
  session is Tailboard's own.
- Register the client with `client_secret_basic` and the redirect URL above, and the
  `groups` scope.

Setting `LDAP_URL` or `OIDC_ISSUER` without `AUTH_GROUPS` or `AUTH_PROXY_USERS` lets in
everyone the directory or provider knows; the server log warns about it.

## Multiple users & sharing

Several people can use one dashboard. List who may edit in `AUTH_ADMINS` or
`AUTH_ADMIN_GROUPS`; everyone else who signs in is a **viewer**:

```yaml
    environment:
      - AUTH_PROXY_HEADER=Remote-User
      - AUTH_TRUSTED_PROXIES=172.18.0.1/32
      - AUTH_PROXY_USERS=alice,bob,carol
      - AUTH_ADMINS=alice
```

- Admins see and edit everything. The password-login user (`AUTH_USER`) is always an admin.
- Viewers get a read-only dashboard: no edit mode, no settings, no import/export. Their
  theme, view mode and collapsed groups are remembered in their own browser.
- Nothing is shared by default. In edit mode, the group, link and widget editors have a
  **Visible to** control: *Only admins*, *Everyone*, or *Specific people or groups*. It
  offers everyone who has signed in before and their groups (kept in `users.json` next to
  the config), and any name or group you type.
- A link set to *Same as group* follows its group. A link shared on its own also shows its
  group to those users, containing just the links they can see.
- Shared items show a small people icon in edit mode (a lock means "only admins" inside a
  shared group).
- Clock and weather are dashboard-wide and show for everyone; the weather API key is never
  sent to viewers.

Leaving `AUTH_ADMINS` and `AUTH_ADMIN_GROUPS` unset keeps the old behaviour: every
signed-in user can edit.

## Split Links (desktop / mobile)

Set `SPLIT_LINKS=true` to give every link an optional second address used on small
screens. Useful when the same service is reached differently depending on where you
are - for example a plain `http://` LAN address on a desktop that never leaves the
network, and an `https://` hostname on a phone that roams off it.

```yaml
environment:
  - SPLIT_LINKS=true
```

With the flag on, the link editor gains a **Mobile URL** field. When set, it is used
instead of the main URL on viewports narrower than 640px - the same breakpoint the
dashboard already uses to switch to its mobile layout. Leave it empty and the link
behaves as it always has.

Accepted truthy values: `true`, `1`, `yes`, `on` (case-insensitive). Anything else,
including unset, leaves the feature off.

The mobile address is stored whether or not the flag is enabled, so turning
`SPLIT_LINKS` off and back on never discards what you entered.

## Keyboard Shortcuts

| Key                  | Action                          |
|----------------------|---------------------------------|
| `Ctrl+K` / `⌘K` / `/` | Open search                   |
| `Ctrl+E` / `⌘E`      | Toggle edit mode                |
| `Esc`                | Close modal / search / menu     |
| `Ctrl+=` / `⌘=`      | Zoom in                         |
| `Ctrl+-` / `⌘-`      | Zoom out                        |
| `Ctrl+0` / `⌘0`      | Reset zoom                      |
| `Enter`              | Open focused link               |
| Any hotkey letter    | Open assigned link              |

## Data Persistence

Everything is stored in the `/data` volume:

| Path                 | Contents                        |
|----------------------|---------------------------------|
| `/data/config.json`  | Full dashboard configuration    |
| `/data/icons/`       | Cached SVG icons                |
| `/data/favicon`      | Custom favicon (binary)         |
| `/data/favicon.mime` | MIME type of the custom favicon |

## API

See [docs/API.md](docs/API.md) for the full HTTP endpoint reference.


## Development

```bash
npm install
npm run build:css   # compile Tailwind CSS
npm start           # start the server on port 3000
```

Node.js 18+ is required (uses native `fetch` and `node:http`/`node:https`).
