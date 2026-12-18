'use strict';
// Runs the judge-style scenario suite against the in-memory mock and prints a table.
//   npm run demo            (offline: rule-based interpreter)
//   npm run demo -- --llm   (uses GROQ_API_KEY: gpt-oss-120b -> gpt-oss-20b -> rules)

const { runScenarios } = require('../src/runtime/scenarios');
const { createLlmClient } = require('../src/adapters/llmClient');
const { loadEnv } = require('../src/runtime/settings');

(async () => {
  loadEnv();
  const useLlm = process.argv.includes('--llm');
  const llm = useLlm ? createLlmClient({ apiKey: process.env.GROQ_API_KEY || process.env.LLM_API_KEY }) : undefined;
  if (useLlm && !(process.env.GROQ_API_KEY || process.env.LLM_API_KEY)) console.log('No GROQ_API_KEY found: models will be skipped, rules used.\n');
  const { results, passed, total, outbox, callLogRows } = await runScenarios({ llm });
  for (const r of results) {
    const mark = r.pass ? 'PASS' : 'FAIL';
    console.log(`${mark}  ${r.id}  ${r.title.padEnd(58)} expected ${r.expect.padEnd(19)} got ${r.got}${r.note ? `  (${r.note})` : ''}`);
    if (!r.pass || process.argv.includes('--verbose')) console.log(`      -> ${r.response}\n`);
  }
  console.log(`\n${passed}/${total} scenarios passed. Emails sent: ${outbox}. CallLog rows: ${callLogRows}.`);
  process.exitCode = passed === total ? 0 : 1;
})();
