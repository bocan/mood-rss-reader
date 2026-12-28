import type { SavedSearchDto } from '@rss/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { FolderRow, SubscriptionRow } from '@/lib/folders';
import { SavedSearchList } from './saved-searches';

// SPEC-025: saved searches in the sidebar.

const search = (id: string, name: string, q = name.toLowerCase()): SavedSearchDto => ({
  id,
  name,
  q,
  feedId: null,
  folderId: null,
  starred: false,
  unread: null,
  position: 0,
  createdAt: '',
});
const feedRow = {
  feedId: 'f1',
  subscriptionId: 's1',
  title: 'CSS Tricks',
  customTitle: null,
  feedUrl: 'https://x/rss',
} as SubscriptionRow;
const folderRow = {
  id: 'd1',
  userId: 'u1',
  name: 'Tech',
  parentId: null,
  position: 0,
  viewMode: null,
  sortOrder: null,
  createdAt: '',
} as FolderRow;

// A small fake of the API: it keeps the list, so the reload after an edit, a
// move or a delete gets `{ items }` as the real GET /searches does.
let stored: SavedSearchDto[];
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  stored = [];
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const id = String(url).split('/').pop();
    const method = init?.method ?? 'GET';
    if (method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ items: stored }) } as Response;
    }
    if (method === 'PATCH') {
      const patch = JSON.parse(String(init!.body)) as Partial<SavedSearchDto>;
      if (patch.position !== undefined) {
        const index = stored.findIndex((s) => s.id === id);
        if (index >= 0) {
          const moving = { ...stored[index]!, ...patch };
          const rest = stored.filter((s) => s.id !== id);
          rest.splice(Math.min(patch.position, rest.length), 0, moving);
          stored = rest.map((s, i) => ({ ...s, position: i }));
        }
      } else {
        stored = stored.map((s) => (s.id === id ? { ...s, ...patch } : s));
      }
      return {
        ok: true,
        status: 200,
        json: async () => stored.find((s) => s.id === id),
      } as Response;
    }
    if (method === 'DELETE') stored = stored.filter((s) => s.id !== id);
    return { ok: true, status: 204, json: async () => ({}) } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function renderList(items: SavedSearchDto[], activeId: string | null = null) {
  stored = items;
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(['saved-searches'], { items });
  qc.setQueryData(['feeds'], { items: [feedRow] });
  qc.setQueryData(['folders'], { items: [folderRow] });
  const onOpen = vi.fn();
  const view = render(
    <QueryClientProvider client={qc}>
      <SavedSearchList
        activeId={activeId}
        onOpen={onOpen}
        itemClass={(a) => (a ? 'active' : 'idle')}
      />
    </QueryClientProvider>,
  );
  return { onOpen, view };
}
const openMenu = (name: string) => {
  const trigger = screen.getByRole('button', { name: `Saved search actions for ${name}` });
  act(() => trigger.focus());
  fireEvent.keyDown(trigger, { key: 'Enter' });
};
const sent = (method: string) =>
  fetchMock.mock.calls
    .filter(([, init]) => init?.method === method)
    .map(([url, init]) => ({
      url: String(url),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    }));

test('nothing at all when there are no saved searches', () => {
  const { view } = renderList([]);
  expect(view.container).toBeEmptyDOMElement();
});

