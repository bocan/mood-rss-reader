# SPEC-030: Phones open on the article list

- **Status:** Done
- **Phase:** 4
- **Depends on:** SPEC-013 (Done)
- **Estimated size:** S

## Context

The phone flow treated the feed picker as the first step on every launch, even
when the active scope was All items. Opening `/` showed the picker with no
article list, and a reload always returned there. The feed picker is useful for
choosing a feed, but it is not the main reading surface.

## Goal

A signed-in phone user at `/` sees the article list immediately. The feed
picker is one tap away with a clear `Feeds` control. The last selected scope
is remembered across a reload. Desktop behavior does not change.

## Non-goals

- Changing desktop navigation or the sidebar.
- Putting feed/folder scope into the URL.
- Syncing the remembered phone scope across devices.
- Reworking the bottom navigation.

## Data model changes

None. A new localStorage key, `reader:phone-scope`, stores the phone's last
scope (`feedId`, `folderId`, `starred`, `shared`, or `attention`). It is added
to `USER_STORAGE_KEYS`, so a sign-out or account switch clears it.

## Web / UI changes

### Phone steps (`apps/web/src/hooks/use-phone-step.ts`)

- The default step is `list`. History state `phoneFeeds: true` marks the feed
  picker step.
- `backToFeeds` on the default list pushes the picker entry. On a list reached
  from the picker (`phoneFromFeeds: true`), it pops back to that same picker
  entry with `navigate(-1)`.
- `goToList` from the picker pushes a list entry with `phoneFromFeeds: true`,
  so the list shows the Back-to-feeds state and browser Back returns to the
  picker. It is a no-op when the list step is already active.
- `ReaderHistoryState` replaces `phoneList` with `phoneFeeds` and
  `phoneFromFeeds`. Other history markers such as `readerFromList` are kept.

### Header control (`ReaderPage.tsx`)

When a phone is on the list without an open article, the top bar shows a
`Feeds` button. It opens the picker, and includes a back chevron plus the title
`Back to feeds` when the list was reached from the picker. Desktop renders no
phone controls.

### Remembered scope (`apps/web/src/lib/phone-scope.ts`)

- `readPhoneScope()` parses and validates the saved scope, ignoring malformed
  JSON, invalid UUIDs, or unknown attention tiers.
- `writePhoneScope()` saves the current scope and removes the key on All items.
- `ReaderPage` seeds `filters` from the saved scope only on phones and writes
  it back on scope changes. The existing gone-feed and gone-folder fallbacks
  still reset to All items if a remembered subscription no longer exists.

## Acceptance criteria

- [x] A signed-in phone user at `/` sees the unread article list, not only the feed picker.
- [x] The feed picker is one visible tap away from the list.
- [x] Selecting a feed still shows that feed's list and a way back to the picker.
- [x] Reloading the list keeps the list view and the current scope when possible.
- [x] Tests cover the phone initial state and navigation between picker and list.

## Testing

- Hook tests for the default list step, opening/closing the picker, back
  chevron history behavior, article history preservation, and desktop no-op.
- Unit tests for remembered-scope read/write, malformed data, and All items
  clearing the key.
- Existing storage cleanup tests cover the new key through `USER_STORAGE_KEYS`.
