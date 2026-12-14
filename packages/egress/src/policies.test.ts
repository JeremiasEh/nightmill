import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Policies, readPolicies, toCedar } from "./policies.js";

const about = { project: "shop", stage: "build", agent: "developer", model: "a/b", task: "" };
const call = (policies: Policies, tool: string, args: unknown = {}, run = about) =>
  policies.callTool("r1", run, { server: "issues", tool, args });

describe("Policies", () => {
  it("allow everything that none forbids", () => {
    expect(call(new Policies(""), "delete")).toEqual({ allowed: true });
    const policies = new Policies(`
      // No changes outside of releases.
      @id("no-release") @reason("Only the release task publishes")
      forbid (principal, action == Action::"callTool", resource == Tool::"issues/publish")
      unless { principal.task == "release" };
      forbid (principal, action, resource in Server::"crm") when { principal.project != "sales" };
      forbid (principal, action == Action::"connect", resource)
      when { resource.name like "*.example.com" && principal.stage == "build" };
    `);
    expect(policies.size).toBe(3);
    expect(call(policies, "search")).toEqual({ allowed: true });
    expect(call(policies, "publish")).toEqual({
      allowed: false,
      reason: "Only the release task publishes (no-release)",
    });
    expect(call(policies, "publish", {}, { ...about, task: "release" }).allowed).toBe(true);
    expect(policies.callTool("r1", about, { server: "crm", tool: "x", args: {} })).toEqual({
      allowed: false,
      reason: "forbidden by policy 2",
    });
    expect(policies.connect("r1", about, "a.example.com").allowed).toBe(false);
    expect(policies.connect("r1", about, "example.org").allowed).toBe(true);
  });

  it("look at a tool's arguments, and refuse what they cannot judge", () => {
    const errors: string[] = [];
    const policies = new Policies(
      `forbid (principal, action == Action::"callTool", resource == Tool::"issues/list")
       when { context.arguments has limit && context.arguments.limit > 100 };`,
      (error) => errors.push(error),
    );
    expect(call(policies, "list", { limit: 5 }).allowed).toBe(true);
    expect(call(policies, "list").allowed).toBe(true);
    expect(call(policies, "list", { limit: 101 }).allowed).toBe(false);
    expect(errors).toEqual([]);
    // Cedar itself would leave out a policy that fails, and allow these.
    for (const limit of [100.5, null, "500", 1e30, { __extn: { fn: "ip", arg: "1.1.1.1" } }]) {
      expect(call(policies, "list", { limit })).toEqual({
        allowed: false,
        reason: "the policies could not be checked",
      });
    }
    let deep: unknown = 1;
    for (let depth = 0; depth < 100_000; depth++) deep = [deep];
    expect(call(policies, "list", { deep }).allowed).toBe(false);
    expect(errors).toHaveLength(6);
    expect(call(policies, "other", { ["__proto__"]: { a: [1, "x", true] } }).allowed).toBe(true);
  });

  it("do not let arguments pass for entities", () => {
    expect(() => toCedar({ a: [{ __entity: { type: "Run", id: "x" } }] })).toThrow("reserved");
  });

  it("are refused if they cannot have the effect one expects", () => {
    const refused = (text: string) => {
      try {
        new Policies(text);
      } catch (error) {
        return (error as Error).message;
      }
      return undefined;
    };
    expect(refused("permit (principal, action, resource);")).toContain("is a `permit`");
    expect(refused("forbid (principal, action, resource)")).toContain("unexpected end");
    expect(refused("forbid (principal == ?principal, action, resource);")).toContain("templates");
    const twice = '@id("a") forbid (principal, action, resource);';
    expect(refused(twice + twice)).toBe("two policies have the id a");
  });

  it("come from a file that must exist if it was named", async () => {
    const directory = mkdtempSync(join(tmpdir(), "nightmill-policies-"));
    try {
      const file = join(directory, "policies.cedar");
      await expect(readPolicies(file, () => {})).rejects.toThrow("ENOENT");
      writeFileSync(file, "// Nothing yet.\n");
      expect((await readPolicies(file, () => {})).size).toBe(0);
      writeFileSync(file, "nonsense");
      await expect(readPolicies(file, () => {})).rejects.toThrow(file);
    } finally {
      rmSync(directory, { recursive: true });
    }
  });
});
