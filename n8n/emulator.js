'use strict';
// A small n8n workflow emulator: executes n8n/workflow.json node by node so the
// exported workflow can be tested without installing n8n. It implements just
// what this workflow uses, with n8n semantics:
//   Webhook, Code (with $input, $json, $runIndex, $('Node').first(branch, run)),
//   Switch v3 (string equals rules), HTTP Request (expressions, onError),
//   Respond to Webhook, Sticky Note.

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;

class N8nEmulator {
  /**
   * @param workflow  parsed workflow.json
   * @param http      async ({ method, url, body, credentialType, node }) => { ok, status, data, error }
   */
  constructor(workflow, http) {
    this.wf = workflow;
    this.http = http;
    this.byName = new Map(workflow.nodes.map((n) => [n.name, n]));
  }

  expr(value, ctx) {
    if (typeof value !== 'string' || !value.startsWith('=')) return value;
    const body = value.slice(1);
    const whole = /^\{\{([\s\S]*)\}\}$/.exec(body.trim());
    const evalOne = (code) => new Function('$json', '$', '$input', '$runIndex', `return (${code});`)(ctx.$json, ctx.$, ctx.$input, ctx.$runIndex);
    if (whole) return evalOne(whole[1]);
    return body.replace(/\{\{([\s\S]*?)\}\}/g, (_, code) => String(evalOne(code)));
  }

  ctxFor(node, items, runData) {
    const runIndex = (runData[node.name] || []).length;
    const accessor = (name) => {
      const runs = runData[name];
      const get = (branch, run) => {
        if (!runs || !runs.length) throw new Error(`Referenced node "${name}" has not been executed`);
        const r = run === undefined ? runs.length - 1 : run;
        if (!runs[r]) throw new Error(`Node "${name}" has no run ${r}`);
        return runs[r][branch || 0] || [];
      };
      return {
        first: (b, r) => get(b, r)[0],
        last: (b, r) => { const a = get(b, r); return a[a.length - 1]; },
        all: (b, r) => get(b, r),
        get isExecuted() { return !!(runs && runs.length); },
      };
    };
    return {
      $json: items[0] ? items[0].json : {},
      $input: { first: () => items[0], last: () => items[items.length - 1], all: () => items, item: items[0] },
      $: accessor,
      $runIndex: runIndex,
    };
  }

  async runNode(node, items, runData) {
    const ctx = this.ctxFor(node, items, runData);
    const p = node.parameters || {};
    switch (node.type) {
      case 'n8n-nodes-base.code': {
        const fn = new AsyncFunction('$input', '$json', '$', '$runIndex', 'console', p.jsCode);
        const out = await fn(ctx.$input, ctx.$json, ctx.$, ctx.$runIndex, console);
        if (!Array.isArray(out) || out.some((o) => !o || typeof o.json !== 'object')) throw new Error(`Code node "${node.name}" must return [{ json }]`);
        return [out];
      }
      case 'n8n-nodes-base.switch': {
        const outputs = p.rules.values.map(() => []);
        for (const item of items) {
          const ictx = Object.assign({}, ctx, { $json: item.json });
          const idx = p.rules.values.findIndex((rule) => rule.conditions.conditions.every((c) => {
            if (c.operator.operation !== 'equals') throw new Error('emulator: only equals supported');
            return this.expr(c.leftValue, ictx) === this.expr(c.rightValue, ictx);
          }));
          if (idx >= 0) outputs[idx].push(item);
        }
        return outputs;
      }
      case 'n8n-nodes-base.httpRequest': {
        const out = [];
        for (const item of items) {
          const ictx = Object.assign({}, ctx, { $json: item.json });
          const spec = {
            node: node.name,
            method: this.expr(p.method || 'GET', ictx),
            url: this.expr(p.url, ictx),
            body: p.sendBody ? JSON.parse(this.expr(p.jsonBody, ictx)) : undefined,
            credentialType: p.nodeCredentialType || p.genericAuthType,
          };
          const res = await this.http(spec);
          if (res.ok) out.push({ json: res.data && typeof res.data === 'object' && Object.keys(res.data).length ? res.data : {} });
          else if (node.onError === 'continueRegularOutput') {
            out.push({ json: { error: { message: `${res.status} - ${JSON.stringify(res.error)}`, httpCode: String(res.status) } } });
          } else throw new Error(`HTTP node "${node.name}" failed: ${res.status}`);
        }
        return [out];
      }
      case 'n8n-nodes-base.respondToWebhook': {
        const raw = this.expr(p.responseBody, ctx);
        this.response = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return [items];
      }
      default:
        throw new Error(`emulator: unsupported node type ${node.type}`);
    }
  }

  /** Runs one webhook call; returns { response, runData, steps }. */
  async execute(body, maxSteps) {
    this.response = undefined;
    const runData = {};
    const webhook = this.wf.nodes.find((n) => n.type === 'n8n-nodes-base.webhook');
    const queue = [];
    const emit = (nodeName, outputs) => {
      const conns = (this.wf.connections[nodeName] || {}).main || [];
      outputs.forEach((items, i) => {
        if (!items || !items.length) return;
        for (const c of conns[i] || []) queue.push({ node: c.node, items });
      });
    };
    const first = [[{ json: { headers: {}, params: {}, query: {}, body } }]];
    runData[webhook.name] = [first];
    emit(webhook.name, first);
    let steps = 0;
    const path = [];
    while (queue.length) {
      steps += 1;
      if (steps > (maxSteps || 200)) throw new Error('emulator: too many steps (infinite loop?)');
      const { node: name, items } = queue.shift();
      const node = this.byName.get(name);
      if (!node) throw new Error(`emulator: connection to unknown node ${name}`);
      const outputs = await this.runNode(node, items, runData);
      runData[name] = runData[name] || [];
      runData[name].push(outputs);
      path.push(name);
      emit(name, outputs);
    }
    return { response: this.response, runData, path };
  }
}

/** Adapts MockGoogle + an LLM function to the emulator's HTTP interface. */
function mockHttp(google, llm) {
  return async (spec) => {
    if (/\/chat\/completions$/.test(spec.url)) {
      const res = await llm(spec);
      return res;
    }
    return google.request(spec);
  };
}

module.exports = { N8nEmulator, mockHttp };
