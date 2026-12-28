# Mood Reader

A calm, self-hosted RSS reader for people who miss the old web.

<img width="1652" height="1019" alt="Screenshot 2026-12-12 at 23 58 33" src="https://github.com/user-attachments/assets/f4347005-883d-459d-8161-69502e250fc0" />

There is no algorithm here. No ranking, no "For You", no engagement bait.
Just the sites you chose to follow, in the order they published, in a quiet
interface that gets out of your way. It runs as a single container next to a
Postgres database, and it is multi-user from the ground up, so your family,
your club, or your team can read on the same instance without stepping on
each other.

## Why you might like it

- **Reading first.** Three list layouts (cards, list, magazine), comfortable
  and compact densities, and article views that fit the piece: Feed (the
  feed's own content), Extracted (a clean readability copy), Web (the full
  page), or Automatic to choose Feed or Extracted per article. Long-form text
  is set in a proper serif at a readable measure.
- **Your keyboard works.** `j`/`k` through articles, `m` toggle read, `s`
  star, `a` mark all read in the current view, `/` search, `?` full shortcut
  overlay. The mouse is optional.
- **Fast, honest search.** Postgres full-text search across everything you
  are subscribed to, with phrase and exclusion syntax, ranked sensibly. Save
  a search to the sidebar, and let rules mark read or star new articles for
  you.
- **It can tell you when something arrives.** Optional webhook notifications
  for every new article, or only Must read feeds, with quiet hours and a test
  button. Open tabs update live when WebSub or polling finds posts.
- **It respects your attention.** Unread-only mode, mark-all-read that does
  what it says with Undo, per-feed controls (custom titles, Skim / Must read
  attention levels, hide from All Items), and folders and subfolders that
  drag and drop. On a phone, it opens on your article list and remembers the
  last feed or folder.
- **It looks after itself.** Feeds are discovered from a plain site URL,
  favicons fetched, HTML sanitized server-side before it ever reaches your
  browser, and articles deduplicated globally no matter how many users
  subscribe.
- **It works offline.** Installable PWA with cached articles, so the train
  tunnel does not end your morning read. On a phone, share a page to Mood
  Reader to open a prefilled subscription. On desktop, the bookmarklet in
  Settings does the same from any browser.
- **It is part of the open web.** Share what you read on a public page that
  is itself a feed, publish your blogroll, get posts in seconds from feeds
  with a WebSub hub, and follow Mastodon and Bluesky people like any blog.
  A star keeps a readable copy, so a dead link does not take the article
  with it.
- **It is yours.** OPML import and export (leave whenever you like), eight
  named themes from paper-warm to void-black, sessions in your own database,
  and not a single external service in the serving path.
- **Built to be read by screen readers too.** Live-region announcements,
  focus-managed dialogs, skip links, labeled controls.

The first account to register becomes the admin. Set `SETUP_TOKEN` before
exposing a fresh instance to require that token for the first admin
registration. After that, open registration, invites, or closed, your call.

## Stack

| Layer    | Choice                                         |
| -------- | ---------------------------------------------- |
| Language | TypeScript everywhere                          |
| Web      | React 19 + Vite, React Router, TanStack Query  |
| Styling  | Tailwind CSS v4 + shadcn/ui (Radix)            |
| API      | Fastify 5                                      |
| Worker   | Node process polling feeds on an interval      |
| Database | PostgreSQL via Drizzle ORM                     |
| Auth     | Self-rolled session cookies (argon2id hashing) |
| Monorepo | pnpm workspaces + Turborepo                    |

## Layout

```
apps/
  web/      React SPA (Vite)
  api/      Fastify API + feed-polling worker + Drizzle schema
packages/
  shared/   Zod schemas + types shared by web and api
docker/     Dockerfile + compose files
.github/    CI (lint/typecheck/test/build) + GHCR image publish
```

The API serves the built SPA from the same origin in production, so the whole
app is one container image (plus Postgres).

## Getting started (development)

Prerequisites: Node 22+, pnpm, Docker.

```bash
cp .env.example .env          # set SESSION_SECRET and APP_ORIGIN=http://localhost:5173
pnpm install

# Start Postgres only; run the app on the host for hot reload.
pnpm docker:dev
pnpm db:migrate               # apply the migrations committed in apps/api/drizzle

pnpm dev                      # web on :5173, api on :3000 (proxied)
```

Register the first account through the UI. The **first** user to register becomes
the admin. For a new public deployment, set `SETUP_TOKEN` in `.env` first; the
register form will ask for it once, and it is not needed after setup.

