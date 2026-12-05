'use strict';
// Minimal WebDriver BiDi client over Node's global WebSocket, for driving a real Firefox that was
// started with --remote-debugging-port. Used by the BETA-01 R-5 test (scripts/beta01-r5.cjs).

class Bidi {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = [];
    ws.addEventListener('message', ev => {
      const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.type === 'error') reject(new Error(`${msg.error}: ${msg.message}`));
        else resolve(msg.result);
      } else if (msg.type === 'event') {
        for (const l of this.listeners) l(msg);
      }
    });
  }

  static connect(url) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.addEventListener('open', () => resolve(new Bidi(ws)));
      ws.addEventListener('error', () => reject(new Error(`BiDi connect failed: ${url}`)));
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(fn) { this.listeners.push(fn); }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

function unwrap(remote) {
  if (!remote) return undefined;
  switch (remote.type) {
    case 'undefined': case 'null': return null;
    case 'string': case 'number': case 'boolean': return remote.value;
    case 'array': return remote.value.map(unwrap);
    case 'object': return Object.fromEntries(remote.value.map(([k, v]) => [typeof k === 'string' ? k : unwrap(k), unwrap(v)]));
    default: return remote.value;
  }
}

class FirefoxPage {
  constructor(bidi, context) { this.bidi = bidi; this.context = context; }

  static async open(bidiUrl, { acceptInsecureCerts = true } = {}) {
    const bidi = await Bidi.connect(bidiUrl);
    await bidi.send('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts, webSocketUrl: true } } });
    const { contexts } = await bidi.send('browsingContext.getTree', {});
    return new FirefoxPage(bidi, contexts[0].context);
  }

  async preload(fnSource) {
    return this.bidi.send('script.addPreloadScript', { functionDeclaration: fnSource });
  }

  async goto(url) {
    return this.bidi.send('browsingContext.navigate', { context: this.context, url, wait: 'complete' });
  }

  async eval(fnSource, args = []) {
    const result = await this.bidi.send('script.callFunction', {
      functionDeclaration: fnSource,
      arguments: args.map(a => ({ type: 'string', value: JSON.stringify(a) })),
      target: { context: this.context },
      awaitPromise: true,
      resultOwnership: 'none',
      serializationOptions: { maxObjectDepth: 6 },
    });
    if (result.type === 'exception') throw new Error(`page exception: ${result.exceptionDetails?.text}`);
    return unwrap(result.result);
  }

  async waitFor(predicateSource, timeoutMs = 20000, pollMs = 250) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const ok = await this.eval(`(a) => { const f = ${predicateSource}; return Boolean(f()); }`, [null]);
      if (ok) return;
      if (Date.now() > end) throw new Error(`waitFor timed out: ${predicateSource.slice(0, 120)}`);
      await new Promise(r => setTimeout(r, pollMs));
    }
  }

  // Sets an input's value the way React expects, then fires input.
  fill(selector, value) {
    return this.eval(`(raw) => {
      const [sel, val] = JSON.parse(raw).__args;
      const el = document.querySelector(sel);
      if (!el) throw new Error('no element ' + sel);
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      el.focus(); set.call(el, val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }`, [{ __args: [selector, value] }]);
  }

  clickText(selector, text) {
    return this.eval(`(raw) => {
      const [sel, txt] = JSON.parse(raw).__args;
      const el = [...document.querySelectorAll(sel)].find(e => (e.textContent || '').trim() === txt || (e.getAttribute('aria-label') || '') === txt);
      if (!el) throw new Error('no clickable ' + sel + ' ' + txt);
      el.click();
      return true;
    }`, [{ __args: [selector, text] }]);
  }

  close() { this.bidi.close(); }
}

module.exports = { Bidi, FirefoxPage };
