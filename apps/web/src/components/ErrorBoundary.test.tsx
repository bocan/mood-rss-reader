import { render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ErrorBoundary } from './ErrorBoundary';

function Boom(): never {
  throw new Error('boom');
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
