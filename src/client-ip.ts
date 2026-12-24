import { isIP } from "node:net";
import type { ClientIpResolver } from "./contracts.ts";

/**
 * On Vercel the platform overwrites x-vercel-forwarded-for, so it is the only
 * header trusted there. Everywhere else forwarded headers are client-controlled
 * and the socket address is used instead.
 */
export function createClientIpResolver(options: { isVercel: boolean }): ClientIpResolver {
  return (req) => {
    if (options.isVercel) {
      const header = req.headers["x-vercel-forwarded-for"];
      return typeof header === "string" ? canonicalizeIp(header.trim()) : null;
    }

    // Link-local socket addresses can carry a zone id such as fe80::1%eth0.
    const address = req.socket.remoteAddress?.split("%")[0];
    return address ? canonicalizeIp(address) : null;
  };
}

/** IPv4 stays as is, IPv4-mapped IPv6 becomes IPv4, other IPv6 becomes its /64. */
export function canonicalizeIp(value: string): string | null {
  const version = isIP(value);
  if (version === 4) return value;
  if (version !== 6 || value.includes("%")) return null;

  const groups = expandIpv6(value);
  const isMapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  if (isMapped) {
    const high = groups[6] ?? 0;
    const low = groups[7] ?? 0;
    return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
  }

  const network = groups.slice(0, 4).map((group) => group.toString(16));
  return `${network.join(":")}::/64`;
}

function expandIpv6(value: string): number[] {
  // The URL parser rewrites a dotted IPv4 tail as hex and compresses zeros.
  const normalized = new URL(`http://[${value}]`).hostname.slice(1, -1);
  const [head = "", tail] = normalized.split("::");
  const parse = (part: string): number[] =>
    part ? part.split(":").map((group) => Number.parseInt(group, 16)) : [];

  const left = parse(head);
  if (tail === undefined) return left;
  const right = parse(tail);
  return [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
}
