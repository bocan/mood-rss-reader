import { fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation, useNavigate } from 'react-router';
import { expect, test } from 'vitest';
import { useArticleHistory } from './use-article-history';
import { usePhoneStep } from './use-phone-step';

const A = '11111111-1111-4111-8111-111111111111';

function Harness({ isPhone = true }: { isPhone?: boolean }) {
  const { step, fromFeeds, goToList, backToFeeds } = usePhoneStep(isPhone);
  const { selectedId, selectArticle, clearArticle } = useArticleHistory();
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <p data-testid="where">{location.pathname + location.search}</p>
      <p data-testid="step">{step}</p>
      <p data-testid="from-feeds">{fromFeeds ? 'yes' : 'no'}</p>
      <p data-testid="selected">{selectedId ?? 'none'}</p>
      <button onClick={goToList}>pick feed</button>
      <button onClick={backToFeeds}>Feeds</button>
      <button onClick={() => selectArticle(A)}>open article</button>
      <button onClick={() => clearArticle()}>close article</button>
      <button onClick={() => clearArticle({ replace: true })}>scope change</button>
      <button onClick={() => navigate(-1)}>browser back</button>
      <button onClick={() => navigate(1)}>browser forward</button>
    </div>
  );
}

function renderAt(entries: string[], index = entries.length - 1, isPhone = true) {
  const router = createMemoryRouter([{ path: '*', element: <Harness isPhone={isPhone} /> }], {
    initialEntries: entries,
    initialIndex: index,
  });
  render(<RouterProvider router={router} />);
  return router;
}

test('phones open on the list, and the Feeds control opens the picker', () => {
  renderAt(['/settings', '/']);
  expect(screen.getByTestId('step')).toHaveTextContent('list');
  expect(screen.getByTestId('from-feeds')).toHaveTextContent('no');

  fireEvent.click(screen.getByRole('button', { name: 'Feeds' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'browser forward' }));
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');
});

test('selecting a feed from the picker shows its list with a Back to feeds state', () => {
  renderAt(['/settings', '/']);
  fireEvent.click(screen.getByRole('button', { name: 'Feeds' }));
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('step')).toHaveTextContent('list');
  expect(screen.getByTestId('from-feeds')).toHaveTextContent('yes');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');

  fireEvent.click(screen.getByRole('button', { name: 'browser forward' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');
  expect(screen.getByTestId('from-feeds')).toHaveTextContent('yes');
});

test('the Back to feeds control pops a picked list to the picker without a new entry', () => {
  renderAt(['/settings', '/']);
  fireEvent.click(screen.getByRole('button', { name: 'Feeds' }));
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'Feeds' }));
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');

  // It popped the list entry, so Back lands on the default list and then settings.
  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');
  expect(screen.getByTestId('where')).toHaveTextContent('/');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/settings');
});

test('picking a feed while already on the default list does not push an entry', () => {
  renderAt(['/settings', '/']);
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/settings');
});

test('opening and closing an article keeps the list and its picker return state', () => {
  renderAt(['/']);
  fireEvent.click(screen.getByRole('button', { name: 'Feeds' }));
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  fireEvent.click(screen.getByRole('button', { name: 'open article' }));
  expect(screen.getByTestId('where')).toHaveTextContent(`/?article=${A}`);
  expect(screen.getByTestId('selected')).toHaveTextContent(A);
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'close article' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');
  expect(screen.getByTestId('step')).toHaveTextContent('list');
  expect(screen.getByTestId('from-feeds')).toHaveTextContent('yes');
});

test('a scope change while an article is open keeps the phone list step', () => {
  renderAt(['/']);
  fireEvent.click(screen.getByRole('button', { name: 'open article' }));
  fireEvent.click(screen.getByRole('button', { name: 'scope change' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');
  expect(screen.getByTestId('step')).toHaveTextContent('list');
});

test('desktop does not push a phone list entry', () => {
  renderAt(['/settings', '/'], 1, false);
  fireEvent.click(screen.getByRole('button', { name: 'Feeds' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');
  expect(screen.getByTestId('from-feeds')).toHaveTextContent('no');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/settings');
});
