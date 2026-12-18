'use strict';
// Runs the full scenario suite through the generated n8n workflow, executed by
// the local n8n emulator against mock Google APIs. No n8n install needed.
//   npm run emulate:n8n
//   npm run emulate:n8n -- --trace     (prints the node path of each request)

const { buildWorkflow } = require('../n8n/build');
const { N8nEmulator, mockHttp } = require('../n8n/emulator');
const { runScenarios, MOCK_SETTINGS } = require('../src/runtime/scenarios');

/** Fake Groq endpoint: always unavailable offline, so the rules fallback is exercised. */
async function offlineGroq() {
  return { ok: false, status: 401, error: { message: 'offline emulator: no API key' } };
}

async function main() {
  const wf = buildWorkflow(false, MOCK_SETTINGS);
  const showTrace = process.argv.includes('--trace');
  const run = async (input, { google }) => {
    const emu = new N8nEmulator(wf, mockHttp(google, offlineGroq));
    const { response, path } = await emu.execute(input);
    if (showTrace) console.log(`  ${input.request_id}: ${path.join(' > ')}`);
    return response;
  };
  const { results, passed, total } = await runScenarios({ run });
  for (const r of results) {
    console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.id}  ${r.title.padEnd(58)} expected ${r.expect.padEnd(19)} got ${r.got}${r.note ? `  (${r.note})` : ''}`);
    if (!r.pass) console.log(`      -> ${r.response}`);
  }
  console.log(`\nn8n workflow (emulated): ${passed}/${total} scenarios passed.`);
  process.exitCode = passed === total ? 0 : 1;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
