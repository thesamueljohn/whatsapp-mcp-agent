import dns from "node:dns";
import { BlockList, isIP } from "node:net";

export class SsrfError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfError";
  }
}

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23], ["2001:db8::", 32],
  ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, prefix, "ipv6");

/** True for loopback, private, link-local, CGNAT, multicast, reserved and cloud-metadata addresses (v4 and v6). */
export function isBlockedIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 0) return true; // not an IP: refuse rather than guess
  if (family === 6) {
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
    if (mapped) return isBlockedIp(mapped[1]!);
    const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
    if (hexMapped) {
      const a = parseInt(hexMapped[1]!, 16), b = parseInt(hexMapped[2]!, 16);
      return isBlockedIp(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
    }
  }
  return blocked.check(ip, family === 4 ? "ipv4" : "ipv6");
}

/** Static URL checks that need no DNS. */
export function assertSafeUrl(raw: string | URL): URL {
  let u: URL;
  try {
    u = typeof raw === "string" ? new URL(raw) : raw;
  } catch {
    throw new SsrfError("Invalid URL");
  }
  if (u.protocol !== "https:") throw new SsrfError("Only https:// URLs are allowed");
  if (u.username || u.password) throw new SsrfError("URLs with credentials are not allowed");
  if (u.port && u.port !== "443") throw new SsrfError("Only the default HTTPS port is allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) throw new SsrfError("Host is not allowed");
  if (isIP(host) && isBlockedIp(host)) throw new SsrfError("Address is not allowed");
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) throw new SsrfError("Numeric host is not allowed");
  return u;
}

export type Resolver = (hostname: string) => Promise<{ address: string; family: number }[]>;
const defaultResolver: Resolver = (h) => dns.promises.lookup(h, { all: true, verbatim: true });

/**
 * A `lookup` for net/tls that refuses to connect if ANY resolved address is non-public. Because the socket
 * connects to exactly what this returns, there is no gap between "check" and "use" (defeats DNS rebinding).
 */
export function guardedLookup(resolver: Resolver = defaultResolver) {
  return (hostname: string, options: dns.LookupOptions | number | undefined, cb: (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void): void => {
    resolver(hostname).then(
      (addrs) => {
        if (addrs.length === 0) return cb(Object.assign(new SsrfError("Host did not resolve"), { code: "ENOTFOUND" }));
        const bad = addrs.find((a) => isBlockedIp(a.address));
        if (bad) return cb(Object.assign(new SsrfError("Host resolves to a non-public address"), { code: "EACCES" }));
        if (typeof options === "object" && options?.all) return cb(null, addrs as dns.LookupAddress[]);
        cb(null, addrs[0]!.address, addrs[0]!.family);
      },
      (err) => cb(err as NodeJS.ErrnoException),
    );
  };
}
