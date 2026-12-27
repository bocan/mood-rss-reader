import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from './App';

vi.mock('@/routes/ReaderPage', () => ({
  ReaderPage: () => {
    throw new Error('boom');
  },
}));
vi.mock('@/routes/LoginPage', () => ({ LoginPage: () => <p>login</p> }));

afterEach(() => vi.restoreAllMocks());

test('a route render error shows the fallback instead of a blank app', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  qc.setQueryData(['auth', 'me'], { id: 'u1', role: 'user' });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong.');
  expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  expect(log).toHaveBeenCalled();
});
