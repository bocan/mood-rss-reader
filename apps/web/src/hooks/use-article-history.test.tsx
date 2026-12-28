import { fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation, useNavigate } from 'react-router';
import { expect, test } from 'vitest';
import { useArticleHistory } from './use-article-history';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

function Harness() {
  const { selectedId, selectArticle, clearArticle } = useArticleHistory();
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <p data-testid="where">{location.pathname + location.search}</p>
      <p data-testid="selected">{selectedId ?? 'none'}</p>
      <button onClick={() => selectArticle(A)}>open a</button>
      <button onClick={() => selectArticle(B)}>open b</button>
      <button onClick={() => clearArticle()}>close</button>
      <button onClick={() => clearArticle({ replace: true })}>scope change</button>
      <button onClick={() => navigate(-1)}>back</button>
      <button onClick={() => navigate(1)}>forward</button>
    </div>
  );
}

function renderAt(entries: string[], index = entries.length - 1) {
  const router = createMemoryRouter([{ path: '*', element: <Harness /> }], {
    initialEntries: entries,
    initialIndex: index,
  });
  render(<RouterProvider router={router} />);
  return router;
}

test('opening from the list pushes one entry, and Close pops back to the list', () => {
  renderAt(['/']);
  fireEvent.click(screen.getByRole('button', { name: 'open a' }));
  expect(screen.getByTestId('where')).toHaveTextContent(`/?article=${A}`);
  expect(screen.getByTestId('selected')).toHaveTextContent(A);

  fireEvent.click(screen.getByRole('button', { name: 'close' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');

  // Browser Back stays on the list and never reopens the closed article.
  fireEvent.click(screen.getByRole('button', { name: 'back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');
});

test('browser Back from an article opened from the list returns to the list', () => {
  renderAt(['/']);
  fireEvent.click(screen.getByRole('button', { name: 'open a' }));
  expect(screen.getByTestId('where')).toHaveTextContent(`/?article=${A}`);

  fireEvent.click(screen.getByRole('button', { name: 'back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');
});

test('opening another article replaces the current entry instead of walking history', () => {
  renderAt(['/settings', `/?article=${A}`]);
  fireEvent.click(screen.getByRole('button', { name: 'open b' }));
  expect(screen.getByTestId('where')).toHaveTextContent(`/?article=${B}`);

  fireEvent.click(screen.getByRole('button', { name: 'back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/settings');
});

test('closing a direct link replaces the entry, and Back does not reopen it', () => {
  renderAt(['/settings', `/?article=${A}`]);
  fireEvent.click(screen.getByRole('button', { name: 'close' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');

  fireEvent.click(screen.getByRole('button', { name: 'back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/settings');
});

test('a scope change clears the article in place, so Back cannot restore it', () => {
  renderAt(['/']);
  fireEvent.click(screen.getByRole('button', { name: 'open a' }));
  expect(screen.getByTestId('where')).toHaveTextContent(`/?article=${A}`);

  fireEvent.click(screen.getByRole('button', { name: 'scope change' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');

  fireEvent.click(screen.getByRole('button', { name: 'back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');
});

test('an invalid article id is ignored', () => {
  const Bad = () => {
    const { selectArticle } = useArticleHistory();
    return <button onClick={() => selectArticle('not-a-uuid')}>open bad</button>;
  };
  const router = createMemoryRouter([{ path: '*', element: <Bad /> }], {
    initialEntries: ['/'],
  });
  render(<RouterProvider router={router} />);
  fireEvent.click(screen.getByRole('button', { name: 'open bad' }));
  expect(router.state.location.search).toBe('');
});
