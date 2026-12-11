import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class SsrfError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SsrfError';
  }
}

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,24}|xn--[a-z0-9-]{2,59})$/;
const DEFAULT_PORTS = new Set(['', '80', '443']);
const RESERVED_TLDS = new Set([
  'local',
  'internal',
  'localhost',
  'invalid',
  'test',
  'example',
  'arpa',
  'lan',
  'home',
  'corp',
  'intranet',
]);
const RESERVED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'ip6-localhost',
  'ip6-loopback',
  'metadata',
  'metadata.google.internal',
  'instance-data',
]);

export function isPrivateIpv4(address) {
  if (typeof address !== 'string') return true;
  const parts = address.trim().split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8 current network
  if (a === 10) return true; // 10.0.0.0/8 RFC1918
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC1918
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // 224.0.0.0/4 multicast + 240.0.0.0/4 reserved/broadcast
  return false;
}

function expandIpv6ToGroups(rawAddress) {
  let addr = String(rawAddress || '').trim().toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) addr = addr.slice(1, -1);
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx !== -1) addr = addr.slice(0, zoneIdx);

  if (isIP(addr) !== 6) return null;

  // Handle embedded IPv4 tail (e.g. ::ffff:127.0.0.1)
  if (addr.includes('.')) {
    const lastColon = addr.lastIndexOf(':');
    const v4Part = addr.slice(lastColon + 1);
    if (isIP(v4Part) !== 4) return null;
    const octets = v4Part.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const sides = addr.split('::');
  if (sides.length > 2) return null;

  const left = sides[0] ? sides[0].split(':').filter(Boolean) : [];
  const right = sides.length === 2 && sides[1] ? sides[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (sides.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;

  const full = [...left, ...Array(missing).fill('0'), ...right];
  if (full.length !== 8) return null;
  const groups = full.map((g) => Number.parseInt(g, 16));
  if (groups.some((n) => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

export function isPrivateIpv6(address) {
  const g = expandIpv6ToGroups(address);
  if (!g) return true; // fail closed

  const allZeroPrefix6 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  // :: (unspecified) and ::1 (loopback)
  if (allZeroPrefix6 && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;

  // ::ffff:0:0/96 IPv4-mapped IPv6
  if (allZeroPrefix6 && g[5] === 0xffff) {
    const v4 = `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
    return isPrivateIpv4(v4);
  }

  // ::/96 deprecated IPv4-compatible IPv6
  if (allZeroPrefix6 && g[5] === 0) return true;

  // 100::/64 discard-only
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // 64:ff9b::/96 NAT64
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true;

  // 2001:db8::/32 documentation
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  // fc00::/7 unique local addresses (ULA)
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 link-local and fec0::/10 deprecated site-local
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;

  // ff00::/8 multicast
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isPrivateIp(address) {
  if (typeof address !== 'string') return true;
  let clean = address.trim();
  if (clean.startsWith('[') && clean.endsWith(']')) clean = clean.slice(1, -1);
  const zoneIdx = clean.indexOf('%');
  if (zoneIdx !== -1) clean = clean.slice(0, zoneIdx);

  const version = isIP(clean);
  if (version === 4) return isPrivateIpv4(clean);
  if (version === 6) return isPrivateIpv6(clean);
  return true;
}

export function validatePublicHostname(rawHost) {
  if (typeof rawHost !== 'string' || !rawHost.trim()) {
    throw new SsrfError('Hostname is empty.');
  }
  const host = rawHost.trim().toLowerCase().replace(/\.$/, '');
  if (host.length > 253) {
    throw new SsrfError('Hostname exceeds maximum length of 253 characters.');
  }
  if (host.startsWith('[') || host.endsWith(']') || isIP(host) !== 0) {
    throw new SsrfError(`Bare IP address literals are rejected: ${rawHost}`);
  }
  if (RESERVED_HOSTS.has(host)) {
    throw new SsrfError(`Reserved host is rejected: ${host}`);
  }
  const labels = host.split('.');
  if (labels.length < 2) {
    throw new SsrfError(`Single-label hostname is rejected: ${host}`);
  }
  for (const label of labels) {
    if (!HOST_LABEL_RE.test(label)) {
      throw new SsrfError(`Invalid hostname label: ${label}`);
    }
  }
  const tld = labels[labels.length - 1];
  if (!TLD_RE.test(tld)) {
    throw new SsrfError(`Invalid top-level domain: ${tld}`);
  }
  if (RESERVED_TLDS.has(tld)) {
    throw new SsrfError(`Reserved top-level domain is rejected: .${tld}`);
  }
  return host;
}

export function validateUrl(input, { allowNonStandardPorts = false } = {}) {
  if (typeof input !== 'string') {
    throw new SsrfError('URL must be a string.');
  }
  const trimmed = input.trim();
  if (!trimmed) {
    throw new SsrfError('URL cannot be empty.');
  }
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) {
    throw new SsrfError('URL contains disallowed whitespace or control characters.');
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new SsrfError(`Malformed URL: ${trimmed.slice(0, 120)}`);
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new SsrfError(`Disallowed URL protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new SsrfError('Credentials embedded in URL are rejected.');
  }
  if (!allowNonStandardPorts && !DEFAULT_PORTS.has(parsed.port)) {
    throw new SsrfError(`Disallowed non-standard port: ${parsed.port}`);
  }

  const hostname = validatePublicHostname(parsed.hostname);
  return {
    url: parsed.toString(),
    parsed,
    hostname,
  };
}

const defaultLookup = (host) => lookup(host, { all: true, verbatim: true });

export async function resolveAndValidateUrl(
  input,
  { lookupFn = defaultLookup, allowNonStandardPorts = false } = {}
) {
  const validated = validateUrl(input, { allowNonStandardPorts });
  let records;
  try {
    records = await lookupFn(validated.hostname);
  } catch {
    throw new SsrfError(`DNS resolution failed for ${validated.hostname}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new SsrfError(`DNS returned no records for ${validated.hostname}`);
  }

  const addresses = records
    .map((r) => (typeof r === 'string' ? r : r?.address))
    .filter((addr) => typeof addr === 'string' && addr.length > 0);

  if (addresses.length === 0) {
    throw new SsrfError(`DNS returned no valid IP addresses for ${validated.hostname}`);
  }

  for (const addr of addresses) {
    if (isPrivateIp(addr)) {
      throw new SsrfError(`${validated.hostname} resolved to private or reserved IP ${addr}`);
    }
  }

  const primaryAddress = addresses[0];
  return {
    ...validated,
    addresses,
    primaryAddress,
    family: isIP(primaryAddress) === 6 ? 6 : 4,
  };
}