To run the feed worker locally:

```bash
pnpm --filter @rss/api dev:worker
```

## Production (single stack)

```bash
cp .env.example .env          # set SESSION_SECRET, POSTGRES_PASSWORD, SITE_ADDRESS and matching APP_ORIGIN
docker compose -f docker/docker-compose.yml up -d --build
```

Set `APP_ORIGIN` to the exact public HTTPS origin, for example
`https://your-mac.local` matching `SITE_ADDRESS`. The API accepts state-changing
requests only from that origin. `APP_ORIGIN` and `PUBLIC_URL` must be HTTP(S)
origins with no path, and they are normalized to scheme plus host plus port.
Set a strong `POSTGRES_PASSWORD`; the default `rss` password is for development
only. Set `PUBLIC_URL` too if WebSub push or public links are needed.

This starts Postgres, runs migrations once, then launches the API (serving the
SPA on `:3000`) and the feed worker. The supplied compose file binds the API
port to `127.0.0.1` only, so LAN clients reach the app through the reverse
proxy.

### Postgres 18 volumes and upgrading from Postgres 17

Both compose files use `postgres:18-alpine` and mount the named volume at
`/var/lib/postgresql`. Postgres 18 keeps its data in a versioned directory under
that path (`/var/lib/postgresql/18/docker`). Do not use the old
`/var/lib/postgresql/data` mount path with the 18 image; it stops during
startup.

A volume created by `postgres:17-alpine` is not compatible with the 18 image in
place. If you have an existing volume, stop the stack, dump the database with a
temporary Postgres 17 container, remove the old volume, start the new stack, and
restore the dump. These examples use the default production volume
`rss-reader_db-data` and user `rss`. Change the volume name for the development
volume (`rss-reader-dev_db-data-dev`) and set the database user and password
from your `.env`.

```bash
docker compose -f docker/docker-compose.yml down
docker run --rm -d --name mood-pg17 \
  -e POSTGRES_PASSWORD=unused \
  -v rss-reader_db-data:/var/lib/postgresql/data postgres:17-alpine
until docker exec mood-pg17 pg_isready -U rss >/dev/null 2>&1; do sleep 1; done
docker exec mood-pg17 pg_dumpall -U rss > mood-backup.sql
docker rm -f mood-pg17
docker volume rm rss-reader_db-data

docker compose -f docker/docker-compose.yml up -d db
docker compose -f docker/docker-compose.yml exec -T db psql -U rss -d rss < mood-backup.sql
docker compose -f docker/docker-compose.yml up -d --build
```

For the development stack, replace the compose command with
`docker compose -f docker/docker-compose.dev.yml` and use the development
volume name. Keep `mood-backup.sql` until you verify the restored articles and
accounts.

### Reverse proxy and public URLs

The supplied compose stack puts Caddy in front of the API. Caddy terminates
HTTPS, and the API trusts only Caddy's fixed container address through
`TRUSTED_PROXIES` (`172.30.0.2` by default, set by the compose file). Keep the
three `header_up` lines in `docker/Caddyfile`: they overwrite the forwarding
headers from the client instead of trusting what the client sent. If you
change the compose network or use another Caddy container, set
`TRUSTED_PROXIES` to that proxy's IP address or CIDR.

On the default LAN setup, Caddy uses its internal CA. Install its root
certificate on each client before trusting the site; the commands are at the
top of `docker/Caddyfile`. For a public domain, change `SITE_ADDRESS` and the
Caddyfile TLS setting as described in that file.

If you use nginx instead, remove or disable the supplied Caddy service and
point nginx at the API: `http://127.0.0.1:3000` for nginx on the host, or
`http://api:3000` for nginx on the compose network. Set `TRUSTED_PROXIES` to
`127.0.0.1` for host nginx, or to the nginx container IP or compose subnet CIDR.
Do not trust a broad range or `0.0.0.0/0`. Set the forwarding headers at the
public edge, and allow request bodies at least as large as
`max(MAX_FEED_BYTES, OPML_MAX_BYTES + 64 KiB)`. With the defaults that is
16 MiB; Nginx's default 1 MB limit is too small for WebSub pushes and large
OPML imports.

Example nginx configuration. Put the `map` and `log_format` in the `http`
block, and replace the certificate paths:

