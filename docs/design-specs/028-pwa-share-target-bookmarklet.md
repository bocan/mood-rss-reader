# SPEC-028: PWA share target and subscribe bookmarklet

- **Status:** Done
- **Phase:** 4
- **Depends on:** SPEC-013 (Done), SPEC-023 (Done)
- **Estimated size:** S

## Context

Mood Reader installs as a PWA, but the manifest had no `share_target`. A page
shared from Android or another mobile browser could not open the subscribe
flow. Desktop users also had no one-click way to send the current page to
Mood Reader. The subscribe dialog already resolves site URLs, feed URLs, and
social profiles, and the API already returns ambiguous candidates, so the
missing pieces were an entry point and URL extraction.

## Goal

A shared page URL opens `/subscribe` with the Add subscription dialog
pre-filled and submitted automatically. A signed-out user signs in and returns
to that same target. A desktop bookmarklet in Settings opens the same
pre-filled dialog.

## Non-goals

- A custom share target for files, images, or POST bodies. The manifest uses
  the GET form with `url`, `title`, and `text` query parameters.
- Subscribing directly to a title or text with no URL. The dialog opens blank
  for manual input if no URL can be extracted.
- A browser extension or native share provider.
- Changing feed discovery or ambiguous-candidate behavior on the API.

## Data model changes

None.

## Web / UI changes

### Manifest (`apps/web/vite.config.ts`)

The PWA manifest gains:

```ts
share_target: {
  action: '/subscribe',
  method: 'GET',
  params: { title: 'title', text: 'text', url: 'url' },
}
```

Android browsers now list the installed Mood Reader PWA in the share sheet for
a page URL.

### Share parsing (`apps/web/src/lib/share-target.ts`)

- `resolveSharedUrl(search)` prefers the `url` parameter when it normalizes to
  an http(s) URL, then finds the first URL in `text`, then in `title`.
- `extractSharedUrl(text)` matches `http(s)://` URLs and trims sentence
  punctuation and unmatched closing brackets while keeping balanced URL
  parentheses.
- `bookmarkletHref(origin)` builds a `javascript:` bookmarklet that opens
  `${origin}/subscribe?url=<current page>&title=<document title>` in a new tab.
  The target instance origin comes from the app origin, not the page being
  shared.

### Subscribe route and dialog

`App.tsx` adds `/subscribe`. When signed in it renders `ReaderPage`, which
detects the share target and opens `SubscribeDialog` with `initialUrl` and
`autoSubmit`. The dialog submits once per opening through the existing
`POST /feeds` flow. A 409 ambiguous response shows the existing candidate list.
Canceling or completing the flow replaces the `/subscribe` URL with `/`.

### Login return

`apps/web/src/lib/login-redirect.ts`:

- `loginRedirectPath(pathname, search)` sends signed-out protected routes to
  `/login?next=<encoded path+query>`.
- `postLoginPath(search)` validates and returns the `next` target.
- `safeNextPath` accepts only same-app absolute paths and rejects
  protocol-relative URLs, backslash variants, control characters, and the
  login/register pages.

All protected routes use the login path so the subscribe query survives the
round trip.

### Bookmarklet in Settings

`ShareTargetSection` in `SettingsPage.tsx` explains the mobile share sheet and
shows a draggable "Subscribe in Mood Reader" link plus a read-only bookmarklet
code field with a copy button and manual-copy fallback.

## Acceptance criteria

- [x] An installed Android PWA appears in the system share sheet for a page URL.
- [x] Sharing a URL opens Add subscription pre-filled and submits it.
- [x] Sign-in return preserves the shared URL and opens the dialog after login.
- [x] A URL inside share text is found and used.
- [x] A bookmarklet can open the same pre-filled dialog from a desktop browser.
- [x] Tests cover share parameter parsing and login redirect behavior.

## Testing

- Unit tests for `extractSharedUrl`, `resolveSharedUrl`, and `bookmarkletHref`.
- Unit tests for `safeNextPath`, login redirect round trip, and unsafe targets.
- Dialog tests for share-target prefill and one-shot auto-submit.
- App route tests for the signed-out login redirect and signed-in return to
  `/subscribe`.
- Settings section tests for the bookmarklet link, code field, and copy
  fallback.
- `pnpm --filter @rss/web build` verifies the generated manifest includes
  `share_target`.
