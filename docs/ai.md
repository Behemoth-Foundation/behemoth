# AI

The **AI** app runs AI models on your own servers, lets people chat with
them (or with cloud models), and runs two AI agents behind Behemoth's
sign-in. It builds on [Vessels](docker.md), so Docker must be installed and
Vessels switched on.

## Engines

**AI → Engines → Add engine**:

| Engine | Notes |
| --- | --- |
| **Ollama** | Pull models by name (`llama3.2`, `qwen3:8b`…) from the app. GPUs optional. |
| **llama.cpp** | Give a Hugging Face GGUF model (`owner/model[:quant]`); it downloads it itself. CPU. |
| **vLLM** | An OpenAI-compatible server for NVIDIA GPUs only. |

Every engine:

- is one container from a **pinned image** (by digest);
- publishes its port on **127.0.0.1 only** — never the internet;
- keeps its models in a named volume (`bhm-ai-<kind>`), kept if the engine is removed;
- needs the **server code** when it uses GPUs (vLLM always);
- can be given a **context size** — more context, more memory.

One engine of each kind per server. Engines can also run on an agent's
server; Behemoth reaches them through that agent.

## AI Chat

**AI → Chat → New conversation**, then pick what to talk to:

- a **local engine** and model — nothing leaves your servers;
- **Claude** (Anthropic) or **OpenAI**, with your own API key — admins set the
  keys under **AI → Cloud**. They're encrypted and never shown again. A cloud
  conversation leaves your servers, and the app says so on it;
- **OpenClaw** or **Hermes Agent** (admins only — see below).

Answers stream as they're written. Conversations are saved per person (only
their owner sees them) and are part of Behemoth's own backups.

## AI agents: OpenClaw and Hermes Agent

**AI → AI agents → Set up OpenClaw / Set up Hermes Agent.** These assistants can run commands, browse and
send messages on their own, so Behemoth locks each in a container:

- a pinned image, its own volume — no host folders, no Docker socket, no host network;
- its port on 127.0.0.1 only; it reaches the local engines over a private
  Docker network (`bhm-ai`);
- creating it needs the **server code**;
- it's opened only **through Behemoth**, by signed-in **admins**, on its own
  port: `https://<server>:8444` (OpenClaw) and `https://<server>:8445`
  (Hermes Agent). Behemoth's session cookie is never passed to them.

Hermes Agent needs a model with at least **64K tokens of context** — give the
engine that context size first.

OpenClaw and Hermes Agent run on Behemoth's own server only for now.