```nginx
# Hide the WebSub callback capability token from access logs.
map $request_uri $mood_log_uri {
    ~^/api/websub/callback/  /api/websub/callback/[redacted];
    default                  $request_uri;
}
log_format mood '$remote_addr [$time_local] "$request_method $mood_log_uri $server_protocol" '
                '$status $body_bytes_sent "$http_referer" "$http_user_agent"';

server {
    listen 80;
    server_name reader.example.com;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name reader.example.com;
    ssl_certificate     /etc/ssl/reader/fullchain.pem;
    ssl_certificate_key /etc/ssl/reader/privkey.pem;

    client_max_body_size 17m;
    access_log /var/log/nginx/access.log mood;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
    }
}
```

If another trusted proxy is in front of nginx, use
`$proxy_add_x_forwarded_for` and configure nginx real-IP handling for that
proxy. Forward all paths, including `/api/` and `/u/`; the API serves the SPA,
the API, public share pages, and WebSub callbacks. Caddy has no default body
size limit, but if you add one, match the same size. Caddy does not enable
access logs by default; if you enable them, redact the
`/api/websub/callback/<token>` path or do not log callback URLs.

Public share pages and feeds build absolute links from `PUBLIC_URL` when set,
otherwise from `APP_ORIGIN`. They never use the request `Host` header. Set
`PUBLIC_URL` to the public HTTPS base origin and `APP_ORIGIN` to the public web
origin, for example `https://reader.example.com`. `PUBLIC_URL` is also the base
for WebSub callback URLs; WebSub stays inactive when it is unset. Hubs must use
HTTPS, and the reverse proxy must route `/api/websub/callback/<token>` to the
API. The callback token is a capability, so keep it out of proxy access logs.
The API redacts it in its own request logs.

### Environment variables

Most variables are read by both the API and the worker. Compose passes the
variables in `docker/docker-compose.yml`; if you run the services directly,
pass the values in the process environment. The defaults below match
`apps/api/src/env.ts`.

**Server and proxy**

| Variable          | Default                 | Purpose                                                                                                                                                         |
| ----------------- | ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`        | `development`           | Set to `production` in the supplied stack. Production sets Secure session cookies.                                                                              |
| `API_PORT`        | `3000`                  | API listen port for direct runs. Compose maps host port `127.0.0.1:${API_PORT:-3000}` to container port `3000`.                                                 |
| `API_HOST`        | `0.0.0.0`               | API bind address.                                                                                                                                               |
| `APP_ORIGIN`      | `http://localhost:5173` | Exact browser origin for CORS and CSRF checks. Use the public HTTPS origin in production.                                                                       |
| `PUBLIC_URL`      | unset                   | Public HTTPS origin for share and blogroll links and WebSub callbacks. Falls back to `APP_ORIGIN` for public links; WebSub stays off when unset.                |
| `TRUSTED_PROXIES` | unset                   | Comma-separated proxy IP addresses or CIDRs whose `X-Forwarded-*` headers are trusted. Set it to your nginx or Caddy proxy; leave it unset for direct exposure. |
| `SITE_ADDRESS`    | `localhost`             | Host name Caddy serves. Compose Caddy service only. Keep `APP_ORIGIN` in step with it.                                                                          |

**Database (compose)**

| Variable            | Default         | Purpose                                                                    |
| ------------------- | --------------- | -------------------------------------------------------------------------- |
| `DATABASE_URL`      | required by API | PostgreSQL connection URL. Compose builds it from the `POSTGRES_*` values. |
| `POSTGRES_USER`     | `rss`           | Compose PostgreSQL user.                                                   |
| `POSTGRES_PASSWORD` | `rss`           | Compose PostgreSQL password. Change it in production.                      |
| `POSTGRES_DB`       | `rss`           | Compose PostgreSQL database name.                                          |

**Authentication and security**

| Variable           | Default  | Purpose                                                                                                                                |
| ------------------ | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `SESSION_SECRET`   | required | Random secret of at least 16 characters (use 32 or more bytes). Signs search pagination cursors. Generate with `openssl rand -hex 32`. |
| `SESSION_TTL_DAYS` | `30`     | Session lifetime in days. Changing your password revokes your other sessions.                                                          |
| `SETUP_TOKEN`      | unset    | Optional one-time token required to register the first admin account. Remove it after setup.                                           |

**Feeds, OPML, and quotas**

