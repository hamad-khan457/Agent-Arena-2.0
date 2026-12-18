'use strict';
// LLM chain: primary model (gpt-oss-120b on Groq) -> fallback model
// (gpt-oss-20b) -> null, in which case the workflow uses its rule-based
// interpreter. A model "fails" on timeout, HTTP error or unusable JSON.

const { parseLlmContent } = require('../engine/interpret');

function createLlmClient({ apiKey, timeoutMs, faults }) {
  const timeout = timeoutMs || 25000;
  return async function callLlm(http) {
    const attempts = [];
    for (const which of ['primary', 'fallback']) {
      const spec = http[which];
      if (!spec || !spec.model) continue;
      if (!apiKey) {
        attempts.push({ model: spec.model, ok: false, error: 'no API key configured' });
        continue;
      }
      if (faults && faults(`llm_${which}`)) {
        attempts.push({ model: spec.model, ok: false, error: 'simulated outage' });
        continue;
      }
      const t0 = Date.now();
      try {
        const res = await fetch(spec.url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(spec.body),
          signal: AbortSignal.timeout(timeout),
        });
        const text = await res.text();
        if (!res.ok) {
          attempts.push({ model: spec.model, ok: false, error: `HTTP ${res.status} ${text.slice(0, 160)}`, ms: Date.now() - t0 });
          continue;
        }
        const j = JSON.parse(text);
        const content = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
        if (!parseLlmContent(content)) {
          attempts.push({ model: spec.model, ok: false, error: 'unusable JSON output', ms: Date.now() - t0 });
          continue;
        }
        attempts.push({ model: spec.model, ok: true, ms: Date.now() - t0 });
        return { ok: true, model: spec.model, content, attempts };
      } catch (e) {
        attempts.push({ model: spec.model, ok: false, error: e.name === 'TimeoutError' ? 'timeout' : e.message, ms: Date.now() - t0 });
      }
    }
    return { ok: false, attempts };
  };
}

module.exports = { createLlmClient };
