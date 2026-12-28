import {
  IsRestoringProvider,
  onlineManager,
  QueryClient,
  QueryClientProvider,
} from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { App } from './App';
import { rememberUser } from './lib/offline-session';

// A deep link must survive a cold start: while the persisted cache restores,
// the session is unknown, not "signed out".

const reader = vi.hoisted(() => ({ mounts: 0, unmounts: 0 }));
vi.mock('@/routes/ReaderPage', async () => {
  const { useEffect } = await import('react');
  return {
    ReaderPage: () => {
      useEffect(() => {
        reader.mounts++;
        return () => {
          reader.unmounts++;
        };
      }, []);
      return <p>reader</p>;
    },
  };
});
vi.mock('@/routes/LoginPage', () => ({ LoginPage: () => <p>login</p> }));

function Where() {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search}</p>;
}

function Go() {
  const navigate = useNavigate();
  return <button onClick={() => navigate('/?article=b')}>go</button>;
}

const USER = {
  id: 'u1',
  email: 'user@example.com',
  username: 'user',
  displayName: 'User',
  role: 'user',
  createdAt: '2026-01-01T00:00:00.000Z',
} as const;

beforeEach(() => {
  window.localStorage.clear();
  reader.mounts = 0;
  reader.unmounts = 0;
});

afterEach(() => {
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

test('no redirect to /login while the cache is still restoring', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <IsRestoringProvider value={true}>
        <MemoryRouter initialEntries={['/?article=a1']}>
          <App />
          <Where />
        </MemoryRouter>
      </IsRestoringProvider>
    </QueryClientProvider>,
  );
  expect(screen.getByText('Loading…')).toBeInTheDocument();
  expect(screen.getByTestId('where')).toHaveTextContent('/?article=a1');
});

test('a signed-out share target goes to login and keeps the subscribe URL', () => {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(['auth', 'me'], null);
  const target = '/subscribe?url=https%3A%2F%2Fexample.com%2Fpost&title=Post';
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[target]}>
        <App />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByText('login')).toBeInTheDocument();
  expect(screen.getByTestId('where').textContent).toBe(`/login?next=${encodeURIComponent(target)}`);
});

test('a signed-in login redirect returns to the preserved subscribe target', () => {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(['auth', 'me'], { id: 'u1', role: 'user' });
  const target = '/subscribe?url=https%3A%2F%2Fexample.com%2Fpost&title=Post';
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/login?next=${encodeURIComponent(target)}`]}>
        <App />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByText('reader')).toBeInTheDocument();
  expect(screen.getByTestId('where').textContent).toBe(target);
});

test('a known user on a deep link stays on it', () => {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(['auth', 'me'], { id: 'u1', role: 'user' });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/?article=a1']}>
        <App />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByText('reader')).toBeInTheDocument();
  expect(screen.getByTestId('where')).toHaveTextContent('/?article=a1');
});

test('a query-param change keeps the reader mounted', () => {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(['auth', 'me'], { id: 'u1', role: 'user' });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/?article=a']}>
        <App />
        <Go />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(reader.mounts).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'go' }));
  expect(reader.mounts).toBe(1);
  expect(reader.unmounts).toBe(0);
});

test('a cold offline launch with a remembered identity opens the reader', () => {
  rememberUser(USER);
  onlineManager.setOnline(false);
  const fetchMock = vi.fn(() => new Promise(() => {}));
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/?article=a1']}>
        <App />
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByText('reader')).toBeInTheDocument();
  expect(screen.getByTestId('where')).toHaveTextContent('/?article=a1');
  expect(fetchMock).not.toHaveBeenCalled();
});

test('a cold offline launch without a remembered identity shows the offline state', async () => {
  onlineManager.setOnline(false);
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText('Offline. Connect to the internet to sign in.'),
  ).toBeInTheDocument();
  expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
});

test('a failed session check shows an error state instead of loading', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ error: 'InternalServerError', message: 'boom', statusCode: 500 }),
    } as Response),
  );
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText('Could not check your session. Reload the page to try again.'),
  ).toBeInTheDocument();
});
