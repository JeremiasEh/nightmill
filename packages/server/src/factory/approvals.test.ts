import { Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { ApprovalError, jiraApproval, serviceNowApproval } from "./approvals.js";
import { externallySigned, testExternal } from "./external.js";

const jira = {
  kind: "jira" as const,
  url: "https://acme.atlassian.net",
  project: "CAB",
  issueType: "Task",
  approved: ["Approved"],
  rejected: ["Declined"],
  fields: {},
  secret: "jira",
};
const answering = (response: Response) => (async () => response) as unknown as typeof fetch;

describe("approvals in Jira and ServiceNow", () => {
  it("say which host refused, without the path or the token", async () => {
    const refused = jiraApproval.look(
      jira,
      new Secret("t0ken"),
      "CAB-1",
      answering(new Response("", { status: 401 })),
    );
    await expect(refused).rejects.toThrow(
      "acme.atlassian.net answered 401: check the secret and the account",
    );
    await expect(refused).rejects.not.toThrow(/t0ken|CAB-1/);
  });

  it("know a record that is gone, which asking again does not bring back", async () => {
    const gone = await jiraApproval
      .look(jira, new Secret("t"), "CAB-1", answering(new Response("", { status: 404 })))
      .catch((error: unknown) => error);
    expect(gone).toBeInstanceOf(ApprovalError);
    expect((gone as ApprovalError).final).toBe(true);
  });

  it("take a status in any case, and a cancelled change request as a rejection", async () => {
    const status = (name: string) => answering(Response.json({ fields: { status: { name } } }));
    expect(await jiraApproval.look(jira, new Secret("t"), "CAB-1", status("approved"))).toEqual({
      outcome: "approved",
    });
    expect(await jiraApproval.look(jira, new Secret("t"), "CAB-1", status("In review"))).toEqual(
      {},
    );
    const servicenow = {
      kind: "servicenow" as const,
      url: "https://acme.service-now.com",
      fields: {},
      secret: "s",
    };
    expect(
      await serviceNowApproval.look(
        servicenow,
        new Secret("t"),
        "abc",
        answering(Response.json({ result: { approval: "requested", state: "4" } })),
      ),
    ).toEqual({ outcome: "rejected", comment: "The change request was cancelled in ServiceNow." });
  });

  it("call only https addresses, without following redirects", async () => {
    const calls: RequestInit[] = [];
    const fetcher = (async (_url: URL, init: RequestInit) => {
      calls.push(init);
      return Response.json({ key: "CAB-7" });
    }) as unknown as typeof fetch;
    const request = {
      type: "stage.waiting" as const,
      version: 1 as const,
      run: "r",
      stage: "board",
      attempt: 1,
      project: "shop",
      ticket: { id: "t", key: "SHOP-1", title: "T", url: null, link: "https://n.example/t" },
      change: { branch: "b", commit: null, pullRequest: null },
      settings: {},
      answer: { url: "https://n.example/a", by: "2027-01-05T00:00:00.000Z" },
    };
    expect(await jiraApproval.open(jira, new Secret("t"), request, fetcher)).toEqual({
      ref: "CAB-7",
      url: "https://acme.atlassian.net/browse/CAB-7",
      label: "CAB-7",
    });
    expect(calls[0]?.redirect).toBe("error");
    await expect(
      jiraApproval.open({ ...jira, url: "http://acme.example" }, new Secret("t"), request, fetcher),
    ).rejects.toThrow("the address must start with https://");
  });
});

describe("test calls of external stages", () => {
  it("read Jira's project and its issue types, and ServiceNow's change requests, changing nothing", async () => {
    const asked: { url: string; method: string }[] = [];
    const fetcher = (answer: unknown) =>
      (async (url: URL, init: RequestInit) => {
        asked.push({ url: String(url), method: init.method ?? "GET" });
        return Response.json(answer);
      }) as unknown as typeof fetch;
    const project = { name: "Change board", issueTypes: [{ name: "Task" }, { name: "Change" }] };
    expect(await testExternal("cab", jira, new Secret("t"), fetcher(project))).toBe(
      "Jira answered: the account reads the project CAB (Change board), which has the issue type Task",
    );
    await expect(
      testExternal("cab", { ...jira, issueType: "Bug" }, new Secret("t"), fetcher(project)),
    ).rejects.toThrow("the project CAB has no issue type Bug: it has Task, Change");
    const servicenow = {
      kind: "servicenow" as const,
      url: "https://acme.service-now.com",
      fields: {},
      secret: "sn",
    };
    expect(await testExternal("cab", servicenow, new Secret("t"), fetcher({ result: [] }))).toBe(
      "ServiceNow answered: the account reads change requests",
    );
    expect(asked.every(({ method }) => method === "GET")).toBe(true);
    expect(asked[0]?.url).toBe("https://acme.atlassian.net/rest/api/2/project/CAB");
  });

  it("send an address a signed test request its receiver can check", async () => {
    let sent: { headers: Record<string, string>; body: string } | undefined;
    const fetcher = (async (_url: URL, init: RequestInit) => {
      sent = { headers: init.headers as Record<string, string>, body: String(init.body) };
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    const webhook = {
      kind: "webhook" as const,
      url: "https://changes.example.com/n",
      secret: "board",
    };
    expect(
      await testExternal("cab", webhook, new Secret("s3cret"), fetcher, 1_700_000_000_000),
    ).toBe("changes.example.com took the signed test request (204)");
    expect(JSON.parse(sent?.body ?? "")).toEqual({ type: "stage.test", version: 1, stage: "cab" });
    const headers = sent?.headers ?? {};
    const timestamp = headers["x-nightmill-timestamp"] ?? "";
    expect(
      externallySigned(
        "s3cret",
        timestamp,
        headers["x-nightmill-signature"],
        Buffer.from(sent?.body ?? ""),
        1_700_000_000_000,
      ),
    ).toBe(true);
    await expect(
      testExternal("cab", webhook, new Secret("s"), answering(new Response("", { status: 500 }))),
    ).rejects.toThrow("changes.example.com answered 500");
    await expect(
      testExternal(
        "cab",
        { kind: "pipeline", pipeline: { ref: "branch", inputs: {}, timeout: 60 } },
        new Secret("s"),
      ),
    ).rejects.toThrow("a stage that starts the pipeline is tried on a ticket, not here");
  });
});
