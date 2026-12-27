import { describe, expect, test } from 'vitest';
import { createInviteSchema } from './admin.js';

describe('createInviteSchema', () => {
  test('trims and lowercases a pinned invite email', () => {
    expect(createInviteSchema.parse({ email: '  Pinned@Example.COM ' }).email).toBe(
      'pinned@example.com',
    );
  });
});
