import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ImportOpmlDialog } from './OpmlImport';

// #35 and #399: OPML import from the sidebar "+" and the first-run panel.

const DEFAULT_LIMIT = 5 * 1024 * 1024;
const OK_RESULT = { feedsAdded: 2, foldersCreated: 1, skipped: 0, failed: [] };

let fetchMock: ReturnType<typeof vi.fn>;
let configLimit: number;

const ok = (body: unknown) =>
  ({ ok: true, status: 200, json: async () => body }) as unknown as Response;

const importCalls = () =>
  fetchMock.mock.calls.filter(([url]) => String(url).includes('/opml/import'));

beforeEach(() => {
  configLimit = DEFAULT_LIMIT;
  fetchMock = vi.fn(async (url: string) => {
    if (String(url).endsWith('/api/config')) return ok({ opmlMaxBytes: configLimit });
    return ok(OK_RESULT);
  });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

function renderDialog() {
  const qc = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  render(
    <QueryClientProvider client={qc}>
      <ImportOpmlDialog open onOpenChange={vi.fn()} />
    </QueryClientProvider>,
  );
  return { invalidate };
}

const pick = (file: File) =>
  fireEvent.change(screen.getByTestId('opml-file'), { target: { files: [file] } });

test('the dialog imports the picked file and reports the result', async () => {
  const { invalidate } = renderDialog();
  expect(screen.getByRole('dialog', { name: 'Import subscriptions' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Choose OPML file' })).toHaveFocus();

  pick(new File(['<opml/>'], 'feeds.opml', { type: 'text/xml' }));

  await waitFor(() =>
    expect(screen.getByRole('status')).toHaveTextContent('Added 2 feeds in 1 new folder'),
  );
  const [[url, init]] = importCalls() as [[string, RequestInit]];
  expect(String(url)).toContain('/opml/import');
  expect(JSON.parse(String(init.body))).toEqual({ opml: '<opml/>' });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['feeds'] });
});

test('a failed feed shows its name, its address and a plain reason, with the raw error folded away', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/api/config')) return ok({ opmlMaxBytes: configLimit });
    return ok({
      feedsAdded: 0,
      foldersCreated: 0,
      skipped: 0,
      failed: [{ title: 'Big Podcast', xmlUrl: 'https://ex.com/feed.xml', reason: 'HTTP 404' }],
    });
  });
  renderDialog();
  pick(new File(['<opml/>'], 'feeds.opml', { type: 'text/xml' }));
  fireEvent.click(await screen.findByRole('button', { name: '1 failed' }));

  expect(screen.getByText('Big Podcast')).toBeInTheDocument();
  expect(screen.getByText('https://ex.com/feed.xml')).toBeInTheDocument();
  expect(screen.getByText('The feed is not at this address any more.')).toBeInTheDocument();
  const raw = screen.getByText('HTTP 404');
  expect(raw.tagName).toBe('PRE');
  expect(raw.closest('details')).not.toHaveAttribute('open');
});

test('clears the file input after an error so the same file can be picked again', async () => {
  let attempts = 0;
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/api/config')) return ok({ opmlMaxBytes: configLimit });
    attempts += 1;
    if (attempts === 1) {
      return {
        ok: false,
        status: 400,
        json: async () => ({ message: 'Invalid OPML' }),
      } as unknown as Response;
    }
    return ok(OK_RESULT);
  });
  renderDialog();
  const input = screen.getByTestId('opml-file') as HTMLInputElement;
  Object.defineProperty(input, 'value', {
    value: 'feeds.opml',
    writable: true,
    configurable: true,
  });
  const file = new File(['<opml/>'], 'feeds.opml', { type: 'text/xml' });

  pick(file);
  expect(await screen.findByText('Invalid OPML')).toBeInTheDocument();
  expect(input.value).toBe('');

  pick(file);
  await waitFor(() =>
    expect(screen.getByRole('status')).toHaveTextContent('Added 2 feeds in 1 new folder'),
  );
  expect(importCalls()).toHaveLength(2);
});

test('a file read failure shows an inline error and clears the input', async () => {
  renderDialog();
  const input = screen.getByTestId('opml-file') as HTMLInputElement;
  Object.defineProperty(input, 'value', {
    value: 'broken.opml',
    writable: true,
    configurable: true,
  });
  const file = new File(['x'], 'broken.opml');
  Object.defineProperty(file, 'text', { value: () => Promise.reject(new Error('read failed')) });

  pick(file);
  expect(await screen.findByText(/Could not read that file/)).toBeInTheDocument();
  expect(input.value).toBe('');
  expect(importCalls()).toHaveLength(0);
});

test('shows the configured limit once config loads', async () => {
  renderDialog();
  expect(await screen.findByText('Maximum file size: 5 MB.')).toBeInTheDocument();
});

test('a file over 5 MB is refused before upload', async () => {
  renderDialog();
  const big = new File(['x'], 'big.opml');
  Object.defineProperty(big, 'size', { value: 6 * 1024 * 1024 });
  pick(big);
  expect(await screen.findByText(/That file is 6 MB; the limit is 5 MB\./)).toBeInTheDocument();
  expect(importCalls()).toHaveLength(0);
});

test('a lower configured limit refuses a file before upload with the configured MB value', async () => {
  configLimit = 1024 * 1024;
  renderDialog();
  const file = new File(['x'], 'two.opml');
  Object.defineProperty(file, 'size', { value: 2 * 1024 * 1024 });
  pick(file);
  expect(await screen.findByText(/That file is 2 MB; the limit is 1 MB\./)).toBeInTheDocument();
  expect(importCalls()).toHaveLength(0);
});

test('a higher configured limit allows a bigger file to upload', async () => {
  configLimit = 10 * 1024 * 1024;
  renderDialog();
  const file = new File(['<opml/>'], 'six.opml', { type: 'text/xml' });
  Object.defineProperty(file, 'size', { value: 6 * 1024 * 1024 });
  pick(file);
  await waitFor(() => expect(importCalls()).toHaveLength(1));
  expect(screen.getByRole('status')).toHaveTextContent('Added 2 feeds in 1 new folder');
});

test('a 413 shows the server message in MB', async () => {
  fetchMock.mockImplementation(async (url: string) => {
    if (String(url).endsWith('/api/config')) return ok({ opmlMaxBytes: configLimit });
    return {
      ok: false,
      status: 413,
      json: async () => ({ message: 'OPML file is too large. The limit is 5 MB.' }),
    } as unknown as Response;
  });
  renderDialog();
  pick(new File(['x'], 'big.opml', { type: 'text/xml' }));
  expect(
    await screen.findByText('OPML file is too large. The limit is 5 MB.'),
  ).toBeInTheDocument();
});
