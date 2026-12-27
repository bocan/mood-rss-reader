import { expect, test, vi } from 'vitest';

const publicFetchHeaders = vi.hoisted(() => vi.fn());
vi.mock('./http-dispatcher.js', () => ({ publicFetchHeaders }));

const { checkEmbeddable } = await import('./embeddable.js');

test('concurrent embeddable checks of one URL share one request', async () => {
  let release: () => void = () => {};
  publicFetchHeaders.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = () => resolve({ statusCode: 200, headers: {} });
      }),
  );
  const url = 'https://embed.example/page';
  const appOrigin = 'https://reader.example';

  const first = checkEmbeddable(url, appOrigin);
  const second = checkEmbeddable(url, appOrigin);
  await vi.waitFor(() => expect(publicFetchHeaders).toHaveBeenCalledTimes(1));

  release();
  await expect(Promise.all([first, second])).resolves.toEqual([
    { embeddable: true, reason: null },
    { embeddable: true, reason: null },
  ]);
  expect(publicFetchHeaders).toHaveBeenCalledTimes(1);
});
