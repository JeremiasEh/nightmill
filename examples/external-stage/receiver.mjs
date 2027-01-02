// A receiver for nightmill's `external` stages: it checks a call's signature,
// and answers. Here a person answers on the command line; a real one would
// open a change record and answer once it is decided.
//
//   NIGHTMILL_STAGE_SECRET=... node receiver.mjs
//
// Without dependencies; Node 20 or later. Put it behind HTTPS: nightmill calls
// only https:// addresses.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";

const secret = process.env.NIGHTMILL_STAGE_SECRET;
if (!secret) throw new Error("set NIGHTMILL_STAGE_SECRET to the secret stages_<name>");
const port = Number(process.env.PORT ?? 8080);

const sign = (timestamp, body) =>
  `sha256=${createHmac("sha256", secret).update(`${timestamp}.`).update(body).digest("hex")}`;

function signed(timestamp, signature, body) {
  if (!/^\d+$/.test(timestamp ?? "") || typeof signature !== "string") return false;
  // Only recent calls: an old one could be replayed.
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = Buffer.from(sign(timestamp, body));
  const given = Buffer.from(signature);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

async function answer(call, outcome, comment) {
  // `run` as the call said: the answer counts for that run only.
  const body = JSON.stringify({ run: call.run, outcome, comment, by: "the change board" });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const response = await fetch(call.answer.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-nightmill-timestamp": timestamp,
      "x-nightmill-signature": sign(timestamp, body),
    },
    body,
  });
  console.log(`nightmill answered ${response.status} for ${call.ticket.key}`);
}

const prompt = createInterface({ input: process.stdin, output: process.stdout });

createServer((request, response) => {
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", async () => {
    const body = Buffer.concat(chunks);
    const ok = signed(
      request.headers["x-nightmill-timestamp"],
      request.headers["x-nightmill-signature"],
      body,
    );
    if (request.method !== "POST" || !ok) {
      response.writeHead(401).end();
      return;
    }
    // Answer the call at once; the decision comes later, at the answer's address.
    response.writeHead(202).end();
    try {
      const call = JSON.parse(body.toString("utf8"));
      // "Send a test call" in nightmill: the signature checked out, nothing to decide.
      if (call.type === "stage.test") {
        console.log(`test call for the stage ${call.stage}: the secret matches`);
        return;
      }
      console.log(`${call.ticket.key}: ${call.ticket.title}`);
      console.log(
        `  ${call.change.pullRequest ?? call.change.branch}, answer by ${call.answer.by}`,
      );
      const decision = await prompt.question("Approve? [y/N, or a reason to reject] ");
      if (decision.trim().toLowerCase() === "y") await answer(call, "approved");
      else await answer(call, "rejected", decision.trim() || "Rejected by the change board.");
    } catch (error) {
      console.error(`cannot answer: ${error.message}`);
    }
  });
}).listen(port, () => console.log(`waiting for nightmill's calls on port ${port}`));
