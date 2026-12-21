import { afterEach, describe, expect, it } from "vitest";
import { forgetPlan, keepPlanFromAddress, parsePlan, readPlan } from "./plan.js";

afterEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("the plan from nightmill's website", () => {
  it("takes only what it knows", () => {
    expect(
      parsePlan(
        "size:team,code:gitlab,models:claude,tickets:jira,login:sso,autonomy:low,backups:s3",
      ),
    ).toEqual({
      scale: "team",
      codeHost: "gitlab",
      models: "claude",
      tickets: "jira",
      signIn: "sso",
      autonomy: "low",
      backups: "s3",
    });
    expect(parsePlan("size:huge,step:ready,skipped:x,__proto__:a,models")).toEqual({});
  });

  it("keeps it until the guide opens, and leaves the setup code in the address", () => {
    window.history.replaceState(null, "", "/#setup=ABCD-1234&plan=size:company,models:bedrock");
    keepPlanFromAddress();
    expect(window.location.hash).toBe("#setup=ABCD-1234");
    expect(readPlan()).toEqual({ scale: "company", models: "bedrock" });
    // Read twice, as React may: the same, until the guide has saved it.
    expect(readPlan()).toEqual({ scale: "company", models: "bedrock" });
    forgetPlan();
    expect(readPlan()).toBeUndefined();
  });

  it("checks what it finds in the browser's storage again", () => {
    localStorage.setItem("nightmill.plan", JSON.stringify({ scale: "everyone", models: "claude" }));
    expect(readPlan()).toEqual({ models: "claude" });
    localStorage.setItem("nightmill.plan", "{not json");
    expect(readPlan()).toBeUndefined();
  });
});
