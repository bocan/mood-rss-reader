import { lookup } from 'node:dns';
import type { LookupAddress } from 'node:dns';
import { BlockList, isIP } from 'node:net';
import type { LookupFunction } from 'node:net';

// Server-side fetching of feed, article and hub URLs must never reach internal
// space: loopback, RFC1918, link-local (including cloud metadata), CGNAT, and
// reserved/documentation ranges. The connection guard checks every resolved
// address, including IP literals and every redirect hop. assertPublicUrl is a
// preflight that rejects bad schemes, credentials and private targets before a
// request starts.

const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];

const BLOCKED_V6: Array<[string, number]> = [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['64:ff9b:1::', 48], // local-use IPv4/IPv6 translation
  ['100::', 64], // discard-only
  ['2001::', 32], // Teredo
  ['2001:2::', 48], // benchmarking
  ['2001:10::', 28], // ORCHID
  ['2001:20::', 28], // ORCHIDv2
  ['2001:db8::', 32], // documentation
  ['3fff::', 20], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

const blockList = new BlockList();
for (const [address, prefix] of BLOCKED_V4) blockList.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of BLOCKED_V6) blockList.addSubnet(address, prefix, 'ipv6');

function parseIPv6(input: string): number[] | null {
  let ip = input.toLowerCase();
  const zone = ip.indexOf('%');
  if (zone !== -1) ip = ip.slice(0, zone);

  // Replace an embedded dotted IPv4 tail with its two hex groups.
  const lastColon = ip.lastIndexOf(':');
  const tail = ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!tail || lastColon === -1 || isIP(tail) !== 4) return null;
    const [a, b, c, d] = tail.split('.').map(Number);
    const hi = ((a! << 8) | b!).toString(16);
    const lo = ((c! << 8) | d!).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = ip.split('::');
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill('0'), ...right];
  } else {
    groups = ip.split(':');
    if (groups.length !== 8) return null;
  }
  if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return null;
  return groups.map((group) => parseInt(group, 16));
}

function v4FromGroups(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

function isBlockedV4(address: string): boolean {
  return blockList.check(address, 'ipv4');
}

function stripBrackets(address: string): string {
  return address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
}

export function isPublicAddress(address: string): boolean {
  const clean = stripBrackets(address);
  const zone = clean.indexOf('%');
  const ip = zone === -1 ? clean : clean.slice(0, zone);
  const family = isIP(ip);
  if (family === 4) return !isBlockedV4(ip);
  if (family !== 6) return false;

  const groups = parseIPv6(ip);
  if (!groups) return false;

  const firstFiveZero = groups.slice(0, 5).every((group) => group === 0);
  // ::ffff:0:0/96 IPv4-mapped: check the embedded IPv4 address.
  if (firstFiveZero && groups[5] === 0xffff) {
    return !isBlockedV4(v4FromGroups(groups[6]!, groups[7]!));
  }
  // ::ffff:0:0:0/96 IPv4-translated (deprecated): block.
  if (groups.slice(0, 4).every((group) => group === 0) && groups[4] === 0xffff && groups[5] === 0) {
    return false;
  }
  // 64:ff9b::/96 NAT64: check the embedded IPv4 address.
  if (
    groups[0] === 0x64 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((group) => group === 0)
  ) {
    return !isBlockedV4(v4FromGroups(groups[6]!, groups[7]!));
  }
  // 2002::/16 6to4: check the embedded IPv4 address.
  if (groups[0] === 0x2002) {
    return !isBlockedV4(v4FromGroups(groups[1]!, groups[2]!));
  }

  return !blockList.check(ip, 'ipv6');
}

export class SsrfBlockedError extends Error {
  constructor(target: string) {
    super(`Refusing to fetch "${target}": it resolves to a blocked internal address`);
    this.name = 'SsrfBlockedError';
  }
}

function lookupAll(hostname: string): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    lookup(hostname, { all: true }, (err, addresses) => {
      if (err) reject(err);
      else resolve(addresses);
    });
  });
}

export async function assertPublicUrl(rawUrl: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('Invalid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are allowed');
  }
  if (url.username || url.password) {
    throw new Error('URLs with credentials are not allowed');
  }

  const hostname = stripBrackets(url.hostname);
  if (isIP(hostname) !== 0) {
    if (!isPublicAddress(hostname)) throw new SsrfBlockedError(rawUrl);
    return url;
  }

  let addresses: LookupAddress[];
  try {
    addresses = await lookupAll(hostname);
  } catch {
    // Let the connection produce the normal DNS/network error. The connection
    // guard still validates whatever address is actually used.
    return url;
  }
  if (addresses.length === 0 || addresses.some((entry) => !isPublicAddress(entry.address))) {
    throw new SsrfBlockedError(rawUrl);
  }
  return url;
}

export function createGuardedLookup(
  allows: (address: string) => boolean = isPublicAddress,
): LookupFunction {
  return (hostname, options, callback) => {
    lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) {
        callback(err, '');
        return;
      }
      const list = addresses as LookupAddress[];
      if (list.length === 0 || list.some((entry) => !allows(entry.address))) {
        callback(new SsrfBlockedError(hostname), '');
        return;
      }
      if (options.all) {
        callback(null, list);
      } else {
        const first = list[0]!;
        callback(null, first.address, first.family);
      }
    });
  };
}
