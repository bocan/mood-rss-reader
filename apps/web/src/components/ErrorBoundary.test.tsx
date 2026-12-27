import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { ErrorBoundary } from './ErrorBoundary';

function Boom(): never {
  throw new Error('boom');
}

function Counter({ fail = false }: { fail?: boolean }) {
  const [n, setN] = useState(0);
  if (fail) throw new Error('boom');
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}

afterEach(() => vi.restoreAllMocks());

test('renders its children when nothing throws', () => {
  render(
    <ErrorBoundary>
      <p>content</p>
    </ErrorBoundary>,
  );
  expect(screen.getByText('content')).toBeInTheDocument();
});

test('shows a recoverable fallback instead of a blank app when content throws', () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  render(
    <ErrorBoundary>
      <Boom />
    </ErrorBoundary>,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong.');
  expect(screen.getByRole('button', { name: 'Reload' })).toBeInTheDocument();
  expect(log).toHaveBeenCalled();
});

test('resetKey changes do not remount healthy children and clear a caught error', () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { rerender } = render(
    <ErrorBoundary resetKey="/a">
      <Counter />
    </ErrorBoundary>,
  );
  fireEvent.click(screen.getByRole('button'));
  expect(screen.getByRole('button')).toHaveTextContent('1');

  // A search-param change must keep the route state (the reader's filters).
  rerender(
    <ErrorBoundary resetKey="/b">
      <Counter />
    </ErrorBoundary>,
  );
  expect(screen.getByRole('button')).toHaveTextContent('1');

  rerender(
    <ErrorBoundary resetKey="/b">
      <Counter fail />
    </ErrorBoundary>,
  );
  expect(screen.getByRole('alert')).toBeInTheDocument();

  rerender(
    <ErrorBoundary resetKey="/c">
      <Counter />
    </ErrorBoundary>,
  );
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  expect(screen.getByRole('button')).toHaveTextContent('0');
});
