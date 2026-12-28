import type { SavedSearchDto, UpdateSavedSearchInput } from '@rss/shared';
import { Search } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { InlineInput, RowMenu } from '@/components/sidebar/row-controls';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenuItem, DropdownMenuSeparator } from '@/components/ui/dropdown-menu';
import { ApiRequestError } from '@/lib/api';
import { folderChoices } from '@/lib/feed-order';
import { useFolders, useSubscriptions, type SubscriptionRow } from '@/lib/folders';
import { notify } from '@/lib/notify';
import { useDeleteSavedSearch, useSavedSearches, useUpdateSavedSearch } from '@/lib/searches';
import { cn } from '@/lib/utils';

const INDENT = String.fromCharCode(0xa0).repeat(4);
const inputClass =
  'h-9 w-full rounded-md border border-input bg-background px-3 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
const feedName = (s: SubscriptionRow) => s.customTitle ?? s.title ?? s.feedUrl;

type UnreadMode = 'all' | 'unread' | 'read';

/**
 * Saved searches in the sidebar (SPEC-025), between the fixed lists and
 * Feeds. Shown only when there is at least one. A click runs the search in
 * its scope; the row menu edits, reorders, renames or deletes it.
 */
export function SavedSearchList({
  activeId,
  onOpen,
  itemClass,
}: {
  /** The saved search the list shows now, if any. */
  activeId: string | null;
  onOpen: (search: SavedSearchDto) => void;
  /** The sidebar's own row style, so these rows match the others. */
  itemClass: (active: boolean) => string;
}) {
  const { data } = useSavedSearches();
  const update = useUpdateSavedSearch();
  const remove = useDeleteSavedSearch();
  const [editing, setEditing] = useState<string | null>(null);
  const [dialogFor, setDialogFor] = useState<SavedSearchDto | null>(null);
  const searches = data?.items ?? [];
  if (searches.length === 0) return null;

  return (
    <section aria-labelledby="saved-searches-heading" className="mt-4">
      <h2
        id="saved-searches-heading"
        className="px-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground"
      >
        Saved searches
      </h2>
      <ul className="mt-1 space-y-1 text-sm">
        {searches.map((s, index) => (
          <li key={s.id} className="group flex items-center gap-1">
            {editing === s.id ? (
              <div className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5">
                <Search className="size-4 shrink-0 text-muted-foreground" />
                <InlineInput
                  defaultValue={s.name}
                  onSubmit={(value) => {
                    const name = value.trim().slice(0, 60);
                    if (name && name !== s.name) update.mutate({ id: s.id, name });
                    setEditing(null);
                  }}
                  onCancel={() => setEditing(null)}
                />
              </div>
            ) : (
              <button
                className={cn(itemClass(s.id === activeId), 'min-w-0 flex-1')}
                aria-current={s.id === activeId ? 'true' : undefined}
                title={`Search for "${s.q}"`}
                onClick={() => onOpen(s)}
              >
                <Search className="size-4 shrink-0" />
                <span className="truncate">{s.name}</span>
              </button>
            )}
            <RowMenu label={`Saved search actions for ${s.name}`}>
              {(afterClose) => (
                <>
                  <DropdownMenuItem onSelect={() => afterClose(() => setDialogFor(s))}>
                    Edit…
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => afterClose(() => setEditing(s.id))}>
                    Rename
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    disabled={index === 0}
                    onSelect={() => update.mutate({ id: s.id, position: index - 1 })}
                  >
                    Move up
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={index === searches.length - 1}
                    onSelect={() => update.mutate({ id: s.id, position: index + 1 })}
                  >
                    Move down
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    className="text-destructive"
                    onSelect={() => {
                      if (confirm(`Delete the saved search "${s.name}"?`)) remove.mutate(s.id);
                    }}
                  >
                    Delete
                  </DropdownMenuItem>
                </>
              )}
            </RowMenu>
          </li>
        ))}
      </ul>
      {dialogFor && <EditSavedSearchDialog search={dialogFor} onClose={() => setDialogFor(null)} />}
    </section>
  );
}

