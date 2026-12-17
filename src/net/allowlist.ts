import { BlockList, isIP } from 'node:net';

/**
 * Network restrictions (gap batch 4): an allowlist of client addresses, as single IPs or CIDR
 * ranges (IPv4 and IPv6). An empty list allows everyone. IPv4 clients seen as IPv4-mapped IPv6
 * addresses (::ffff:203.0.113.7) are matched against the IPv4 entries.
 */

/** Why an entry is not a valid IP or CIDR range, or null when it is. */
export function cidrProblem(entry: string): string | null {
  const [addr, bits, extra] = entry.split('/');
  if (extra !== undefined) return `"${entry}" has more than one "/"`;
  const family = isIP(addr);
  if (!family) return `"${entry}" is not an IP address or CIDR range`;
  if (bits === undefined) return null;
  const n = Number(bits);
  const max = family === 4 ? 32 : 128;
  if (!/^\d{1,3}$/.test(bits) || n < 0 || n > max) return `"${entry}": the prefix length must be 0 to ${max}`;
  return null;
}

export interface Allowlist {
  readonly empty: boolean;
  allows(ip: string | undefined): boolean;
}

export function allowlist(entries: readonly string[]): Allowlist {
  const list = new BlockList();
  let count = 0;
  for (const e of entries) {
    if (cidrProblem(e)) continue;
    const [addr, bits] = e.split('/');
    const type = isIP(addr) === 4 ? 'ipv4' : 'ipv6';
    if (bits === undefined) list.addAddress(addr, type);
    else list.addSubnet(addr, Number(bits), type);
    count++;
  }
  return {
    empty: count === 0,
    allows(ip) {
      if (count === 0) return true;
      if (!ip) return false;
      const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
      if (v4 && list.check(v4, 'ipv4')) return true;
      const family = isIP(ip);
      if (!family) return false;
      return list.check(ip, family === 4 ? 'ipv4' : 'ipv6');
    },
  };
}
