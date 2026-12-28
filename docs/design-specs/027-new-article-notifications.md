# SPEC-027: New-article webhook notifications

- **Status:** Done
- **Phase:** 4
- **Depends on:** SPEC-021 (Done), SPEC-022 (Done), SPEC-025 (Done)
- **Estimated size:** M

## Context

Mood Reader had no notification channel. New articles appeared only while the
app was open, and Spec 013 explicitly deferred background push. The scan issue
(#406) asked for a small, self-hosted-friendly path without SMTP or VAPID
setup. A per-user outbound webhook URL gives users a delivery target now and
leaves browser push as a later addition.

## Goal

A user can save a public http(s) webhook URL, choose notifications for all
feeds or only Must-read (precious) feeds, set optional quiet hours, send a test
notification, and remove the target. Each newly ingested article produces at
most one webhook POST per eligible subscriber.

## Non-goals

- Web Push / VAPID keys, service worker push handlers, email, and RSS digests.
- Retrying failed deliveries or queueing notifications for later.
- Deferring quiet-hour notifications until the window ends. They are skipped.
- Per-feed notification overrides or a separate notification target per feed.
- Private, loopback, or link-local targets. User-supplied URLs go through the
  existing SSRF guard, so targets must resolve to public addresses.

## Data model changes

`apps/api/src/db/schema.ts`:

- `notification_settings`: one row per user (`user_id` primary key), with
  `mode` (`off` | `must_read` | `all`), nullable `target_url`, nullable
  `quiet_hours_start` / `quiet_hours_end` (`HH:MM`), `timezone` (IANA, default
  `UTC`), and `updated_at`.
- `notification_deliveries`: composite primary key `(user_id, article_id)`
  plus an index on `article_id`. The row is claimed with conflict-ignore
  before sending, so concurrent or repeated ingestion cannot send a second
  notification for the same user and article. Rows cascade with the user or
  article.

Migration: generated `0031_fine_mother_askani.sql`.

## API changes

Shared schemas in `packages/shared/src/schemas/notifications.ts`:

- `quietTimeSchema`: `HH:MM` in 24-hour time.
- `timeZoneSchema`: a valid IANA timezone accepted by `Intl`.
- `notificationTargetUrlSchema`: trimmed http(s) URL up to 2048 characters,
  refusing credentials.
- `updateNotificationSettingsSchema`: partial PUT body.

Authenticated routes in `apps/api/src/routes/notifications.ts`:

- `GET /api/notifications`: the caller's settings or defaults.
- `PUT /api/notifications`: merges fields, upserts the row, rejects an active
  mode without a URL, and rejects one-sided quiet hours.
- `DELETE /api/notifications/target`: clears the URL and sets mode to `off`.
- `POST /api/notifications/test`: sends a test payload to the saved URL,
  rate-limited per user (5 per minute). Returns 502 on delivery failure.

The target URL is never logged. `deliverWebhook()` uses `publicFetchHeaders()`
so DNS, redirects, and connection addresses are checked by the public-fetch
guard.

## Delivery behaviour

`dispatchNewArticleNotifications(feedId, articles, now)` runs in
`storeNewArticles()` after `applyFilterRules()` and after the article
transaction commits. Polling and WebSub pushes share that path.

For each subscribed user:

1. A setting is eligible when its mode matches the subscription's attention
   tier: `all` accepts every tier, `must_read` accepts `precious` only.
2. A quiet-hours window that contains `now` in the stored timezone skips the
   user. The window is half-open and wraps midnight when the end is earlier
   than the start.
3. An `article_states.read = true` row for that user and article skips the
   article. This covers filter rules that mark an article read.
4. Remaining `(user, article)` pairs are claimed in `notification_deliveries`.
   Sends run with concurrency 8; failures are logged by article id only and do
   not stop other targets or ingestion.

Payload:

```json
{
  "event": "new_article",
  "article": {
    "id": "uuid",
    "title": "Title",
    "url": "https://example.com/post",
    "publishedAt": "2026-01-01T12:00:00.000Z",
    "feedId": "uuid",
    "feedTitle": "Feed title"
  }
}
```

## Web / UI changes

`NotificationsSection` in `SettingsPage.tsx`:

- Segmented mode control: Off / Must read / All feeds.
- Notification URL field with a JSON POST hint.
- Quiet-hours start/end time inputs, with the browser timezone sent on save.
- Save, Send test (uses the saved URL), and Remove target buttons.
- Inline validation and server error text, plus success feedback.

Hooks live in `apps/web/src/lib/notifications.ts` and are not persisted offline.

## Acceptance criteria

- [x] A user can opt in to notifications for all feeds or only Must-read feeds.
- [x] A newly ingested article triggers at most one notification per user.
- [x] Rules that mark an article read prevent a notification for it.
- [x] A failing notification target does not stop feed ingestion or other targets.
- [x] Users can disable notifications and delete their target.
- [x] Tests mock the delivery transport and cover deduplication, quiet hours,
      and rule-skipped articles.
- [x] WebSub pushes use the same notification path as polling.

## Testing

- Shared schema tests for URLs, quiet times, and timezones.
- API unit tests for mode/tier matching and quiet-hours boundaries across
  midnight, timezones, DST, and invalid input.
- API integration tests with mocked `undici` and DNS for settings routes, test
  sends, SSRF blocking, dedupe, Must-read filtering, rule-read skipping, quiet
  hours, failing targets, and a signed WebSub push.
- Web tests for the Settings section save validation, test button, and target
  removal.
- Full API integration suite confirms existing feed, rules, and WebSub tests
  still pass.