function EditSavedSearchDialog({
  search,
  onClose,
}: {
  search: SavedSearchDto;
  onClose: () => void;
}) {
  const { data: feedsData } = useSubscriptions();
  const { data: foldersData } = useFolders();
  const update = useUpdateSavedSearch({ inlineError: true });
  const feeds = [...(feedsData?.items ?? [])].sort((a, b) =>
    feedName(a).localeCompare(feedName(b)),
  );
  const folders = foldersData?.items ?? [];
  const folderOpts = folderChoices(folders);
  const feedGone = Boolean(search.feedId && !feeds.some((s) => s.feedId === search.feedId));
  const folderGone = Boolean(search.folderId && !folders.some((f) => f.id === search.folderId));

  const [name, setName] = useState(search.name);
  const [query, setQuery] = useState(search.q);
  const [scope, setScope] = useState(
    search.feedId ? `feed:${search.feedId}` : search.folderId ? `folder:${search.folderId}` : 'all',
  );
  const [starred, setStarred] = useState(search.starred);
  const [unread, setUnread] = useState<UnreadMode>(
    search.unread === true ? 'unread' : search.unread === false ? 'read' : 'all',
  );
  const [error, setError] = useState<string | null>(null);

  function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedName = name.trim();
    const trimmedQuery = query.trim();
    if (!trimmedName || !trimmedQuery) return;

    const targetFeedId = scope.startsWith('feed:') ? scope.slice('feed:'.length) : null;
    const targetFolderId = scope.startsWith('folder:') ? scope.slice('folder:'.length) : null;
    const targetUnread: boolean | null =
      unread === 'unread' ? true : unread === 'read' ? false : null;

    const patch: UpdateSavedSearchInput = {};
    if (trimmedName !== search.name) patch.name = trimmedName;
    if (trimmedQuery !== search.q) patch.q = trimmedQuery;
    if (targetFeedId !== search.feedId || targetFolderId !== search.folderId) {
      patch.feedId = targetFeedId;
      patch.folderId = targetFolderId;
    }
    if (starred !== search.starred) patch.starred = starred;
    if (targetUnread !== search.unread) patch.unread = targetUnread;
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }

    update.mutate(
      { id: search.id, ...patch },
      {
        onSuccess: () => {
          notify.success('Saved search updated.');
          onClose();
        },
        onError: (err) =>
          setError(
            err instanceof ApiRequestError
              ? (err.body?.message ?? err.message)
              : 'Could not update the search.',
          ),
      },
    );
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Edit saved search</DialogTitle>
        </DialogHeader>
        <form onSubmit={submit} className="space-y-3">
          <label className="block space-y-1">
            <span className="text-sm">Name</span>
            <input
              className={inputClass}
              value={name}
              maxLength={60}
              required
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-sm">Query</span>
            <input
              className={inputClass}
              value={query}
              maxLength={200}
              required
              onChange={(e) => setQuery(e.target.value)}
            />
          </label>
          <label className="block space-y-1">
            <span className="text-sm">Scope</span>
            <select className={inputClass} value={scope} onChange={(e) => setScope(e.target.value)}>
              <option value="all">All feeds</option>
              {feedGone && search.feedId && (
                <option value={`feed:${search.feedId}`}>Feed you no longer follow</option>
              )}
              {feeds.length > 0 && (
                <optgroup label="Feeds">
                  {feeds.map((s) => (
                    <option key={s.feedId} value={`feed:${s.feedId}`}>
                      {feedName(s)}
                    </option>
                  ))}
                </optgroup>
              )}
              {(folderGone || folderOpts.length > 0) && (
                <optgroup label="Folders">
                  {folderGone && search.folderId && (
                    <option value={`folder:${search.folderId}`}>Folder you no longer follow</option>
                  )}
                  {folderOpts.map(({ folder, depth }) => (
                    <option key={folder.id} value={`folder:${folder.id}`}>
                      {depth ? INDENT + folder.name : folder.name}
                    </option>
                  ))}
                </optgroup>
              )}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-sm">Read state</span>
            <select
              className={inputClass}
              value={unread}
              onChange={(e) => setUnread(e.target.value as UnreadMode)}
            >
              <option value="all">Read and unread</option>
              <option value="unread">Unread only</option>
              <option value="read">Read only</option>
            </select>
          </label>
          <label className="flex items-center justify-between gap-4">
            <span className="text-sm">Starred only</span>
            <input
              type="checkbox"
              checked={starred}
              onChange={(e) => setStarred(e.target.checked)}
              className="size-4 shrink-0 accent-primary"
            />
          </label>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" disabled={update.isPending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={update.isPending}>
              {update.isPending ? 'Saving…' : 'Save search'}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
