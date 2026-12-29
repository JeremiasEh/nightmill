// A model for tests: answers Gemini CLI's requests of Gemini's API on Vertex AI
// with a scripted conversation, a shell command and then a message, as
// server-sent events. Each request is written to /tmp/requests.jsonl.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const script = [
  { functionCall: { name: "run_shell_command", args: { command: "echo hi > hi.txt" } } },
  { text: "Wrote hi.txt." },
];
const PATH = /^\/model\/vertex\/(v1|v1beta1)\/publishers\/google\/models\/([^/:]+):([A-Za-z]+)/;
let step = 0;
createServer((request, response) => {
  let body = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => {
    body += chunk;
  });
  request.on("end", () => {
    const match = PATH.exec(request.url);
    let tools = [];
    try {
      tools = (JSON.parse(body).tools ?? []).flatMap((tool) =>
        (tool.functionDeclarations ?? []).map((declaration) => declaration.name),
      );
    } catch {}
    appendFileSync(
      "/tmp/requests.jsonl",
      `${JSON.stringify({
        method: request.method,
        url: request.url,
        key: request.headers["x-goog-api-key"] === process.env.EXPECTED_KEY,
        tools,
      })}\n`,
    );
    if (match === null || request.method !== "POST") {
      response.writeHead(404, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ error: { code: 404, message: "not here", status: "NOT_FOUND" } }),
      );
      return;
    }
    // The key must be the proxy's placeholder: the real credential never enters the sandbox.
    if (request.headers["x-goog-api-key"] !== process.env.EXPECTED_KEY) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ error: { code: 401, message: "wrong key", status: "UNAUTHENTICATED" } }),
      );
      return;
    }
    const usageMetadata = { promptTokenCount: 100, candidatesTokenCount: 10, totalTokenCount: 110 };
    const [, , model, method] = match;
    if (method === "countTokens") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ totalTokens: 100 }));
      return;
    }
    if (method === "generateContent") {
      // Gemini CLI's own checks, such as for loops: nothing to report.
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          candidates: [
            { content: { role: "model", parts: [{ text: "{}" }] }, finishReason: "STOP" },
          ],
          usageMetadata,
          modelVersion: model,
        }),
      );
      return;
    }
    const part = script[Math.min(step++, script.length - 1)];
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(
      `data: ${JSON.stringify({
        candidates: [{ content: { role: "model", parts: [part] }, finishReason: "STOP" }],
        usageMetadata,
        modelVersion: model,
      })}\r\n\r\n`,
    );
    response.end();
  });
}).listen(8092, "127.0.0.1");
