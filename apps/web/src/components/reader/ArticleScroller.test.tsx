import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { surfaceStub } from '../../../test/surface-stub';
import { ArticleScroller } from './ArticleScroller';

const article = {
  id: 'a1',
  feedId: 'f1',
  title: 'A title',
  url: null,
  author: null,
  summary: null,
  imageUrl: null,
  publishedAt: null,
  read: false,
  starred: false,
};

test('new articles wait behind a bar, which loads them on a click (#30)', () => {
  const s = surfaceStub({ newCount: 3 });
  const { rerender } = render(<ArticleScroller surface={s}>{null}</ArticleScroller>);

  fireEvent.click(screen.getByRole('button', { name: '3 new articles' }));
  expect(s.showNew).toHaveBeenCalledOnce();

  rerender(<ArticleScroller surface={surfaceStub({ newCount: 1 })}>{null}</ArticleScroller>);
  expect(screen.getByRole('button', { name: '1 new article' })).toBeInTheDocument();
  rerender(<ArticleScroller surface={surfaceStub()}>{null}</ArticleScroller>);
  expect(screen.queryByRole('button', { name: /new article/ })).not.toBeInTheDocument();
});

test('an empty list shows the caller its empty state, only once loaded (#35)', () => {
  const { rerender } = render(
    <ArticleScroller surface={surfaceStub({ isLoading: true })} empty={<p>All caught up</p>}>
      {null}
    </ArticleScroller>,
  );
  expect(screen.queryByText('All caught up')).not.toBeInTheDocument();
  rerender(
    <ArticleScroller surface={surfaceStub()} empty={<p>All caught up</p>}>
      {null}
    </ArticleScroller>,
  );
  expect(screen.getByText('All caught up')).toBeInTheDocument();
});

test('a load error offers Try again, which refetches (#15)', () => {
  const s = surfaceStub({ isError: true, error: new Error('boom') });
  render(<ArticleScroller surface={s}>{null}</ArticleScroller>);

  expect(screen.getByText('Could not load the articles.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(s.retry).toHaveBeenCalledOnce();
});

test('a capped search explains the cap instead of showing End of list', () => {
  render(
    <ArticleScroller surface={surfaceStub({ items: [article], capped: true })}>
      {null}
    </ArticleScroller>,
  );
  expect(
    screen.getByText('Showing the first 500 results. Narrow your search to see more.'),
  ).toBeInTheDocument();
  expect(screen.queryByText('End of list')).not.toBeInTheDocument();
});

test('a normal list still shows End of list', () => {
  render(<ArticleScroller surface={surfaceStub({ items: [article] })}>{null}</ArticleScroller>);
  expect(screen.getByText('End of list')).toBeInTheDocument();
});
