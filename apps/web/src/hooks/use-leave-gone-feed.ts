import { useEffect, useRef } from 'react';

function useLeaveGone(
  id: string | undefined,
  ids: ReadonlySet<string> | undefined,
  leave: () => void,
): void {
  const gone = id !== undefined && ids !== undefined && !ids.has(id);
  // Latest callback, so the effect runs on the change of `gone` alone.
  const leaveRef = useRef(leave);
  leaveRef.current = leave;
  useEffect(() => {
    if (gone) leaveRef.current();
  }, [gone]);
}

/**
 * When the feed in view is no longer subscribed (unsubscribed here, in another
 * tab, or its URL changed), call `leave` once so the reader goes to All items
 * instead of an empty "Feed" scope (#16). Waits for a loaded feed list
 * (`feedIds` undefined while loading), so a cold start never bounces.
 */
export function useLeaveGoneFeed(
  feedId: string | undefined,
  feedIds: ReadonlySet<string> | undefined,
  leave: () => void,
): void {
  useLeaveGone(feedId, feedIds, leave);
}

/**
 * When the folder in view no longer exists (deleted here or in another tab),
 * call `leave` once so the reader goes to All items instead of an empty
 * "Folder" scope. Waits for a loaded folder list, so a cold start never bounces.
 */
export function useLeaveGoneFolder(
  folderId: string | undefined,
  folderIds: ReadonlySet<string> | undefined,
  leave: () => void,
): void {
  useLeaveGone(folderId, folderIds, leave);
}
