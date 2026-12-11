import { describe, expect, it } from "vitest";
import { hostAllowed, isPublicAddress, normalizeHost, plainAddress } from "./policy.js";

describe("normalizeHost", () => {
  it("accepts DNS names only, lowercased and without the trailing dot", () => {
    expect(normalizeHost("API.GitHub.com.")).toBe("api.github.com");
    expect(normalizeHost("10.0.0.1")).toBeUndefined();
    expect(normalizeHost("::1")).toBeUndefined();
    expect(normalizeHost("exa mple.com")).toBeUndefined();
    expect(normalizeHost("-bad.com")).toBeUndefined();
    expect(normalizeHost("")).toBeUndefined();
  });
});

describe("hostAllowed", () => {
  const patterns = ["registry.npmjs.org", "*.github.com"];

  it("matches exact names and one subdomain level", () => {
    expect(hostAllowed("registry.npmjs.org", patterns)).toBe(true);
    expect(hostAllowed("api.github.com", patterns)).toBe(true);
    expect(hostAllowed("github.com", patterns)).toBe(false);
    expect(hostAllowed("a.b.github.com", patterns)).toBe(false);
    expect(hostAllowed("evilgithub.com", patterns)).toBe(false);
    expect(hostAllowed("npmjs.org", patterns)).toBe(false);
    expect(hostAllowed("anything.com", [])).toBe(false);
  });
});

describe("isPublicAddress", () => {
  it.each([
    "10.1.2.3",
    "127.0.0.1",
    "169.254.169.254",
    "172.17.0.1",
    "192.168.1.1",
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fd00::1",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "64:ff9b::a00:1",
    "2001:db8::1",
    "not-an-ip",
  ])("blocks %s", (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each(["1.1.1.1", "140.82.112.3", "172.32.0.1", "2606:4700::1111", "::ffff:1.1.1.1"])(
    "allows %s",
    (address) => {
      expect(isPublicAddress(address)).toBe(true);
    },
  );
});

describe("plainAddress", () => {
  it("unwraps IPv4-mapped addresses", () => {
    expect(plainAddress("::ffff:172.20.0.3")).toBe("172.20.0.3");
    expect(plainAddress("172.20.0.3")).toBe("172.20.0.3");
    expect(plainAddress("fd00::3")).toBe("fd00::3");
    expect(plainAddress(undefined)).toBe("");
  });
});
