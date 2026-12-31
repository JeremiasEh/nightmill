# hello: an agent of your own

A complete agent by nightmill's [agent contract](../../../docs/custom-agents.md),
in one file: [`agent.mjs`](agent.mjs) reads the task, asks an OpenAI-compatible
model for an answer to the brief, and reports it with nightmill's events. It
changes no file. A real agent works in the repository and commits.

```sh
docker build -t registry.example.com/agents/hello:1 \
  --build-arg BASE_IMAGE=ghcr.io/jeremiaseh/nightmill-agent-base:<version> .
docker push registry.example.com/agents/hello:1
```

Then, under **Agents**, add **Your own image** with the image's digest, and the
providers whose models it runs, such as `openai`.
