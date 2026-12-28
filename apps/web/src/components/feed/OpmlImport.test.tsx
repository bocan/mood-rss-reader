import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ImportOpmlDialog } from './OpmlImport';

// #35: OPML import from the sidebar "+" and the first-run panel.

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ feedsAdded: 2, foldersCreated: 1, skipped: 0, failed: [] }),
  }));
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
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toContain('/opml/import');
  expect(JSON.parse(init.body)).toEqual({ opml: '<opml/>' });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: ['feeds'] });
});

test('a failed feed shows its name, its address and a plain reason, with the raw error folded away', async () => {
  fetchMock.mockImplementation(async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      feedsAdded: 0,
      foldersCreated: 0,
      skipped: 0,
      failed: [{ title: 'Big Podcast', xmlUrl: 'https://ex.com/feed.xml', reason: 'HTTP 404' }],
    }),
  }));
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
  fetchMock
    .mockImplementationOnce(async () => ({
      ok: false,
      status: 400,
      json: async () => ({ message: 'Invalid OPML' }),
    }))
    .mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ feedsAdded: 2, foldersCreated: 1, skipped: 0, failed: [] }),
    }));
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
  expect(fetchMock).toHaveBeenCalledTimes(2);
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
  expect(fetchMock).not.toHaveBeenCalled();
});

test('a file over 5 MB is refused before upload', async () => {
  renderDialog();
  const big = new File(['x'], 'big.opml');
  Object.defineProperty(big, 'size', { value: 6 * 1024 * 1024 });
  pick(big);
  expect(await screen.findByText(/the limit is 5 MB/)).toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
});
