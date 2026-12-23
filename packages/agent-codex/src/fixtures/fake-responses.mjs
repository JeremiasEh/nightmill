// A model for tests: answers Codex's Responses API requests with a scripted
// conversation, a shell command and then a message, as server-sent events.
import { createServer } from "node:http";

const script = [
  { type: "call", name: "exec_command", args: { cmd: "echo hi > hi.txt" } },
  { type: "message", text: "Wrote hi.txt." },
];
let step = 0;
createServer((request, response) => {
  request.resume();
  request.on("end", () => {
    if (!request.url.endsWith("/responses")) {
      response.writeHead(404).end();
      return;
    }
    // The key must be the proxy's placeholder: the real one never enters the sandbox.
    if (request.headers.authorization !== `Bearer ${process.env.EXPECTED_KEY}`) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "wrong key" } }));
      return;
    }
    const next = script[Math.min(step++, script.length - 1)];
    const item =
      next.type === "call"
        ? {
            type: "function_call",
            id: `fc_${step}`,
            call_id: `call_${step}`,
            name: next.name,
            arguments: JSON.stringify(next.args),
            status: "completed",
          }
        : {
            type: "message",
            id: `msg_${step}`,
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: next.text, annotations: [] }],
          };
    const id = `resp_${step}`;
    const usage = {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 10,
      total_tokens: 110,
    };
    const send = (type, data) =>
      response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    response.writeHead(200, { "content-type": "text/event-stream" });
    send("response.created", {
      response: { id, object: "response", status: "in_progress", output: [] },
    });
    send("response.output_item.done", { output_index: 0, item });
    send("response.completed", {
      response: { id, object: "response", status: "completed", output: [item], usage },
    });
    response.end();
  });
}).listen(8091, "127.0.0.1");
