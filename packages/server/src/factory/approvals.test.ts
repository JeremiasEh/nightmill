import { Secret } from "@nightmill/sdk";
import { describe, expect, it } from "vitest";
import { ApprovalError, jiraApproval, serviceNowApproval } from "./approvals.js";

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