| Variable                     | Default             | Purpose                                                                                                                       |
| ---------------------------- | ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `FEED_POLL_INTERVAL_SEC`     | `60`                | Worker wake interval in seconds. This gates the shortest effective poll interval.                                             |
| `FEED_POLL_CONCURRENCY`      | `8`                 | Maximum feeds fetched at the same time.                                                                                       |
| `MAX_FEED_BYTES`             | `16777216` (16 MiB) | Maximum feed document bytes for polling and the WebSub callback body limit. Also use it to size the reverse proxy body limit. |
| `OPML_MAX_BYTES`             | `5242880` (5 MiB)   | Maximum OPML import size. The JSON request limit adds 64 KiB.                                                                 |
| `MAX_SUBSCRIPTIONS_PER_USER` | `1000`              | Maximum active subscriptions per user.                                                                                        |
| `MAX_FEEDS_PER_USER`         | `1000`              | Maximum distinct feeds a user may be the first to add while someone still follows them.                                       |
| `MAX_CREATED_FEEDS_PER_USER` | `5000`              | Maximum feed rows one user may create in total, including orphans in the restore window.                                      |
| `MAX_FOLDERS_PER_USER`       | `1000`              | Maximum folders per user. Manual folder creation and OPML import share this quota.                                            |

**Web build**

| Variable            | Default | Purpose                                                                        |
| ------------------- | ------- | ------------------------------------------------------------------------------ |
| `VITE_API_BASE_URL` | empty   | Build-time API base URL. Leave empty when the web app and API share an origin. |

Compose-only and build-time variables in `.env.example`: `SITE_ADDRESS` is used
by the compose Caddy service, and `VITE_API_BASE_URL` is read at web build
time. The development compose file binds Postgres to `127.0.0.1:5432` only.

### Security defaults worth knowing

- Session tokens are stored as SHA-256 hashes in the database. Expired sessions
  are deleted by the worker, and password changes revoke other sessions.
- The server blocks private network targets for outbound fetches. Private or
  local hosts are also dropped from feed links, images, favicons, enclosures,
  and sanitized article HTML before the browser can load them.
- WebSub hubs must use HTTPS. Callback tokens are redacted from API request
  logs, and reverse proxy logs must keep them out too.
- Public share pages, feeds, and blogroll responses send `Cache-Control: no-store`.

### The published image

Each push to `main` (and each `v*` tag) publishes
`ghcr.io/bocan/mood-rss-reader` for `linux/amd64` and `linux/arm64`, with an
SBOM and full SLSA provenance attached for each platform, and a keyless cosign
signature on the digest of the multi-platform index. To check an image before
you run it:

```bash
cosign verify ghcr.io/bocan/mood-rss-reader:main \
  --certificate-identity https://github.com/bocan/mood-rss-reader/.github/workflows/docker-publish.yml@refs/heads/main \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com

docker buildx imagetools inspect ghcr.io/bocan/mood-rss-reader:main --format '{{ json .SBOM }}'
docker buildx imagetools inspect ghcr.io/bocan/mood-rss-reader:main --format '{{ json .Provenance }}'
```

For a `v*` tag, the identity ends in `@refs/tags/<tag>`.

### Updating a server from cron

`scripts/update-image.sh` checks the registry for a new image, verifies its
cosign signature, and only then pulls it by digest, recreates the `api` and
`worker` services, waits for the API, and reloads nginx. A failed check
changes nothing. It needs `docker` with buildx and `flock`; cosign runs from
its official image if it is not installed. The settings are at the top of the
script.

```bash
*/30 * * * * COMPOSE_DIR=/srv/mood /srv/mood/update-image.sh >> /var/log/mood-update.log 2>&1
```

The script reloads a container named `nginx` by default. Set
`NGINX_CONTAINER=<name>` for another nginx container. On the supplied Caddy
stack use `NGINX_CONTAINER=` to skip the nginx step. Caddy normally resolves
`api:3000` again on its own; if your Caddy setup caches the old API container
address, reload or restart the `caddy` service after an update.

## Useful scripts

| Command            | What it does                                |
| ------------------ | ------------------------------------------- |
| `pnpm dev`         | Run web + api in watch mode                 |
| `pnpm build`       | Build all packages                          |
| `pnpm lint`        | ESLint across the workspace                 |
| `pnpm typecheck`   | `tsc --noEmit` across the workspace         |
| `pnpm test`        | Run tests (Vitest)                          |
| `pnpm db:generate` | Generate Drizzle migrations from the schema |
| `pnpm db:migrate`  | Apply migrations                            |
| `pnpm db:studio`   | Open Drizzle Studio                         |

## Data model

Feeds and articles are stored **once, globally**, and deduplicated by URL / guid.
Per-user data lives in `subscriptions` (which feeds a user follows) and
`article_states` (read / starred). This keeps storage flat as users grow and lets
the worker fetch each feed a single time regardless of how many people subscribe.

