'use strict';
// ============================================================
// test/intruder-filter.test.js - end-to-end tests for Intruder's
// response-size filter UI (min/max byte range + "hide baseline").
//
// The pure predicate (passesLengthFilter) is covered in
// fuzzer-intruder.test.js. This file covers the wiring and the
// DOM behaviour: that the controls are hooked up, that a filter
// hides/reveals the right rows, that bounds are normalized, and
// that an active filter survives the end of a run and is reported
// in the completion status line.
//
// Runs fuzzer.js against a minimal fake DOM: real elements aren't
// needed, only the handful of properties initIntruder touches.
// ============================================================
const { test, describe, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadInWindow } = require('./load-in-window');

// Minimal element stub: enough of the DOM for initIntruder's rendering
// and event wiring, but no layout/behaviour.
function el(tag) {
  return {
    tagName: (tag || 'div').toUpperCase(),
    children: [],
    style: {},
    value: '',
    checked: false,
    textContent: '',
    innerHTML: '',
    className: '',
    dataset: {},
    _listeners: {},
    appendChild(c) { this.children.push(c); return c; },
    removeChild(c) {
      const i = this.children.indexOf(c);
      if (i >= 0) this.children.splice(i, 1);
      return c;
    },
    setAttribute() {},
    getAttribute() { return null; },
    addEventListener(t, f) { (this._listeners[t] = this._listeners[t] || []).push(f); },
    removeEventListener() {},
    querySelector() { return null; },
    querySelectorAll() { return []; },
    focus() {},
    select() {},
    insertBefore(c) { this.children.unshift(c); return c; },
    get firstChild() { return this.children[0] || null; },
    get childNodes() { return this.children; },
    get scrollHeight() { return 0; },
  };
}

// Collect every descendant with the given tag name.
function collect(node, tag) {
  let out = [];
  (node.children || []).forEach((c) => {
    if ((c.tagName || '').toLowerCase() === tag.toLowerCase()) out.push(c);
    out = out.concat(collect(c, tag));
  });
  return out;
}

// Build a fresh Intruder instance wired to a fake DOM, and expose the
// elements the tests drive (results rows, status line, filter controls).
function setupIntruder() {
  const results = el('div');
  const summary = el('div');
  const status = el('div');
  const payloadSetsWrap = el('div');

  const win = loadInWindow('fuzzer.js', {
    window: {
      KHackBar: {
        Payloads: { fuzzerPresets: [] },
        Scope: {
          getSavedScope(cb) { cb('*'); },
          checkScope() { return { allowed: true }; },
        },
        UI: { setText() {}, wrapSelectionWithTemplate() {} },
        Config: { REQUEST_TIMEOUT: 30000 },
        Fuzzer: {},
      },
      document: {
        createElement: el,
        getElementById() { return null; },
        addEventListener() {},
      },
    },
    chrome: {
      storage: { local: { get(_keys, cb) { if (cb) cb({}); }, set() {} } },
    },
  });

  win.KHackBar.UI.setText = function (node, text) { if (node) node.textContent = text; };

  const opts = {
    attackType: el('select'),
    method: el('select'),
    url: el('input'),
    contentType: el('select'),
    body: el('textarea'),
    cookie: el('textarea'),
    requestHeaders: el('textarea'),
    btnDetectRequest: el('button'),
    btnLoadCapture: el('button'),
    capture: el('input'),
    urlencode: el('input'),
    threads: el('input'),
    delay: el('input'),
    btnCsrf: el('button'),
    csrfWrap: el('div'),
    csrfOutput: el('textarea'),
    btnCsrfCopy: el('button'),
    btnCsrfDownload: el('button'),
    btnCsrfOpen: el('button'),
    payloadSetsWrap,
    btnDetect: el('button'),
    btnAddPos: el('button'),
    btnClearPos: el('button'),
    btnStart: el('button'),
    btnStop: el('button'),
    btnClear: el('button'),
    results,
    summary,
    btnSortLen: el('button'),
    btnSortStatus: el('button'),
    btnSortIdx: el('button'),
    btnSortGroup: el('button'),
    minLen: el('input'),
    maxLen: el('input'),
    btnFilterApply: el('button'),
    btnFilterReset: el('button'),
    hideBaseline: el('input'),
    status,
    logAudit() {},
  };

  opts.attackType.value = 'sniper';
  opts.method.value = 'GET';
  opts.contentType.value = 'application/x-www-form-urlencoded';
  opts.threads.value = '1';
  opts.delay.value = '0';

  // initIntruder reads document/chrome at init time, so expose stubs for the
  // duration of the call. sendMessage returns canned responses with distinct
  // byte lengths so the baseline/outlier logic has real data to work with.
  global.document = {
    createElement: el,
    getElementById() { return null; },
    addEventListener() {},
  };
  global.window = win;

  let call = 0;
  global.chrome = {
    runtime: {
      lastError: null,
      sendMessage(_msg, cb) {
        call++;
        // payload 1 -> 1000 bytes (the baseline), payload 2 -> 1001, 3 -> 5000
        const len = call === 1 ? 1000 : (call === 2 ? 1001 : 5000);
        cb({ success: true, status: 200, statusText: 'OK', length: len, body: '' });
      },
    },
    storage: { local: { get(_keys, cb) { if (cb) cb({}); }, set() {} } },
  };

  win.KHackBar.Fuzzer.initIntruder(opts);

  return {
    win,
    opts,
    resetCallCount() { call = 0; },
    // Number of result rows not hidden by the size filter.
    visibleRows() {
      return results.children.filter((r) => r.style.display !== 'none').length;
    },
  };
}

