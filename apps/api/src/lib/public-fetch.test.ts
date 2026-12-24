import { beforeEach, describe, expect, test, vi } from 'vitest';

const lookupMock = vi.hoisted(() => vi.fn());
vi.mock('node:dns', () => ({ lookup: lookupMock }));

const { assertPublicUrl, createGuardedLookup, isPublicAddress, SsrfBlockedError } =
  await import('./public-fetch.js');

type Entry = { address: string; family: 4 | 6 };

function mockLookup(addresses: Entry[]) {
  lookupMock.mockImplementation(
    (_hostname: string, _options: unknown, cb: (...args: unknown[]) => void) => {
      cb(null, addresses);
    },
  );
}

beforeEach(() => {
  lookupMock.mockReset();
});

describe('isPublicAddress', () => {
  test.each([
    '8.8.8.8',
    '1.1.1.1',
    '172.32.0.1',
    '100.128.0.1',
    '192.169.0.1',
    '2606:4700:4700::1111',
    '2001:4860:4860::8888',
    '::ffff:8.8.8.8',
    '64:ff9b::808:808',
    '2002:0808:0808::1',
  ])('allows public address %s', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  test.each([
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.1',
    '192.0.2.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '::ffff:0:7f00:1',
    '64:ff9b::a00:1',
    '2002:0a00:0001::',
    '100::1',
    '2001::1',
    '2001:2::1',
    '2001:db8::1',
    '3fff::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fec0::1',
    'ff02::1',
  ])('blocks internal or reserved address %s', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  test('accepts IPv6 in brackets and strips a zone id', () => {
    expect(isPublicAddress('[2606:4700:4700::1111]')).toBe(true);
    expect(isPublicAddress('[::1]')).toBe(false);
    expect(isPublicAddress('fe80::1%eth0')).toBe(false);
  });

  test('rejects values that are not IP addresses', () => {
    expect(isPublicAddress('example.com')).toBe(false);
    expect(isPublicAddress('')).toBe(false);
  });
});

describe('assertPublicUrl', () => {
  test('accepts a public IP literal without DNS', async () => {
    await expect(assertPublicUrl('https://8.8.8.8/feed')).resolves.toBeInstanceOf(URL);
    expect(lookupMock).not.toHaveBeenCalled();
  });

  test.each([
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://10.0.0.1/',
    'http://0x7f000001/',
    'http://2130706433/',
  ])('rejects private literal URL %s', async (url) => {
    await expect(assertPublicUrl(url)).rejects.toThrow(SsrfBlockedError);
  });

  test('rejects non-http schemes, invalid URLs and credentials', async () => {
    await expect(assertPublicUrl('ftp://example.com/file')).rejects.toThrow(
      'Only http:// and https://',
    );
    await expect(assertPublicUrl('not a url')).rejects.toThrow('Invalid URL');
    await expect(assertPublicUrl('https://user:pass@example.com/')).rejects.toThrow(
      'credentials are not allowed',
    );
  });

  test('rejects a hostname that resolves to a private address', async () => {
    mockLookup([{ address: '10.0.0.5', family: 4 }]);
    await expect(assertPublicUrl('https://internal.example/')).rejects.toThrow(SsrfBlockedError);
  });

  test('rejects a hostname with any private result in a mixed answer', async () => {
    mockLookup([
      { address: '93.184.216.34', family: 4 },
      { address: '127.0.0.1', family: 4 },
    ]);
    await expect(assertPublicUrl('https://mixed.example/')).rejects.toThrow(SsrfBlockedError);
  });

  test('accepts a hostname that resolves only to public addresses', async () => {
    mockLookup([{ address: '93.184.216.34', family: 4 }]);
    await expect(assertPublicUrl('https://public.example/')).resolves.toBeInstanceOf(URL);
  });

  test('lets a DNS failure through so the connection reports the network error', async () => {
    lookupMock.mockImplementation(
      (_hostname: string, _options: unknown, cb: (...args: unknown[]) => void) => {
        cb(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }), []);
      },
    );
    await expect(assertPublicUrl('https://missing.example/')).resolves.toBeInstanceOf(URL);
  });
});

describe('createGuardedLookup', () => {
  test('returns all addresses when the caller asks for all', async () => {
    const list: Entry[] = [
      { address: '93.184.216.34', family: 4 },
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    ];
    mockLookup(list);
    const lookup = createGuardedLookup();
    const result = await new Promise((resolve, reject) => {
      lookup('public.example', { all: true }, (err, addresses) => {
        if (err) reject(err);
        else resolve(addresses);
      });
    });
    expect(result).toEqual(list);
  });

  test('returns one address when the caller asks for one', async () => {
    mockLookup([{ address: '93.184.216.34', family: 4 }]);
    const lookup = createGuardedLookup();
    const result = await new Promise((resolve, reject) => {
      lookup('public.example', { all: false }, (err, address, family) => {
        if (err) reject(err);
        else resolve({ address, family });
      });
    });
    expect(result).toEqual({ address: '93.184.216.34', family: 4 });
  });

  test('rejects a private resolved address', async () => {
    mockLookup([{ address: '169.254.169.254', family: 4 }]);
    const lookup = createGuardedLookup();
    const err = await new Promise((resolve) => {
      lookup('metadata.example', { all: true }, (e) => resolve(e));
    });
    expect(err).toBeInstanceOf(SsrfBlockedError);
  });

  test('rejects a mixed public and private answer', async () => {
    mockLookup([
      { address: '93.184.216.34', family: 4 },
      { address: 'fd00::1', family: 6 },
    ]);
    const lookup = createGuardedLookup();
    const err = await new Promise((resolve) => {
      lookup('mixed.example', { all: false }, (e) => resolve(e));
    });
    expect(err).toBeInstanceOf(SsrfBlockedError);
  });

  test('passes a DNS error through', async () => {
    const dnsError = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
    lookupMock.mockImplementation(
      (_hostname: string, _options: unknown, cb: (...args: unknown[]) => void) => {
        cb(dnsError, []);
      },
    );
    const lookup = createGuardedLookup();
    const err = await new Promise((resolve) => {
      lookup('missing.example', { all: true }, (e) => resolve(e));
    });
    expect(err).toBe(dnsError);
  });
});
