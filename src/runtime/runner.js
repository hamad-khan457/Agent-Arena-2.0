'use strict';
// Local executor for the workflow state machine: performs each requested tool
// call (Google or LLM) and feeds the result to the next step - the same thing
// the n8n node graph does.

const flow = require('../engine/flow');

async function runRequest(input, deps) {
  const { settings, google, llm } = deps;
  const nowIso = (deps.now ? deps.now() : new Date()).toISOString();
  let step = flow.start(input, settings, nowIso);
  const timings = [];
  try {
    for (let guard = 0; guard < 40 && step.next !== 'done'; guard += 1) {
      const name = step.next;
      if (name === 'finish') {
        step = flow.finalize(step.state);
        continue;
      }
      const handler = flow.STEP_HANDLERS[name];
      if (!handler) throw new Error(`unknown step ${name}`);
      const t0 = Date.now();
      const res = name === 'llm' ? await llm(step.http) : await google.request(step.http);
      timings.push({ step: name, ms: Date.now() - t0, ok: !!(res && res.ok) });
      step = handler(step.state, res);
    }
    if (step.next !== 'done') throw new Error('workflow did not finish');
    step.response.timings = timings;
    return step.response;
  } catch (e) {
    // Last-resort safety net: never claim success after an unexpected failure.
    return {
      request_id: (step.state && step.state.input && step.state.input.request_id) || null,
      status: 'ERROR',
      message: 'Sorry, something went wrong and nothing was confirmed. Please try again shortly.',
      logged: false,
      execution_record: { error: e.message, trace: step.state ? step.state.trace : [], timings },
    };
  }
}

/** Serializes requests so two bookings can never race for the same slot. */
function createQueue() {
  let tail = Promise.resolve();
  return function enqueue(fn) {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

module.exports = { runRequest, createQueue };
