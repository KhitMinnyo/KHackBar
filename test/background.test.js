'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const backgroundSource = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

function createBackgroundHarness() {
  let messageListener;
  let dynamicRules = [];
  let sessionRules = [];
  const addedRules = [];
  const storage = { capture_traffic_enabled: true, traffic_logs: [] };
  const emptyEvent = { addListener() {} };

  const chrome = {
    runtime: {
      id: 'test-extension-id',
      onInstalled: emptyEvent,
      onStartup: emptyEvent,
      onMessage: { addListener(listener) { messageListener = listener; } },
      getURL() { return 'chrome-extension://test-extension-id/'; },
      sendMessage(_message, callback) { if (callback) callback(); },
      lastError: null
    },
    sidePanel: { setPanelBehavior() { return Promise.resolve(); } },
    action: { onClicked: emptyEvent },
    contextMenus: { create() {}, onClicked: emptyEvent },
    scripting: { executeScript() { return Promise.resolve(); } },
    webRequest: {
      onBeforeRequest: emptyEvent,
      onSendHeaders: emptyEvent,
      onErrorOccurred: emptyEvent
    },
    tabs: { query(_query, callback) { setTimeout(() => callback([{ id: 7 }]), 0); } },
    storage: {
      local: {
        get(keys, callback) {
          setTimeout(() => {
            const result = {};
            for (const key of keys || Object.keys(storage)) {
              if (Object.prototype.hasOwnProperty.call(storage, key)) result[key] = storage[key];
            }
            callback(result);
          }, 0);
        },
        set(values, callback) {
          setTimeout(() => {
            Object.assign(storage, values);
            if (callback) callback();
          }, 0);
        }
      }
    },
    declarativeNetRequest: {
      getDynamicRules() { return Promise.resolve(dynamicRules.slice()); },
      updateDynamicRules({ removeRuleIds = [], addRules: additions = [] }) {
        return Promise.resolve().then(() => {
          dynamicRules = dynamicRules.filter((rule) => !removeRuleIds.includes(rule.id));
          additions.forEach((rule) => {
            dynamicRules.push(rule);
            addedRules.push(rule);
          });
        });
      },
      updateSessionRules({ removeRuleIds = [], addRules: additions = [] }) {
        return Promise.resolve().then(() => {
          sessionRules = sessionRules.filter((rule) => !removeRuleIds.includes(rule.id));
          additions.forEach((rule) => {
            sessionRules.push(rule);
            addedRules.push(rule);
          });
        });
      }
    }
  };

  const sandbox = {
    chrome,
    console,
    URL,
    AbortController,
    TextDecoder,
    Map,
    Promise,
    setTimeout,
    clearTimeout,
    fetch: async (url, init) => {
      if (init && init.credentials === 'include') {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (sessionRules.some((rule) => rule.id === 900001)) {
          throw new Error('A non-Intruder request received a temporary Intruder rule.');
        }
        return { status: 200, statusText: 'OK', text: async () => 'ok' };
      }
      const expectedCookie = new URL(url).pathname.endsWith('/first') ? 'sid=first' : 'sid=second';
      await new Promise((resolve) => setTimeout(resolve, 10));
        const activeRule = sessionRules.find((rule) => rule.id === 900001);
      const activeCookie = activeRule && activeRule.action.requestHeaders.find((header) => header.header === 'cookie');
      if (!activeCookie || activeCookie.value !== expectedCookie) {
        throw new Error('The temporary cookie rule changed while the request was in flight.');
      }
      return { status: 200, statusText: 'OK', text: async () => 'ok' };
    }
  };

  vm.runInNewContext(backgroundSource, sandbox, { filename: 'background.js' });

  function dispatch(message, sender) {
    return new Promise((resolve) => {
      const keepOpen = messageListener(message, sender || {}, resolve);
      if (!keepOpen) resolve(undefined);
    });
  }

  return { dispatch, dynamicRules: () => dynamicRules, sessionRules: () => sessionRules, addedRules, storage };
}

test('traffic log appends retain concurrent entries', async () => {
  const harness = createBackgroundHarness();
  const entries = Array.from({ length: 12 }, (_, index) => ({
    url: 'https://example.test/api/' + index,
    method: 'GET',
    timeStamp: index + 1
  }));

  await Promise.all(entries.map((entry) => harness.dispatch({
    type: 'captured_traffic_from_page',
    data: entry
  }, { tab: { id: 7 } })));
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 2000;
    const check = () => {
      if (harness.storage.traffic_logs.length === entries.length) return resolve();
      if (Date.now() >= deadline) return reject(new Error('Timed out waiting for traffic log writes.'));
      setTimeout(check, 10);
    };
    check();
  });

  assert.equal(harness.storage.traffic_logs.length, entries.length);
  assert.deepEqual(
    harness.storage.traffic_logs.map((entry) => entry.url).sort(),
    entries.map((entry) => entry.url).sort()
  );
});

test('Intruder temporary headers are exact-URL scoped and serialized', async () => {
  const harness = createBackgroundHarness();
  const firstUrl = 'https://example.test/api/first?x=1';
  const secondUrl = 'https://example.test/api/second?x=2';

  const firstRequest = harness.dispatch({
    type: 'fuzz_post_request',
    method: 'GET',
    url: firstUrl,
    cookie: 'sid=first',
    headers: { Authorization: 'Bearer test-token' }
  });
  await new Promise((resolve, reject) => {
    const deadline = Date.now() + 2000;
    const check = () => {
      if (harness.sessionRules().some((rule) => rule.id === 900001)) return resolve();
      if (Date.now() >= deadline) return reject(new Error('Timed out waiting for the temporary DNR rule.'));
      setTimeout(check, 5);
    };
    check();
  });
  const secondRequest = harness.dispatch({
    type: 'fuzz_post_request', method: 'GET', url: secondUrl, cookie: 'sid=second'
  });
  const unrelatedKhackBarRequest = harness.dispatch({
    type: 'api_request', method: 'GET', url: firstUrl
  });
  const responses = await Promise.all([firstRequest, secondRequest, unrelatedKhackBarRequest]);

  assert.deepEqual(responses.map((response) => response.success), [true, true, true]);
  const rules = harness.addedRules.filter((rule) => rule.id === 900001);
  assert.equal(rules.length, 2);
  assert.equal(rules[0].condition.initiatorDomains[0], 'test-extension-id');
  assert.deepEqual(Array.from(rules[0].condition.resourceTypes), ['xmlhttprequest']);
  assert.deepEqual(
    Array.from(rules[0].action.requestHeaders, (header) => header.header.toLowerCase()).sort(),
    ['authorization', 'cookie']
  );
  assert.equal(new RegExp(rules[0].condition.regexFilter).test(firstUrl), true);
  assert.equal(new RegExp(rules[0].condition.regexFilter).test(firstUrl + '&extra=1'), false);
  assert.equal(harness.sessionRules().some((rule) => rule.id === 900001), false);
});

test('clearing custom headers preserves the reserved Intruder rule', async () => {
  const harness = createBackgroundHarness();
  const retained = { id: 900001, condition: {}, action: {} };
  const removable = { id: 1001, condition: {}, action: {} };
  harness.dynamicRules().push(retained, removable);

  await harness.dispatch({ type: 'clear_headers' });

  assert.deepEqual(harness.dynamicRules().map((rule) => rule.id), [900001]);
});
