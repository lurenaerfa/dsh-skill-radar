// Local OpenAI-compatible gateway helper shared by evaluation scripts.
// Reads the API key from the environment or the local user's $DSH_HOME/.env;
// callers must never print or persist the key.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function userDshHome() {
  return process.env.TP_CAPABILITY_DSH_HOME || path.join(os.homedir(), '.dsh');
}

export function readMagicKey() {
  if (process.env.MAGPIE_GATEWAY_KEY) return process.env.MAGPIE_GATEWAY_KEY;
  const envPath = path.join(userDshHome(), '.env');
  if (!fs.existsSync(envPath)) return undefined;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?MAGPIE_GATEWAY_KEY\s*=\s*(.*)\s*$/);
    if (match) return match[1].replace(/^['"]|['"]$/g, '');
  }
  return undefined;
}

export function makeHttpLlm({ baseUrl, model, apiKey }) {
  return async function llm(messages, { signal } = {}) {
    const system = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n\n');
    const user = messages.filter((m) => m.role !== 'system');
    const chatMessages = [];
    if (system) chatMessages.push({ role: 'system', content: system });
    for (const m of user) chatMessages.push({ role: 'user', content: String(m.content ?? '') });
    const timeout = AbortSignal.timeout(120000);
    const merged = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const response = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: chatMessages,
        temperature: 0,
        max_tokens: 2048,
        stream: false,
      }),
      signal: merged,
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { error: { message: `non-JSON response (HTTP ${response.status})` } };
    }
    if (!response.ok) {
      const message = payload?.error?.message ?? `HTTP ${response.status}`;
      throw new Error(`model request failed: ${String(message).slice(0, 300)}`);
    }
    const content = payload?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('model returned empty content');
    }
    const usage = payload?.usage && typeof payload.usage === 'object'
      ? {
          inputTokens: payload.usage.prompt_tokens ?? null,
          outputTokens: payload.usage.completion_tokens ?? null,
          totalTokens: payload.usage.total_tokens ?? null,
        }
      : null;
    return { text: content, usage };
  };
}
