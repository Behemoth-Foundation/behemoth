/** 20 — AI: your own AI models, a chat, and AI agents. (Recorded on the Mac test stack — Docker Desktop.) */
const { stackSignIn, answerStackCode, STACK } = require('../demo');

const text = (t) => t.eval('document.body.innerText').catch(() => '');

module.exports = {
  id: '20-ai',
  async before(t) {
    await stackSignIn(t, ['vessels', 'ai']);
  },
  async run(t) {
    await t.title('Behemoth tutorial', 'AI', 'Run AI models on your own server — chat with them, and with AI agents that do things for you.');
    await t.say('Open <b>AI</b> (switch it on in the App Store first). <b>Engines</b> run AI models on your server — nothing leaves it.');
    await t.openApp('ai');
    await t.click('Engines', { pause: 1500 });
    await t.click('Add engine', { pause: 1500 });
    await t.say('Pick an engine — <b>Ollama</b>, <b>llama.cpp</b> or <b>vLLM</b> (for NVIDIA GPUs). Here, llama.cpp with a small model from Hugging Face.');
    await t.select('select', 'llama.cpp');
    await t.type('css:input[placeholder="ggml-org/gemma-3-1b-it-GGUF"]', 'ggml-org/Qwen3-1.7B-GGUF', { delay: 45 });
    await t.say('The <b>context size</b> is how much the model reads at once. AI agents need a lot — 64K.');
    await t.type('css:input[placeholder^="e.g. 65536"]', '65536', { delay: 80 });
    await t.click('Stretch the model', { pause: 800 }).catch(() => {});
    await t.click('css:form[role=dialog] button[type=submit], [role=dialog] button[type=submit]', { pause: 1500 });
    await answerStackCode(t);
    await t.fastForward('⏩ It downloads the model and starts…', async () => /\bready\b/.test(await text(t)), { timeout: 20 * 60_000, every: 4000 });
    await t.hold(2000);

    await t.say('<b>Chat</b>: start a conversation and pick what to talk to.');
    await t.click('Chat', { pause: 1500 });
    await t.click('New conversation', { pause: 1500 });
    await t.select('[role=dialog] select', 'llama.cpp');
    await t.click('Start', { pause: 1500 });
    await t.type('css:textarea[aria-label="Message"]', 'In one sentence: why roast coffee beans?', { delay: 45 });
    await t.key('Enter');
    await t.fastForward('⏩ The model thinks, then writes its answer…', async () => !/Stop/.test(await t.eval("[...document.querySelectorAll('button')].filter(b=>b.offsetParent).map(b=>b.textContent).join(' ')").catch(() => 'Stop')), { timeout: 10 * 60_000, every: 2000 });
    await t.hold(1500);
    await t.say('Conversations are saved, for you only. With a key in <b>Cloud</b>, you can talk to <b>Claude</b> or <b>OpenAI</b> too — marked, because those leave your server.', 1000);

    await t.say('<b>AI agents</b> — OpenClaw and Hermes Agent — don’t just chat: they run tools, browse and work for you. Each runs locked in its own container.');
    await t.click('AI agents', { pause: 2500 });
    await t.say('Hermes is set up here. <b>Use a local engine</b> gives it the model you just added.');
    await t.click('Use a local engine', { pause: 1500 });
    await t.select('[role=dialog] select', 'llama.cpp');
    await t.click('Use it', { pause: 3000 });
    await t.say('<b>Open Hermes</b> opens its own page — Behemoth signs you in, for admins only.');
    await t.point('Open Hermes', null, 1500);
    await t.nav('http://localhost:5057/', 6000);
    await t.hold(3000);
    await t.say('This is Hermes’s own dashboard: chat, sessions, skills, scheduled tasks, messaging channels…', 1500);
    await t.nav(`${STACK}/`, 3500);
    await t.say('Agents are also in <b>Chat</b> — a long task on a small CPU model can take minutes. On a server with a GPU it’s quick.', 1000);
  },
};
