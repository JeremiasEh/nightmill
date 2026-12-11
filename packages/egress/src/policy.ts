import { BlockList, isIP } from "node:net";

/** Lowercase, without a trailing dot; undefined for anything but a DNS name. */
export function normalizeHost(host: string): string | undefined {
  const name = host.toLowerCase().replace(/\.$/, "");
  if (name.length === 0 || name.length > 253 || isIP(name) !== 0) return undefined;
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
  return name.split(".").every((part) => label.test(part)) ? name : undefined;
}

/** Whether `host` matches a pattern: a hostname, or `*.` and a hostname for one subdomain level. */
export function hostAllowed(host: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    if (!pattern.startsWith("*.")) return host === pattern;
    const suffix = pattern.slice(1);
    if (!host.endsWith(suffix)) return false;
    const label = host.slice(0, -suffix.length);
    return label.length > 0 && !label.includes(".");
  });
}

/**
 * Addresses a run must not reach through the proxy: private networks, the
 * proxy's own host, link-local (cloud metadata services), and everything not
 * routed on the internet. A name that resolves to one of these is refused.
 */
const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const) {
  blocked.addSubnet(network, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  if (family !== 6) return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped) return isPublicAddress(mapped[1] as string);
  if (/^::ffff:/i.test(address) || /^::[0-9.]+$/.test(address)) return false;
  return !blocked.check(address, "ipv6");
}

/** `::ffff:10.0.0.1` → `10.0.0.1`, as sockets report IPv4 peers on a dual-stack server. */
export function plainAddress(address: string | undefined): string {
  if (address === undefined) return "";
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped ? (mapped[1] as string) : address;
}