test('a heading and one row per search; a click opens it', () => {
  const pg = search('s1', 'Postgres');
  const { onOpen } = renderList([pg, search('s2', 'Wasm')]);
  expect(screen.getByRole('heading', { name: 'Saved searches' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Postgres' }));
  expect(onOpen).toHaveBeenCalledWith(pg);
  expect(screen.getByRole('button', { name: 'Postgres' })).toHaveAttribute(
    'title',
    'Search for "postgres"',
  );
});

test('the open search is marked', () => {
  renderList([search('s1', 'Postgres'), search('s2', 'Wasm')], 's2');
  expect(screen.getByRole('button', { name: 'Wasm' })).toHaveAttribute('aria-current', 'true');
  expect(screen.getByRole('button', { name: 'Wasm' })).toHaveClass('active');
  expect(screen.getByRole('button', { name: 'Postgres' })).not.toHaveAttribute('aria-current');
});

test('Rename from the menu saves the new name', async () => {
  renderList([search('s1', 'Postgres')]);
  openMenu('Postgres');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
  const input = await screen.findByDisplayValue('Postgres');
  fireEvent.change(input, { target: { value: 'PG news' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() =>
    expect(sent('PATCH')).toEqual([{ url: '/api/searches/s1', body: { name: 'PG news' } }]),
  );
  expect(screen.getByRole('button', { name: 'PG news' })).toBeInTheDocument();
});

test('Delete asks first', async () => {
  const confirmMock = vi.fn(() => false);
  vi.stubGlobal('confirm', confirmMock);
  renderList([search('s1', 'Postgres')]);
  openMenu('Postgres');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  expect(confirmMock).toHaveBeenCalledWith('Delete the saved search "Postgres"?');
  expect(sent('DELETE')).toEqual([]);

  confirmMock.mockReturnValue(true);
  openMenu('Postgres');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
  await waitFor(() =>
    expect(sent('DELETE')).toEqual([{ url: '/api/searches/s1', body: undefined }]),
  );
  // The reload shows the list without it.
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Postgres' })).not.toBeInTheDocument(),
  );
});

test('Edit changes the name, query, scope, starred and read state', async () => {
  const initial = {
    ...search('s1', 'Postgres'),
    feedId: 'f1',
    q: 'postgres',
  };
  renderList([initial]);
  openMenu('Postgres');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Edit…' }));
  const dialog = await screen.findByRole('dialog', { name: 'Edit saved search' });
  expect(screen.getByRole('textbox', { name: 'Name' })).toHaveValue('Postgres');
  expect(screen.getByRole('textbox', { name: 'Query' })).toHaveValue('postgres');
  expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveValue('feed:f1');
  expect(screen.getByRole('combobox', { name: 'Read state' })).toHaveValue('all');
  expect(screen.getByRole('checkbox', { name: 'Starred only' })).not.toBeChecked();

  fireEvent.change(screen.getByRole('textbox', { name: 'Name' }), {
    target: { value: 'PG news' },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Query' }), {
    target: { value: ' rust ' },
  });
  fireEvent.change(screen.getByRole('combobox', { name: 'Scope' }), {
    target: { value: 'folder:d1' },
  });
  fireEvent.change(screen.getByRole('combobox', { name: 'Read state' }), {
    target: { value: 'unread' },
  });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Starred only' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save search' }));

  await waitFor(() =>
    expect(sent('PATCH')).toEqual([
      {
        url: '/api/searches/s1',
        body: {
          name: 'PG news',
          q: 'rust',
          feedId: null,
          folderId: 'd1',
          unread: true,
          starred: true,
        },
      },
    ]),
  );
  expect(await screen.findByRole('button', { name: 'PG news' })).toBeInTheDocument();
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(dialog).not.toBeInTheDocument();
});

test('a refused saved search edit stays open with the reason', async () => {
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
    if ((init?.method ?? 'GET') === 'GET') {
      return { ok: true, status: 200, json: async () => ({ items: stored }) } as Response;
    }
    return {
      ok: false,
      status: 400,
      json: async () => ({
        error: 'invalid_scope',
        message: 'You do not follow that feed',
        statusCode: 400,
      }),
    } as Response;
  });
  renderList([search('s1', 'Postgres')]);
  openMenu('Postgres');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Edit…' }));
  await screen.findByRole('dialog', { name: 'Edit saved search' });
  fireEvent.change(screen.getByRole('combobox', { name: 'Scope' }), {
    target: { value: 'feed:f1' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Save search' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('You do not follow that feed');
  expect(screen.getByRole('dialog', { name: 'Edit saved search' })).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Scope' })).toHaveValue('feed:f1');
});

test('Move down reorders saved searches through the position API', async () => {
  renderList([search('s1', 'Postgres'), search('s2', 'Wasm'), search('s3', 'Rust')]);
  openMenu('Postgres');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Move down' }));
  await waitFor(() =>
    expect(sent('PATCH')).toEqual([{ url: '/api/searches/s1', body: { position: 1 } }]),
  );
  await waitFor(() => {
    const names = [...document.querySelectorAll('section ul > li > button:first-child')].map((b) =>
      b.textContent?.trim(),
    );
    expect(names).toEqual(['Wasm', 'Postgres', 'Rust']);
  });
});
