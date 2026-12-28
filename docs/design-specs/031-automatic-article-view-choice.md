# SPEC-031: Automatic article view as an explicit, restorable choice

- **Status:** Done
- **Phase:** 4
- **Depends on:** SPEC-004 (Done), SPEC-018 (Done)
- **Estimated size:** S

## Context

When the default article view was Automatic, the reading pane highlighted the
resolved concrete view (Feed or Extracted) and showed a separate `Auto` pill.
The selected state was ambiguous, clicking the highlighted button created a
manual override, and the switch had no way back to Automatic for that article.

## Goal

Automatic is a real selected option in the article view switch. The resolved
view is shown as secondary text on the selected Auto button. A manual switch
shows the chosen concrete view as selected, and clicking Auto restores
automatic resolution for the open article. Fixed defaults and feed overrides
keep the three concrete choices with no Auto option.

## Non-goals

- Changing how `resolveAutoView()` decides between Feed and Extracted.
- Persisting manual overrides beyond the open article.
- Adding Automatic as a per-feed override.
- Changing Settings or feed-settings labels.

## Data model changes

None.

## Web / UI changes

`apps/web/src/components/reading-pane/ReadingPane.tsx`:

- Compute `base` from the feed override or user default.
- When `base === 'auto'`, the switch options are `Auto`, `Feed`, `Extracted`,
  `Web`; otherwise they are the three concrete views.
- `chosen` is the manual pick, else `auto` when available, else the base view.
  `aria-pressed` follows `chosen`, so the selected control matches the user's
  choice rather than the resolved content mode.
- The view used for rendering stays the manual pick, else the base, else the
  automatic resolution.
- The Auto button shows secondary text `(Feed)` or `(Extracted)` while selected
  and carries a tooltip naming the resolved view. The old separate Auto pill is
  removed.
- `chooseView('auto')` clears the per-article manual pick. Concrete choices set
  the manual pick as before, so Auto can restore automatic mode.

## Acceptance criteria

- [x] The user can tell whether the current view is automatic or a manual override without hovering.
- [x] The user can restore Automatic for the open article.
- [x] The selected control matches the user's choice.
- [x] Desktop and phone layouts both show the state clearly.
- [x] Tests cover the automatic, override, and reset paths.

## Testing

`ReadingPane.test.tsx` covers:

- Automatic selected for a Feed resolution and for an Extracted resolution.
- Manual override selecting Web and Auto restoring the automatic choice.
- Fixed defaults and feed overrides omitting the Auto option.
