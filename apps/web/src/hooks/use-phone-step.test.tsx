import { fireEvent, render, screen } from '@testing-library/react';
import { createMemoryRouter, RouterProvider, useLocation, useNavigate } from 'react-router';
import { expect, test } from 'vitest';
import { useArticleHistory } from './use-article-history';
import { usePhoneStep } from './use-phone-step';

const A = '11111111-1111-4111-8111-111111111111';

function Harness({ isPhone = true }: { isPhone?: boolean }) {
  const { step, goToList, backToFeeds } = usePhoneStep(isPhone);
  const { selectedId, selectArticle, clearArticle } = useArticleHistory();
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <p data-testid="where">{location.pathname + location.search}</p>
      <p data-testid="step">{step}</p>
      <p data-testid="selected">{selectedId ?? 'none'}</p>
      <button onClick={goToList}>pick feed</button>
      <button onClick={backToFeeds}>back to feeds</button>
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

test('picking a feed pushes a list step, and browser Back returns to the feed picker', () => {
  renderAt(['/settings', '/']);
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');

  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');

  fireEvent.click(screen.getByRole('button', { name: 'browser forward' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');
});

test('the Back to feeds chevron pops the list step instead of pushing another entry', () => {
  renderAt(['/settings', '/']);
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'back to feeds' }));
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');

  // If the chevron had replaced or pushed, Back would land on the list or the
  // feed picker again. It must land on the entry before the feed picker.
  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/settings');
});

test('picking a feed again while on the list does not push a duplicate entry', () => {
  renderAt(['/']);
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');
});

test('opening and closing an article keeps the list step, then Back returns to feeds', () => {
  renderAt(['/']);
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  fireEvent.click(screen.getByRole('button', { name: 'open article' }));
  expect(screen.getByTestId('where')).toHaveTextContent(`/?article=${A}`);
  expect(screen.getByTestId('selected')).toHaveTextContent(A);
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'close article' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');
  expect(screen.getByTestId('step')).toHaveTextContent('list');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');
});

test('a scope change while an article is open keeps the phone list step', () => {
  renderAt(['/']);
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  fireEvent.click(screen.getByRole('button', { name: 'open article' }));
  fireEvent.click(screen.getByRole('button', { name: 'scope change' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/');
  expect(screen.getByTestId('selected')).toHaveTextContent('none');
  expect(screen.getByTestId('step')).toHaveTextContent('list');
});

test('desktop does not push a phone list entry', () => {
  renderAt(['/settings', '/'], 1, false);
  fireEvent.click(screen.getByRole('button', { name: 'pick feed' }));
  expect(screen.getByTestId('step')).toHaveTextContent('feeds');

  fireEvent.click(screen.getByRole('button', { name: 'browser back' }));
  expect(screen.getByTestId('where')).toHaveTextContent('/settings');
});
