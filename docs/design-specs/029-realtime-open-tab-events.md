# SPEC-029: Realtime feed events for open tabs

- **Status:** Done
- **Phase:** 4
- **Depends on:** SPEC-021 (Done), SPEC-027 (Done)
- **Estimated size:** M

## Context

WebSub pushes stored articles at once, but an open tab learned about them only
through the 3-minute live refresh or window focus. Feed polling runs in a
separate worker process, so an in-process browser event emitter would miss
polling updates. Polling and WebSub both store new articles through
`storeNewArticles()`.

## Goal

When a feed stores new articles, every open tab of a subscribed user gets a
small Server-Sent Event within a few seconds. The sidebar counts, feed state,
and "N new articles" banner refresh without moving the article list. The
existing 3-minute polling stays as a fallback.

## Non-goals

- Sending full article bodies, titles, or URLs over the event stream.
- Replacing polling or WebSub delivery guarantees.
- Browser Web Push or background notifications (SPEC-027 covers webhooks).
- Per-feed or per-kind event filters on the client.

## Data model changes

None. Postgres `LISTEN` / `NOTIFY` is used only as a cross-process channel, not
as a stored table.

## API changes

### Event emission (`apps/api/src/lib/feed-events.ts`)

- `publishFeedArticles(feedId, count)` sends a JSON payload
  `{ feedId, count, at }` on the `mood_feed_articles` channel with
  `pg_notify`. It never throws, so an event failure cannot stop ingestion.
- `storeNewArticles()` publishes after filter rules run and before notification
  webhooks, for both polling and WebSub callbacks.
- `ensureFeedEventListener()` starts one dedicated Postgres.js `listen`
  connection per API process. `stopFeedEventListener()` unlistens on app close.
- A received payload is routed only to connected users subscribed to that
  feed, using the `subscriptions` table.
- `FeedEventHub` holds in-process SSE connections by user and enforces a
  per-user connection limit of 5.

### SSE route (`apps/api/src/routes/events.ts`)

`GET /api/events`, authenticated by the session cookie:

- Returns `429 too_many_event_streams` when the user is at the connection limit.
- Responds with `text/event-stream`, `cache-control: no-cache`, and
  `x-accel-buffering: no`.
- Sends `retry: 5000` and an initial `: connected` comment, then a `: keepalive`
  comment every 25 seconds.
- Sends `event: articles` frames with the shared `FeedArticlesEvent` payload.
- Cleans up the connection and heartbeat on close or error. App shutdown closes
  all streams and stops the Postgres listener.

## Web changes

`apps/web/src/lib/live-events.ts`:

- `invalidateLiveQueries(qc)` invalidates `['counts']`, `['feeds']`, and
  `['new-articles']`. It never invalidates `['articles']`, so the list does not
  jump while someone reads.
- `useLiveEvents()` opens `EventSource('/api/events')`, listens for `articles`,
  and ignores malformed payloads.
- Browser auto-reconnect handles transient errors. If the stream reaches
  `CLOSED`, the hook reconnects with exponential backoff capped at 30 seconds,
  reset on open or a valid event. Offline and online events close and reopen
  the stream.
- `liveQueryOptions` keeps the 3-minute polling fallback unchanged.

`App.tsx` mounts `LiveEventsBridge` when signed in, keyed by user id.

`FeedSettingsDialog` copy now says `Realtime via WebSub; open tabs update live`.

## Shared contract

`packages/shared/src/live-events.ts` exports `FEED_ARTICLES_EVENT` (`articles`),
`FeedArticlesEvent`, and `parseFeedArticlesEvent()` so the API and web client
validate the same shape.

## Acceptance criteria

- [x] A WebSub push updates sidebar counts and the new-article banner in an open tab within a few seconds.
- [x] A polling fetch also emits the same update.
- [x] The list does not jump while the user reads an article.
- [x] The client reconnects after a network drop and still has polling as fallback.
- [x] Tests cover the event emitter and client invalidation.

## Testing

- Shared tests for parsing valid and invalid event payloads.
- API unit tests for `FeedEventHub` delivery, failure isolation, per-user limit,
  cleanup, and SSE frame formatting.
- API integration tests for auth, SSE delivery of a stored article, subscribed
  user routing, and the connection limit.
- Web tests for live query invalidation, malformed events, reconnect backoff,
  unmount cleanup, and the polling fallback constant.
