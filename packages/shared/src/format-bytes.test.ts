import { expect, test } from 'vitest';
import { formatMegabytes } from './format-bytes';

test('formats whole and fractional binary megabytes', () => {
  expect(formatMegabytes(5 * 1024 * 1024)).toBe('5 MB');
  expect(formatMegabytes(1024 * 1024)).toBe('1 MB');
  expect(formatMegabytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
});