## What it does today

- [x] Feed discovery from a site URL + favicon fetching
- [x] OPML import / export
- [x] Reading views: cards, list, magazine (+ comfortable/compact density)
- [x] Article views: Feed (the feed's own content), Extracted (readability),
      and Web (the full page), plus Automatic (per-article choice that you can
      restore after a manual view switch)
- [x] Full-text search (Postgres `tsvector`)
- [x] Keyboard-driven navigation (j/k, mark read, star)
- [x] Mark-all-read, filters (unread / starred / by folder)
- [x] Keyset pagination + infinite scroll
- [x] HTML sanitization of article content
- [x] PWA / offline support
- [x] PWA share target and desktop bookmarklet
- [x] Phone list-first navigation with remembered scope
- [x] Live open-tab updates over SSE
- [x] New-article webhook notifications (all feeds or Must read, quiet hours)
- [x] Per-user settings + themes
- [x] Admin, invites, and multi-user management

### The open-web era

The phase that leans into what made the old web good. Each item has its
spec in [`docs/design-specs`](docs/design-specs).

- [x] **Sharing and shared items** ([SPEC-019](docs/design-specs/019-sharing-and-shared-items.md)):
      a proper share button, Google-Reader-style shared items with notes, an
      opt-in public linkblog at `/u/you` that is itself an Atom + JSON feed
      others can subscribe to, and a Community view of what others on your
      instance share.
- [x] **Public blogrolls** ([SPEC-020](docs/design-specs/020-public-blogroll.md)):
      a "who I read" page with an importable OPML twin.
- [x] **Realtime delivery via WebSub** ([SPEC-021](docs/design-specs/021-websub-realtime.md)):
      new posts arrive in seconds when a feed offers a hub; polite polling
      otherwise. Open tabs update counts and the new-article banner live.
- [x] **Attention levels** ([SPEC-022](docs/design-specs/022-attention-tiers.md)):
      mark a feed Skim (no unread guilt, ever) or Must read (never miss a
      post).
- [x] **Follow the new social web too** ([SPEC-023](docs/design-specs/023-social-web-profiles.md)):
      paste a Mastodon, Bluesky or Medium profile, or a `@user@instance`
      handle, and it just subscribes; their pages were feeds all along.
- [x] **Link-rot armor** ([SPEC-024](docs/design-specs/024-link-rot-armor.md)):
      starring keeps a readable copy of the page, every article has a
      Wayback Machine link for pages that already died, and admins can set
      how long to keep old articles (starred and shared ones are always kept).
- [x] **Saved searches and rules** ([SPEC-025](docs/design-specs/025-saved-searches-and-rules.md)):
      save a search, scope and all, to the sidebar, and set rules that mark
      read or star new articles as they arrive ("title contains sponsored:
      mark it read"), with a button to run a rule over older articles too.
- [x] **IndieWeb identity** ([SPEC-026](docs/design-specs/026-indieweb-identity.md)):
      add your website, a photo and your other profiles, and your public
      pages carry a proper `h-card` with `rel="me"` links (so Mastodon can
      show them as verified), shares marked up as bookmarks, and blogroll
      discovery.

### Notifications, mobile, and polish

- [x] **New-article webhook notifications** ([SPEC-027](docs/design-specs/027-new-article-notifications.md)):
      per-user webhook target, Off / Must read / All feeds modes, quiet
      hours, test and remove controls, and rule-aware dedupe.
- [x] **Share target and bookmarklet** ([SPEC-028](docs/design-specs/028-pwa-share-target-bookmarklet.md)):
      share a page to the installed PWA on a phone, or use the desktop
      bookmarklet in Settings, to open a prefilled subscription.
- [x] **Live open tabs** ([SPEC-029](docs/design-specs/029-realtime-open-tab-events.md)):
      WebSub and poller updates arrive over SSE, refreshing counts and the
      new-article banner without moving the list.
- [x] **Phones open on the article list** ([SPEC-030](docs/design-specs/030-phone-start-on-list.md)):
      the feed picker is one Feeds tap away, and the last scope is remembered.
- [x] **Automatic article view** ([SPEC-031](docs/design-specs/031-automatic-article-view-choice.md)):
      Auto is a real switch option with the resolved view shown, and a
      manual pick can return to Auto for the open article.

## What's coming

Every spec in [`docs/design-specs`](docs/design-specs) is built. New work
starts as a new spec there.

## License

[MIT](LICENSE). Copyright (c) 2026 Chris Funderburg.