// Drive a full Sniper run over three payloads (1000 / 1001 / 5000 bytes) and
// wait for the rows to leave their [pending] state.
async function runAttack(ctx) {
  ctx.opts.url.value = 'https://example.com/?q=\u00a7x\u00a7';
  ctx.opts.btnDetect.onclick();
  const tas = collect(ctx.opts.payloadSetsWrap, 'textarea');
  assert.ok(tas.length >= 1, 'a payload textarea should be rendered');
  tas[0].value = 'a\nb\nc';

  await ctx.opts.btnStart.onclick();
  // doRun() is kicked off from the getSavedScope callback, so it is not part
  // of the awaited promise chain. Wait until no row says [pending].
  for (let i = 0; i < 200; i++) {
    const pending = ctx.opts.results.children.some((r) =>
      r.children.some((c) => String(c.textContent).includes('[pending]')));
    if (!pending) break;
    await new Promise((r) => setTimeout(r, 0));
  }
  assert.equal(ctx.opts.results.children.length, 3, 'three result rows expected');
}

describe('Intruder size filter: control wiring', () => {
  test('every filter control gets a handler', () => {
    const { opts } = setupIntruder();
    assert.equal(typeof opts.btnFilterApply.onclick, 'function');
    assert.equal(typeof opts.btnFilterReset.onclick, 'function');
    assert.equal(typeof opts.minLen.onchange, 'function');
    assert.equal(typeof opts.maxLen.onchange, 'function');
    assert.equal(typeof opts.hideBaseline.onchange, 'function');
  });
});

describe('Intruder size filter: hiding and revealing rows', () => {
  let ctx;

  before(async () => {
    ctx = setupIntruder();
    await runAttack(ctx);
  });

  test('all rows are visible with no filter set', () => {
    assert.equal(ctx.visibleRows(), 3);
  });

  test('"hide baseline" drops the most common length and keeps the rest', () => {
    ctx.opts.hideBaseline.checked = true;
    ctx.opts.hideBaseline.onchange();
    assert.equal(ctx.visibleRows(), 2);
    ctx.opts.hideBaseline.checked = false;
    ctx.opts.hideBaseline.onchange();
    assert.equal(ctx.visibleRows(), 3);
  });

  test('a byte range keeps only the rows inside it', () => {
    ctx.opts.minLen.value = '1001';
    ctx.opts.maxLen.value = '1001';
    ctx.opts.btnFilterApply.onclick();
    assert.equal(ctx.visibleRows(), 1);
    ctx.opts.btnFilterReset.onclick();
    assert.equal(ctx.visibleRows(), 3);
  });

  test('reversed bounds are swapped rather than matching nothing', () => {
    ctx.opts.minLen.value = '5000';
    ctx.opts.maxLen.value = '1001';
    ctx.opts.btnFilterApply.onclick();
    assert.equal(ctx.visibleRows(), 2, '1001..5000 keeps two rows');
    ctx.opts.btnFilterReset.onclick();
  });

  test('reset clears the controls and reveals every row again', () => {
    ctx.opts.minLen.value = '9999';
    ctx.opts.hideBaseline.checked = true;
    ctx.opts.btnFilterApply.onclick();
    assert.equal(ctx.visibleRows(), 0);

    ctx.opts.btnFilterReset.onclick();
    assert.equal(ctx.visibleRows(), 3);
    assert.equal(ctx.opts.hideBaseline.checked, false);
    assert.equal(ctx.opts.minLen.value, '');
    assert.equal(ctx.opts.maxLen.value, '');
  });

  test('a handler invoked with an Event still updates the status line', () => {
    // An Event object is truthy; it must not be mistaken for applyLengthFilter's
    // internal "quiet" flag, which would suppress the status update.
    ctx.opts.hideBaseline.checked = true;
    ctx.opts.hideBaseline.onchange({ type: 'change' });
    assert.match(String(ctx.opts.status.textContent), /Showing/);
    ctx.opts.btnFilterReset.onclick();
  });
});

describe('Intruder size filter: survives the end of a run', () => {
  test('a filter set before the attack narrows the fresh rows and is reported', async () => {
    const ctx = setupIntruder();
    await runAttack(ctx);

    // Start a second run with a filter already in place.
    ctx.resetCallCount();
    ctx.opts.minLen.value = '5000';
    await runAttack(ctx);

    assert.equal(ctx.visibleRows(), 1, 'pre-set min filter narrows the fresh run');
    assert.match(String(ctx.opts.status.textContent), /after the size filter/);
  });
});
