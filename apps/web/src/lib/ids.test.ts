import { describe, expect, test } from 'vitest';
import { isUuid } from './ids';

describe('isUuid', () => {
  test('accepts a canonical UUID', () => {
    expect(isUuid('7f5df44c-808f-406b-b57f-0e58766e2ade')).toBe(true);
    expect(isUuid('7F5DF44C-808F-406B-B57F-0E58766E2ADE')).toBe(true);
  });

  test('rejects path traversal, query tricks and short ids', () => {
    expect(isUuid('..%2Fsettings')).toBe(false);
    expect(isUuid('../settings')).toBe(false);
    expect(isUuid('7f5df44c-808f-406b-b57f-0e58766e2ade?x=1')).toBe(false);
    expect(isUuid('7f5df44c-808f-406b-b57f-0e58766e2ade#top')).toBe(false);
    expect(isUuid('a1')).toBe(false);
    expect(isUuid(null)).toBe(false);
    expect(isUuid(undefined)).toBe(false);
  });
});
