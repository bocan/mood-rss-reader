import { describe, expect, test } from 'vitest';
import { changePasswordSchema, loginSchema, registerSchema, updateAccountSchema } from './auth.js';

describe('registerSchema', () => {
  test('trims and lowercases the email and username', () => {
    const parsed = registerSchema.parse({
      email: '  A@Example.COM ',
      username: '  Alice ',
      displayName: 'Alice',
      password: 'supersecret1',
    });
    expect(parsed.email).toBe('a@example.com');
    expect(parsed.username).toBe('alice');
  });
});

describe('loginSchema', () => {
  test('trims and lowercases the identifier', () => {
    expect(
      loginSchema.parse({ identifier: '  Alice@Example.COM ', password: 'secret' }).identifier,
    ).toBe('alice@example.com');
  });

  test('accepts an identifier up to 320 characters and a password up to 256 characters', () => {
    expect(
      loginSchema.safeParse({ identifier: 'a'.repeat(320), password: 'p'.repeat(256) }).success,
    ).toBe(true);
  });

  test('rejects an identifier longer than 320 characters', () => {
    expect(loginSchema.safeParse({ identifier: 'a'.repeat(321), password: 'secret' }).success).toBe(
      false,
    );
  });

  test('rejects a password longer than 256 characters', () => {
    expect(loginSchema.safeParse({ identifier: 'alice', password: 'p'.repeat(257) }).success).toBe(
      false,
    );
  });
});

describe('updateAccountSchema', () => {
  test('accepts a display-name-only update', () => {
    expect(updateAccountSchema.safeParse({ displayName: 'New Name' }).success).toBe(true);
  });

  test('accepts an email-only update', () => {
    expect(updateAccountSchema.safeParse({ email: 'new@example.com' }).success).toBe(true);
  });

  test('trims and lowercases the updated email', () => {
    expect(updateAccountSchema.parse({ email: '  New@Example.COM ' }).email).toBe(
      'new@example.com',
    );
  });

  test('rejects an empty object (nothing to change)', () => {
    expect(updateAccountSchema.safeParse({}).success).toBe(false);
  });

  test('rejects a malformed email', () => {
    expect(updateAccountSchema.safeParse({ email: 'not-an-email' }).success).toBe(false);
  });

  test('rejects an email longer than 254 characters', () => {
    const long = `${'a'.repeat(250)}@example.com`;
    expect(updateAccountSchema.safeParse({ email: long }).success).toBe(false);
  });
});

describe('changePasswordSchema', () => {
  test('accepts a valid pair', () => {
    expect(
      changePasswordSchema.safeParse({ currentPassword: 'x', newPassword: 'longenough1' }).success,
    ).toBe(true);
  });

  test('rejects a too-short new password', () => {
    expect(
      changePasswordSchema.safeParse({ currentPassword: 'x', newPassword: 'short' }).success,
    ).toBe(false);
  });

  test('requires the current password', () => {
    expect(
      changePasswordSchema.safeParse({ currentPassword: '', newPassword: 'longenough1' }).success,
    ).toBe(false);
  });
});
