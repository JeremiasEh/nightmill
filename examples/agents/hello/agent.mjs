// A complete nightmill agent in one file, by the agent contract
// (docs/custom-agents.md): it reads the task, asks the model for an answer, and
// reports it. It changes no file, which a real agent would.
import { readFile } from "node:fs/promises";

/** One of nightmill's events: one JSON object per line on standard output. */
const say = (event) => process.stdout.write(`${JSON.stringify(event)}\n`);

const file = JSON.parse(await readFile(process.env.NIGHTMILL_TASK, "utf8"));
if (file.contract !== 1) {
  console.error(`this agent speaks contract 1, not ${file.contract}`);
  process.exit(2);
}
const { task, brief } = file;
// `openai/gpt-5.5` → `gpt-5.5`: the model as its provider names it.
const model = task.model.slice(task.model.indexOf("/") + 1);

say({ type: "log", text: `hello agent, with ${task.model}` });
try {
  // The endpoint is nightmill's egress proxy, which adds the credential: any key will do.
  const response = await fetch(`${task.modelEndpoint}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer nightmill-proxy-managed",
    },
    body: JSON.stringify({ model, messages: [{ role: "user", content: brief }] }),
  });
  if (!response.ok) throw new Error(`the model answered ${response.status}`);
  const answer = await response.json();
  const text = answer.choices?.[0]?.message?.content ?? "";
  say({ type: "message", text });
  if (answer.usage) {
    say({
      type: "usage",
      model,
      inputTokens: answer.usage.prompt_tokens ?? 0,
      outputTokens: answer.usage.completion_tokens ?? 0,
    });
  }
  say({ type: "result", outcome: "succeeded", summary: text });
} catch (error) {
  say({ type: "result", outcome: "failed", summary: error.message });
  process.exitCode = 1;
}
