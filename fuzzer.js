// ============================================================
// fuzzer.js - Fuzzer module with AbortController, 300ms delay,
//             Stop button, and safe DOM operations
// ============================================================

// ---- Namespace ----
window.KHackBar = window.KHackBar || {};
window.KHackBar.Fuzzer = window.KHackBar.Fuzzer || {};

// ---- Dependency guard ----
if (!window.KHackBar.UI) {
  console.error("KHackBar.Fuzzer: KHackBar.UI module missing — cannot proceed");
}
if (!window.KHackBar.Scope) {
  console.error("KHackBar.Fuzzer: KHackBar.Scope module missing — scope checks will fail");
}

/**
 * Initialize the fuzzer module.
 * @param {Object} opts - Configuration object
 * @param {HTMLElement} opts.fuzzerUrl - The fuzzer URL input element
 * @param {HTMLElement} opts.fuzzerPayloads - The payloads textarea element
 * @param {HTMLElement} opts.fuzzerResults - The results container element
 * @param {HTMLElement} opts.btnFuzzerStart - Start button element
 * @param {HTMLElement} opts.btnFuzzerStop - Stop button element
 * @param {HTMLElement} opts.btnFuzzerClear - Clear button element
 * @param {HTMLElement} [opts.fuzzerPreset] - Preset <select> element
 * @param {HTMLElement} [opts.btnFuzzerLoadPreset] - Load preset button element
 * @param {HTMLElement} opts.status - Status text element
 * @param {function} opts.logAudit - Audit logging function (action, target, details)
 */
window.KHackBar.Fuzzer.init = function (opts) {
  var fuzzerUrl = opts.fuzzerUrl;
  var fuzzerPayloads = opts.fuzzerPayloads;
  var fuzzerResults = opts.fuzzerResults;
  var btnFuzzerStart = opts.btnFuzzerStart;
  var btnFuzzerStop = opts.btnFuzzerStop;
  var btnFuzzerClear = opts.btnFuzzerClear;
  var fuzzerPreset = opts.fuzzerPreset;
  var btnFuzzerLoadPreset = opts.btnFuzzerLoadPreset;
  var status = opts.status;
  var logAudit = opts.logAudit || function () {};

  if (!fuzzerUrl || !fuzzerPayloads || !fuzzerResults || !btnFuzzerStart) return;

  // ---- Default payload presets (directory fuzzing, SQLi, XSS, etc.) ----
  // Lets the user load a ready-made wordlist instead of typing/pasting
  // payloads by hand every time.
  if (fuzzerPreset && btnFuzzerLoadPreset && window.KHackBar.Payloads && window.KHackBar.Payloads.fuzzerPresets) {
    window.KHackBar.Payloads.fuzzerPresets.forEach(function (preset) {
      var opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.label + ' (' + preset.list.length + ')';
      fuzzerPreset.appendChild(opt);
    });

    btnFuzzerLoadPreset.onclick = function () {
      var presetId = fuzzerPreset.value;
      if (!presetId) {
        window.KHackBar.UI.setText(status, '[!] Choose a preset first.');
        return;
      }
      var preset = window.KHackBar.Payloads.fuzzerPresets.filter(function (p) { return p.id === presetId; })[0];
      if (!preset) return;

      fuzzerPayloads.value = preset.list.join('\n');
      window.KHackBar.UI.setText(status, '[+] Loaded ' + preset.list.length + ' payloads: ' + preset.label + ' (replaced previous content).');
      logAudit('fuzzer_load_preset', presetId, 'Loaded ' + preset.list.length + ' payloads (' + preset.label + ')');
    };
  }

  var fuzzerAbortController = null;
  var fuzzerStopped = false;

  // Fuzz requests are sent via the background service worker rather than
  // fetch() directly from this page. A fetch() called here is subject to
  // this page's own CORS handling and silently fails against most
  // cross-origin targets; the background worker can use the extension's
  // host_permissions to fetch any origin reliably (the same reason
  // execute_post in background.js already worked this way).
  function sendFuzzRequest(url, timeoutMs) {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage({ type: 'fuzz_request', url: url, timeout: timeoutMs }, function (response) {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { success: false, error: 'No response from background worker.' });
      });
    });
  }

  // Accept both the bracketed "[FUZZ]" marker (HackBar-style) and a bare
  // "FUZZ" marker (ffuf-style, case-insensitive) — many users coming from
  // other fuzzing tools type the URL as ".../id=FUZZ" with no brackets and
  // were getting rejected even though that's a perfectly standard
  // convention. Returns the exact substring to replace, or null if no
  // marker is present at all.
  function findFuzzMarker(url) {
    if (url.indexOf('[FUZZ]') !== -1) return '[FUZZ]';
    var match = url.match(/FUZZ/i);
    return match ? match[0] : null;
  }

  // ---- Start Fuzzing ----
  btnFuzzerStart.onclick = async function () {
    var baseUrl = fuzzerUrl.value.trim();
    var payloadText = fuzzerPayloads.value.trim();

    if (!baseUrl) {
      window.KHackBar.UI.setText(status, '[!] Please enter a target URL with a FUZZ marker.');
      return;
    }
    if (!payloadText) {
      window.KHackBar.UI.setText(status, '[!] Please enter payloads (one per line).');
      return;
    }
    if (!findFuzzMarker(baseUrl)) {
      window.KHackBar.UI.setText(status, '[!] URL must contain a FUZZ marker, e.g. .../page?id=FUZZ or .../page?id=[FUZZ].');
      return;
    }

    // Check scope
    window.KHackBar.Scope.getSavedScope(function (scopePattern) {
      var scopeCheck = window.KHackBar.Scope.checkScope(baseUrl, scopePattern);
      if (!scopeCheck.allowed) {
        window.KHackBar.UI.setText(status, '[!] ' + scopeCheck.reason);
        return;
      }

      // Proceed with fuzzing
      doFuzz(baseUrl, payloadText);
    });
  };

  async function doFuzz(baseUrl, payloadText) {
    var payloads = payloadText.split('\n').map(function (p) { return p.trim(); }).filter(function (p) { return p.length > 0; });

    if (payloads.length === 0) {
      window.KHackBar.UI.setText(status, '[!] No valid payloads found.');
      return;
    }

    var marker = findFuzzMarker(baseUrl);
    if (!marker) {
      // Already validated before doFuzz was called, but guard here too
      // in case baseUrl is ever passed in some other way in the future.
      window.KHackBar.UI.setText(status, '[!] URL must contain a FUZZ marker.');
      return;
    }

    fuzzerStopped = false;

    // Create new AbortController for this fuzz run
    fuzzerAbortController = new AbortController();
    var signal = fuzzerAbortController.signal;

    // Disable start button, enable stop button
    btnFuzzerStart.disabled = true;
    btnFuzzerStart.style.opacity = '0.5';
    btnFuzzerStart.style.cursor = 'not-allowed';
    if (btnFuzzerStop) {
      btnFuzzerStop.disabled = false;
      btnFuzzerStop.style.opacity = '1';
      btnFuzzerStop.style.cursor = 'pointer';
    }

    window.KHackBar.UI.setText(status, '[+] Fuzzing started (' + payloads.length + ' payloads)...');
    logAudit('fuzzer_start', baseUrl, 'Fuzzing with ' + payloads.length + ' payloads');

    // Clear previous results safely
    while (fuzzerResults.firstChild) {
      fuzzerResults.removeChild(fuzzerResults.firstChild);
    }

    for (var i = 0; i < payloads.length; i++) {
      if (fuzzerStopped) break;
      if (signal.aborted) break;

      var payload = payloads[i];
      var fuzzedUrl = baseUrl.replace(marker, encodeURIComponent(payload));

      var resultDiv = document.createElement('div');
      resultDiv.style.padding = '3px';
      resultDiv.style.borderBottom = '1px solid #3f3f3f';

      var labelSpan = document.createElement('span');
      labelSpan.style.color = '#6b7280';
      labelSpan.textContent = '#' + (i + 1) + ' ';

      var urlSpan = document.createElement('span');
      urlSpan.style.color = '#ef4444';
      urlSpan.textContent = fuzzedUrl;

      var statusSpan = document.createElement('span');

      resultDiv.appendChild(labelSpan);
      resultDiv.appendChild(urlSpan);
      resultDiv.appendChild(statusSpan);
      fuzzerResults.appendChild(resultDiv);

      try {
        var response = await sendFuzzRequest(fuzzedUrl, window.KHackBar.Config.REQUEST_TIMEOUT);
        if (response && response.success) {
          statusSpan.textContent = ' [' + response.status + ' ' + response.statusText + ' | ' + response.length + ' bytes]';
          statusSpan.style.color = (response.status >= 200 && response.status < 400) ? '#22c55e' : '#ef4444';
        } else if (response && response.aborted) {
          statusSpan.textContent = ' [Timeout]';
          statusSpan.style.color = '#f59e0b';
        } else {
          statusSpan.textContent = ' [Error: ' + (response && response.error ? response.error : 'Unknown error') + ']';
          statusSpan.style.color = '#ef4444';
        }
      } catch (err) {
        statusSpan.textContent = ' [Error: ' + err.message + ']';
        statusSpan.style.color = '#ef4444';
      }

      fuzzerResults.scrollTop = fuzzerResults.scrollHeight;

      // Delay between requests (unless stopped)
      if (!fuzzerStopped && !signal.aborted) {
        await new Promise(function (r) { return setTimeout(r, window.KHackBar.Config.FUZZ_DELAY); });
      }
    }

    // Re-enable start button, disable stop button
    btnFuzzerStart.disabled = false;
    btnFuzzerStart.style.opacity = '1';
    btnFuzzerStart.style.cursor = 'pointer';
    if (btnFuzzerStop) {
      btnFuzzerStop.disabled = true;
      btnFuzzerStop.style.opacity = '0.5';
      btnFuzzerStop.style.cursor = 'not-allowed';
    }

    if (!fuzzerStopped && !signal.aborted) {
      window.KHackBar.UI.setText(status, '[+] Fuzzing completed.');
      logAudit('fuzzer_completed', baseUrl, 'Fuzzing completed with ' + payloads.length + ' payloads');
    }
  }

  // ---- Stop Fuzzing ----
  if (btnFuzzerStop) {
    btnFuzzerStop.onclick = function () {
      fuzzerStopped = true;
      if (fuzzerAbortController) {
        fuzzerAbortController.abort();
      }
      window.KHackBar.UI.setText(status, '[!] Stopping fuzzer...');
    };
  }

  // ---- Clear Results ----
  if (btnFuzzerClear && fuzzerResults) {
    btnFuzzerClear.onclick = function () {
      while (fuzzerResults.firstChild) {
        fuzzerResults.removeChild(fuzzerResults.firstChild);
      }
      window.KHackBar.UI.setText(status, '[+] Results cleared.');
    };
  }
};

// ============================================================
// Intruder engine — Burp-style Sniper & Cluster Bomb.
//
// Position markers use the Burp syntax §value§: wrap an injection point
// with a pair of section signs, e.g.  user=§admin§&pass=§secret§.
// The text between the markers is the "base" value (used verbatim for
// positions that aren't being fuzzed in Sniper mode).
//
//   Sniper       : one payload set. Each position is fuzzed one at a time
//                  while the others keep their base value.
//                  total requests = positions × payloads
//   Cluster Bomb : one payload set per position. Every combination is
//                  tried (cartesian product).
//                  total requests = len(set1) × len(set2) × ...
// ============================================================

// ---- §value§ marker parsing ----
// Hoisted out of initIntruder's closure (rather than defined inside it) so
// it's a pure, standalone-testable unit: string in -> {template, bases} out,
// template + values -> string out — no DOM, no chrome.* APIs involved.
// initIntruder below calls these exact same functions (JS closures resolve
// them from this enclosing scope); they're also exposed on the namespace so
// tests can exercise them directly without going through the UI.
var MARKER = '§';   // Burp-style position marker
var TOK_A = '', TOK_B = ''; // private-use placeholder delimiters

// startIdx lets URL / body / Cookie header share one continuous position
// index space, so a single payload vector can drive all three at once.
function parseMarked(text, startIdx) {
  var bases = [];
  var out = '';
  var i = 0, idx = startIdx;
  while (i < text.length) {
    if (text.charAt(i) === MARKER) {
      var end = text.indexOf(MARKER, i + 1);
      if (end === -1) { out += text.slice(i); break; } // unmatched → literal
      bases.push(text.slice(i + 1, end));
      out += TOK_A + idx + TOK_B;
      idx++;
      i = end + 1;
    } else {
      out += text.charAt(i);
      i++;
    }
  }
  return { template: out, bases: bases, next: idx };
}

function fillTemplate(template, rendered) {
  var re = new RegExp(TOK_A + '(\\d+)' + TOK_B, 'g');
  return template.replace(re, function (_, n) {
    var v = rendered[parseInt(n, 10)];
    return v == null ? '' : v;
  });
}

window.KHackBar.Fuzzer.MARKER = MARKER;
window.KHackBar.Fuzzer.parseMarked = parseMarked;
window.KHackBar.Fuzzer.fillTemplate = fillTemplate;

// ---- Response-size filter predicate ----
// Pure, DOM-free decision function used by the Intruder result list: given a
// response length (bytes) and a filter object { min, max, hideBaseline,
// baseline }, should this row be shown? Records with an unknown length
// (errored or timed-out requests) are always kept, so a size filter never
// silently hides a failure. Hoisted out here so it is unit-testable without
// a DOM, exactly like parseMarked/fillTemplate.
function passesLengthFilter(length, filter) {
  filter = filter || {};
  if (length == null) return true;
  if (filter.hideBaseline && filter.baseline != null && length === filter.baseline) return false;
  if (filter.min != null && length < filter.min) return false;
  if (filter.max != null && length > filter.max) return false;
  return true;
}
window.KHackBar.Fuzzer.passesLengthFilter = passesLengthFilter;

window.KHackBar.Fuzzer.initIntruder = function (opts) {
  var attackTypeEl = opts.attackType;      // <select> sniper | cluster
  var methodEl     = opts.method;          // <select> GET | POST
  var urlEl        = opts.url;             // URL input (may contain §§)
  var ctypeEl      = opts.contentType;     // <select> content-type
  var bodyEl       = opts.body;            // request body textarea (§§)
  var cookieEl     = opts.cookie;          // Cookie header textarea (§§)
  var requestHeadersEl = opts.requestHeaders; // additional request headers
  var btnDetectRequest = opts.btnDetectRequest; // detect browser cookies and captured headers
  var btnLoadCapture = opts.btnLoadCapture; // pull last auto-captured POST
  var captureEl    = opts.capture;         // in-Intruder Auto-capture toggle
  var urlencodeEl  = opts.urlencode;       // checkbox: URL-encode payloads
  var threadsEl    = opts.threads;         // concurrency (parallel requests)
  var delayEl      = opts.delay;           // optional per-request delay (ms)
  var btnCsrf      = opts.btnCsrf;         // Generate CSRF PoC
  var csrfWrap     = opts.csrfWrap;        // output container
  var csrfOutput   = opts.csrfOutput;      // output textarea
  var btnCsrfCopy  = opts.btnCsrfCopy;
  var btnCsrfDownload = opts.btnCsrfDownload;
  var btnCsrfOpen  = opts.btnCsrfOpen;
  var setsWrap     = opts.payloadSetsWrap; // container div for payload textareas
  var btnDetect    = opts.btnDetect;
  var btnAddPos    = opts.btnAddPos;       // "Add §" — wrap selection in §§
  var btnClearPos  = opts.btnClearPos;     // strip all § markers
  var btnStart     = opts.btnStart;
  var btnStop      = opts.btnStop;
  var btnClear     = opts.btnClear;
  var results      = opts.results;
  var summaryEl    = opts.summary;         // outlier summary line
  var btnSortLen   = opts.btnSortLen;
  var btnSortStatus = opts.btnSortStatus;
  var btnSortIdx   = opts.btnSortIdx;
  var btnSortGroup = opts.btnSortGroup;
  // Response-size filter controls (hide rows by byte range / baseline size).
  var minLenEl       = opts.minLen;
  var maxLenEl       = opts.maxLen;
  var btnFilterApply = opts.btnFilterApply;
  var btnFilterReset = opts.btnFilterReset;
  var hideBaselineEl = opts.hideBaseline;
  var status       = opts.status;
  var logAudit     = opts.logAudit || function () {};

  // Per-run result records, used for outlier highlighting and re-sorting.
  var records = []; // { idx, label, status, length, row, markSpan }
  // Most common response length (the "baseline") of the current run. Used by
  // the "Hide baseline size" filter; null until a run produces responses.
  var baselineLen = null;

  if (!attackTypeEl || !urlEl || !bodyEl || !btnStart || !setsWrap) return;

  var MAX_REQUESTS = 200000; // safety cap to avoid runaway combinatorial blasts (raised to allow rockyou.txt-scale wordlists)
  // MARKER, TOK_A/TOK_B, parseMarked() and fillTemplate() now live above,
  // outside this closure (see the comment there) - resolved here via normal
  // JS closure scoping, same behavior as before.

  var payloadInputs = []; // textareas currently rendered in setsWrap
  var abortController = null;
  var stopped = false;

  // Track which markable field (URL or body) the user touched last, so the
  // "Add § position" button wraps the selection in the right place.
  var lastFocused = bodyEl;
  urlEl.addEventListener('focus', function () { lastFocused = urlEl; });
  bodyEl.addEventListener('focus', function () { lastFocused = bodyEl; });
  if (cookieEl) cookieEl.addEventListener('focus', function () { lastFocused = cookieEl; });

  // Combine URL positions (always), body positions (POST only) and Cookie
  // positions (whenever a Cookie header is supplied) into one shared index
  // space, so a single payload vector can drive all three at once.
  function parseAll() {
    var method = (methodEl && methodEl.value ? methodEl.value : 'POST').toUpperCase();
    var u = parseMarked(urlEl.value, 0);
    var bases = u.bases.slice();
    var next = u.next;

    var bodyParsed = { template: bodyEl.value, bases: [], next: next };
    if (method !== 'GET' && method !== 'HEAD') {
      bodyParsed = parseMarked(bodyEl.value, next);
      bases = bases.concat(bodyParsed.bases);
      next = bodyParsed.next;
    }

    var cookieRaw = cookieEl ? cookieEl.value : '';
    var cookieParsed = { template: cookieRaw, bases: [], next: next };
    if (cookieRaw.trim()) {
      cookieParsed = parseMarked(cookieRaw, next);
      bases = bases.concat(cookieParsed.bases);
      next = cookieParsed.next;
    }

    return {
      method: method,
      urlTemplate: u.template,
      bodyTemplate: bodyParsed.template,
      cookieTemplate: cookieParsed.template,
      bases: bases,
      count: bases.length
    };
  }

  function encPayload(p) {
    return (urlencodeEl && urlencodeEl.checked) ? encodeURIComponent(p) : p;
  }

  function clearChildren(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  // Build a "-- load wordlist --" dropdown + Load button that fills the
  // given textarea from KHackBar.Payloads.fuzzerPresets (same presets the
  // simple Fuzzer offers). Returns null if no presets are available.
  function makePresetRow(targetTa) {
    var presets = (window.KHackBar.Payloads && window.KHackBar.Payloads.fuzzerPresets) || [];
    if (!presets.length) return null;
    var row = document.createElement('div');
    row.style.cssText = 'display:flex; gap:4px; width:100%; margin-bottom:4px;';
    var sel = document.createElement('select');
    sel.className = 'content-type-select';
    sel.style.flex = '1';
    var def = document.createElement('option');
    def.value = ''; def.textContent = '-- load wordlist --';
    sel.appendChild(def);
    presets.forEach(function (p) {
      var o = document.createElement('option');
      o.value = p.id; o.textContent = p.label + ' (' + p.list.length + ')';
      sel.appendChild(o);
    });
    var btn = document.createElement('button');
    btn.className = 'action-btn';
    btn.style.cssText = 'font-size:10px; flex:0 0 auto;';
    btn.textContent = 'Load';
    btn.onclick = function () {
      var pid = sel.value;
      if (!pid) { window.KHackBar.UI.setText(status, '[!] Choose a wordlist first.'); return; }
      var pr = presets.filter(function (x) { return x.id === pid; })[0];
      if (!pr) return;
      targetTa.value = pr.list.join('\n');
      window.KHackBar.UI.setText(status, '[+] Loaded ' + pr.list.length + ' payloads: ' + pr.label);
      logAudit('intruder_load_preset', pid, 'Loaded ' + pr.list.length + ' payloads (' + pr.label + ')');
    };
    row.appendChild(sel);
    row.appendChild(btn);
    return row;
  }

  // ---- Numbers payload generator (Burp-style "Numbers" payload type) ----
  // Adds a From / To / Step row above a payload textarea. "Generate" fills the
  // textarea with the numeric sequence, one per line, which then flows through
  // the normal linesOf() → buildVectors() pipeline unchanged. Supports counting
  // down (from > to) and decimal steps; capped so a huge range can't blow up.
  function makeNumbersRow(targetTa) {
    var row = document.createElement('div');
    row.style.cssText = 'display:flex; gap:4px; width:100%; margin-bottom:4px; align-items:center; flex-wrap:wrap;';

    function numInput(ph, val, w) {
      var inp = document.createElement('input');
      inp.type = 'text';
      inp.placeholder = ph;
      inp.value = val;
      inp.className = 'content-type-select';
      inp.style.cssText = 'flex:0 0 ' + w + '; width:' + w + '; text-align:center; font-size:11px; padding:3px;';
      return inp;
    }

    var lbl = document.createElement('span');
    lbl.style.cssText = 'font-size:10px; color:#22c55e;';
    lbl.textContent = 'Numbers:';
    var fromInp = numInput('from', '1', '54px');
    var toEl    = document.createElement('span');
    toEl.style.cssText = 'font-size:10px; color:#6b7280;'; toEl.textContent = '→';
    var toInp   = numInput('to', '255', '54px');
    var stepLbl = document.createElement('span');
    stepLbl.style.cssText = 'font-size:10px; color:#6b7280;'; stepLbl.textContent = 'step';
    var stepInp = numInput('step', '1', '46px');

    var btn = document.createElement('button');
    btn.className = 'action-btn';
    btn.style.cssText = 'font-size:10px; flex:0 0 auto;';
    btn.textContent = 'Generate';
    btn.onclick = function () {
      var from = parseFloat(fromInp.value);
      var to   = parseFloat(toInp.value);
      var step = Math.abs(parseFloat(stepInp.value));
      if (isNaN(from) || isNaN(to)) { window.KHackBar.UI.setText(status, '[!] From/To must be numbers.'); return; }
      if (isNaN(step) || step === 0) step = 1;

      var out = [];
      var CAP = 10000; // guard against runaway ranges
      // Decide decimals from the step so 0.5 steps print as 1.5, not 1.5000001.
      var dec = (String(stepInp.value).split('.')[1] || '').length;
      function fmt(n) { return dec ? n.toFixed(dec) : String(Math.round(n)); }
      if (from <= to) {
        for (var v = from; v <= to + 1e-9 && out.length < CAP; v += step) out.push(fmt(v));
      } else {
        for (var d = from; d >= to - 1e-9 && out.length < CAP; d -= step) out.push(fmt(d));
      }
      if (out.length >= CAP) {
        window.KHackBar.UI.setText(status, '[!] Range capped at ' + CAP + ' numbers — narrow the range or raise the step.');
      } else {
        window.KHackBar.UI.setText(status, '[+] Generated ' + out.length + ' numbers (' + fmt(from) + '..' + fmt(to) + ', step ' + step + ').');
      }
      targetTa.value = out.join('\n');
      logAudit('intruder_numbers', fmt(from) + '..' + fmt(to), 'step ' + step + ' → ' + out.length + ' payloads');
    };

    row.appendChild(lbl);
    row.appendChild(fromInp);
    row.appendChild(toEl);
    row.appendChild(toInp);
    row.appendChild(stepLbl);
    row.appendChild(stepInp);
    row.appendChild(btn);
    return row;
  }

  // ---- Load a wordlist file from disk into a payload textarea ----
  // Burp-style "Load ... from file": pick any text file (rockyou-style word
  // lists, SecLists, custom payloads) and drop each line into the payload set.
  // Reads client-side via FileReader — nothing is uploaded anywhere. Large
  // files are capped so the UI stays responsive.
  function makeFileRow(targetTa) {
    var row = document.createElement('div');
    row.style.cssText = 'display:flex; gap:4px; width:100%; margin-bottom:4px; align-items:center;';

    var input = document.createElement('input');
    input.type = 'file';
    // Common wordlist extensions plus any text file.
    input.accept = '.txt,.lst,.list,.dic,.dict,.wordlist,.csv,text/plain';
    input.style.display = 'none';

    var btn = document.createElement('button');
    btn.className = 'action-btn';
    btn.style.cssText = 'font-size:10px; flex:0 0 auto;';
    btn.textContent = '📁 Load file';
    btn.onclick = function () { input.click(); };

    var nameLbl = document.createElement('span');
    nameLbl.style.cssText = 'font-size:10px; color:#6b7280; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1;';
    nameLbl.textContent = 'no file — pick a wordlist (one payload per line)';

    // Empty the payload textarea so a pasted/loaded list can be replaced without
    // hand-deleting it — keeps positions, URL and body untouched.
    var clearBtn = document.createElement('button');
    clearBtn.className = 'action-btn';
    clearBtn.style.cssText = 'font-size:10px; flex:0 0 auto;';
    clearBtn.textContent = '✕ Clear list';
    clearBtn.title = 'Clear this payload box (positions and request are kept)';
    clearBtn.onclick = function () {
      targetTa.value = '';
      if (input) input.value = '';
      nameLbl.textContent = 'no file — pick a wordlist (one payload per line)';
      nameLbl.style.color = '#6b7280';
      targetTa.focus();
      window.KHackBar.UI.setText(status, '[+] Payload list cleared.');
    };

    input.onchange = function () {
      var file = input.files && input.files[0];
      if (!file) return;
      var MAX_BYTES = 200 * 1024 * 1024;  // 200 MB read cap (covers rockyou.txt-scale wordlists)
      var MAX_LINES = 200000;             // keep the textarea/engine sane
      if (file.size > MAX_BYTES) {
        window.KHackBar.UI.setText(status, '[!] File too large (' + Math.round(file.size / 1048576) + ' MB). Cap is 200 MB — split the wordlist.');
        return;
      }
      var reader = new FileReader();
      reader.onerror = function () {
        window.KHackBar.UI.setText(status, '[!] Could not read "' + file.name + '".');
      };
      reader.onload = function (e) {
        var text = String(e.target.result || '');
        // Normalize newlines, drop blank lines and a UTF-8 BOM, trim CRs.
        var lines = text.replace(/^﻿/, '').split(/\r\n|\r|\n/)
          .map(function (s) { return s.replace(/\s+$/, ''); })
          .filter(function (s) { return s.length > 0; });
        var truncated = false;
        if (lines.length > MAX_LINES) { lines = lines.slice(0, MAX_LINES); truncated = true; }
        targetTa.value = lines.join('\n');
        nameLbl.textContent = file.name + ' — ' + lines.length + ' payloads' + (truncated ? ' (capped)' : '');
        nameLbl.style.color = '#22c55e';
        window.KHackBar.UI.setText(status, '[+] Loaded ' + lines.length + ' payloads from "' + file.name + '"' + (truncated ? ' (capped at ' + MAX_LINES + ' lines).' : '.'));
        logAudit('intruder_load_file', file.name, lines.length + ' payloads' + (truncated ? ' (capped)' : ''));
      };
      reader.readAsText(file);
    };

    row.appendChild(btn);
    row.appendChild(nameLbl);
    row.appendChild(clearBtn);
    row.appendChild(input);
    return row;
  }

  // ---- Detect positions and render the payload-set textareas ----
  function renderPayloadSets() {
    var parsed = parseAll();
    payloadInputs = [];
    clearChildren(setsWrap);

    if (parsed.count === 0) {
      var warn = document.createElement('div');
      warn.style.cssText = 'font-size:10px; color:#f59e0b;';
      warn.textContent = '[!] No positions found. Wrap injection points with §value§ (e.g. user=§admin§).';
      setsWrap.appendChild(warn);
      window.KHackBar.UI.setText(status, '[!] No §§ positions detected.');
      return;
    }

    var attack = attackTypeEl.value;
    var boxStyle = 'width:100%; height:84px; background:#0a0a0a; color:#ef4444; border:1px solid #3f3f3f; padding:7px; border-radius:4px; font-size:14px; line-height:1.5; outline:none; font-family:inherit; resize:vertical; margin-bottom:6px;';
    var lblStyle = 'width:100%; margin:4px 0; font-size:10px; color:#ef4444;';

    if (attack === 'sniper') {
      var lbl = document.createElement('div');
      lbl.style.cssText = lblStyle;
      lbl.textContent = 'Payload set — used for all ' + parsed.count + ' position(s), one per line:';
      var ta = document.createElement('textarea');
      ta.style.cssText = boxStyle;
      ta.placeholder = "' OR 1=1-- -\n<script>alert(1)</script>\n../../etc/passwd";
      setsWrap.appendChild(lbl);
      var snipeRow = makePresetRow(ta);
      if (snipeRow) setsWrap.appendChild(snipeRow);
      setsWrap.appendChild(makeFileRow(ta));
      setsWrap.appendChild(makeNumbersRow(ta));
      setsWrap.appendChild(ta);
      payloadInputs.push(ta);
    } else { // cluster bomb — one set per position
      for (var k = 0; k < parsed.count; k++) {
        var l = document.createElement('div');
        l.style.cssText = lblStyle;
        l.textContent = 'Position ' + (k + 1) + ' (base: "' + parsed.bases[k] + '") — payloads, one per line:';
        var t = document.createElement('textarea');
        t.style.cssText = boxStyle;
        t.placeholder = 'payload-a\npayload-b';
        setsWrap.appendChild(l);
        var clusterRow = makePresetRow(t);
        if (clusterRow) setsWrap.appendChild(clusterRow);
        setsWrap.appendChild(makeFileRow(t));
        setsWrap.appendChild(makeNumbersRow(t));
        setsWrap.appendChild(t);
        payloadInputs.push(t);
      }
    }
    window.KHackBar.UI.setText(status, '[+] Detected ' + parsed.count + ' position(s) — ' + (attack === 'sniper' ? 'Sniper' : 'Cluster Bomb') + ' mode.');
  }

  function linesOf(textarea) {
    return textarea.value.split('\n')
      .map(function (s) { return s.trim(); })
      .filter(function (s) { return s.length > 0; });
  }

  // ---- Build the full list of request "value vectors" ----
  // Each vector is { rendered: [...], label: 'desc' } — rendered[k] is the
  // final (encoded/base) string to drop into position k.
  function buildVectors(parsed, attack) {
    var vectors = [];
    if (attack === 'sniper') {
      var list = linesOf(payloadInputs[0]);
      if (list.length === 0) return { error: 'Enter at least one payload.' };
      for (var pos = 0; pos < parsed.count; pos++) {
        for (var pi = 0; pi < list.length; pi++) {
          var rendered = parsed.bases.slice(); // others stay at base value
          rendered[pos] = encPayload(list[pi]);
          vectors.push({ rendered: rendered, label: 'pos#' + (pos + 1) + ' = ' + list[pi] });
        }
      }
      return { vectors: vectors };
    }

    // cluster bomb — cartesian product
    if (payloadInputs.length !== parsed.count) {
      return { error: 'Position count changed. Click "Detect positions" again.' };
    }
    var lists = [];
    for (var i = 0; i < payloadInputs.length; i++) {
      var li = linesOf(payloadInputs[i]);
      if (li.length === 0) return { error: 'Position ' + (i + 1) + ' has no payloads.' };
      lists.push(li);
    }
    var total = lists.reduce(function (a, l) { return a * l.length; }, 1);
    if (total > MAX_REQUESTS) return { error: 'Too many combinations (' + total + '). Cap is ' + MAX_REQUESTS + '.', tooMany: true };

    var indices = lists.map(function () { return 0; });
    for (var c = 0; c < total; c++) {
      var rendered2 = [];
      var labelParts = [];
      for (var j = 0; j < lists.length; j++) {
        var val = lists[j][indices[j]];
        rendered2.push(encPayload(val));
        labelParts.push(val);
      }
      vectors.push({ rendered: rendered2, label: labelParts.join(' | ') });
      // increment odometer
      for (var d = lists.length - 1; d >= 0; d--) {
        indices[d]++;
        if (indices[d] < lists[d].length) break;
        indices[d] = 0;
      }
    }
    return { vectors: vectors };
  }

  function sendReq(method, url, contentType, data, cookie, headers) {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage({
        type: 'fuzz_post_request',
        method: method,
        url: url,
        contentType: contentType,
        data: data,
        cookie: cookie || '',
        headers: headers || {},
        timeout: window.KHackBar.Config.REQUEST_TIMEOUT
      }, function (response) {
        if (chrome.runtime.lastError) {
          resolve({ success: false, error: chrome.runtime.lastError.message });
          return;
        }
        resolve(response || { success: false, error: 'No response from background worker.' });
      });
    });
  }

  function setRunning(running) {
    btnStart.disabled = running;
    btnStart.style.opacity = running ? '0.5' : '1';
    btnStart.style.cursor = running ? 'not-allowed' : 'pointer';
    if (btnStop) {
      btnStop.disabled = !running;
      btnStop.style.opacity = running ? '1' : '0.5';
      btnStop.style.cursor = running ? 'pointer' : 'not-allowed';
    }
  }

  // ---- Run the attack ----
  async function run() {
    var parsed = parseAll();
    if (parsed.count === 0) {
      window.KHackBar.UI.setText(status, '[!] No §§ positions. Add markers then click Detect positions.');
      return;
    }
    if (payloadInputs.length === 0) {
      window.KHackBar.UI.setText(status, '[!] Click "Detect positions" first, then fill the payload sets.');
      return;
    }

    var attack = attackTypeEl.value;
    var built = buildVectors(parsed, attack);
    if (built.error) {
      window.KHackBar.UI.setText(status, '[!] ' + built.error);
      return;
    }
    var vectors = built.vectors;
    if (vectors.length > MAX_REQUESTS) {
      window.KHackBar.UI.setText(status, '[!] ' + vectors.length + ' requests exceeds the ' + MAX_REQUESTS + ' cap. Narrow your payloads.');
      return;
    }

    var probeUrl = fillTemplate(parsed.urlTemplate, parsed.bases);

    window.KHackBar.Scope.getSavedScope(function (scopePattern) {
      var scopeCheck = window.KHackBar.Scope.checkScope(probeUrl, scopePattern);
      if (!scopeCheck.allowed) {
        window.KHackBar.UI.setText(status, '[!] ' + scopeCheck.reason);
        return;
      }
      doRun(parsed, attack, vectors);
    });
  }

  async function doRun(parsed, attack, vectors) {
    stopped = false;
    abortController = new AbortController();
    var signal = abortController.signal;
    setRunning(true);
    clearChildren(results);
    records = [];
    // Reset the baseline for the new run: until highlightOutliers() recomputes
    // it at completion, there is no meaningful "most common length", and a value
    // left over from the previous run would make "Hide baseline size" hide the
    // wrong responses if the user applies the filter while this run is going.
    baselineLen = null;
    if (summaryEl) window.KHackBar.UI.setText(summaryEl, '');

    var contentType = ctypeEl && ctypeEl.value ? ctypeEl.value : 'application/x-www-form-urlencoded';
    var modeName = attack === 'sniper' ? 'Sniper' : 'Cluster Bomb';

    // ---- Speed controls: concurrent workers + optional per-request delay ----
    // This is what closes the gap with Burp: instead of one-at-a-time with a
    // fixed 300ms pause, run up to N requests in flight at once.
    var hasCookie = !!(parsed.cookieTemplate && parsed.cookieTemplate.trim());
    var requestHeaders = {};
    if (requestHeadersEl) {
      requestHeadersEl.value.split(/\r?\n/).forEach(function (line) {
        var separator = line.indexOf(':');
        if (separator <= 0) return;
        var name = line.slice(0, separator).trim();
        var value = line.slice(separator + 1).trim();
        if (name) requestHeaders[name] = value;
      });
    }
    var hasTemporaryHeaders = hasCookie || Object.keys(requestHeaders).length > 0;
    var concurrency = clampInt(threadsEl && threadsEl.value, 10, 1, 50);
    // Temporary headers use one shared declarativeNetRequest rule, so keep
    // requests sequential when cookies or extra headers are in play.
    if (hasTemporaryHeaders) concurrency = 1;
    var delay = clampInt(delayEl && delayEl.value, 0, 0, 60000);

    window.KHackBar.UI.setText(status, '[+] ' + modeName + ' started — ' + vectors.length +
      ' request(s), ' + concurrency + ' thread(s)' + (hasTemporaryHeaders ? ' (temporary headers → sequential)' : '') +
      (delay ? ', ' + delay + 'ms delay' : '') + '...');
    logAudit('intruder_start', probeUrlFor(parsed), modeName + ': ' + vectors.length + ' requests, conc=' + concurrency);

    // Pre-create rows + records in request order so display order is stable no
    // matter which worker finishes first; workers fill them in place.
    for (var i = 0; i < vectors.length; i++) {
      var row = document.createElement('div');
      row.style.cssText = 'padding:3px; border-bottom:1px solid #3f3f3f;';
      var idxSpan = document.createElement('span');
      idxSpan.style.color = '#6b7280';
      idxSpan.textContent = '#' + (i + 1) + ' ';
      var lblSpan = document.createElement('span');
      lblSpan.style.color = '#ef4444';
      lblSpan.textContent = vectors[i].label;
      var stSpan = document.createElement('span');
      stSpan.style.color = '#6b7280';
      stSpan.textContent = ' [pending]';
      var markSpan = document.createElement('span');
      markSpan.style.fontWeight = 'bold';
      row.appendChild(idxSpan);
      row.appendChild(lblSpan);
      row.appendChild(stSpan);
      row.appendChild(markSpan);
      results.appendChild(row);
      records.push({ idx: i + 1, label: vectors[i].label, status: null, length: null, row: row, stSpan: stSpan, markSpan: markSpan });
    }

    function applyResp(rec, resp) {
      var st = rec.stSpan;
      if (resp && resp.success) {
        st.textContent = ' [' + resp.status + ' ' + resp.statusText + ' | ' + resp.length + ' bytes]';
        st.style.color = (resp.status >= 200 && resp.status < 400) ? '#22c55e' : '#ef4444';
        rec.status = resp.status;
        rec.length = resp.length;
      } else if (resp && resp.aborted) {
        st.textContent = ' [Timeout]';
        st.style.color = '#f59e0b';
      } else {
        st.textContent = ' [Error: ' + (resp && resp.error ? resp.error : 'Unknown') + ']';
        st.style.color = '#ef4444';
      }
    }

    var nextIndex = 0, completed = 0;
    var startedAt = Date.now();

    async function workerLoop() {
      while (true) {
        if (stopped || signal.aborted) return;
        var i = nextIndex++;
        if (i >= vectors.length) return;

        var vec = vectors[i];
        var rec = records[i];
        var finalUrl = fillTemplate(parsed.urlTemplate, vec.rendered);
        var finalBody = (parsed.method === 'GET' || parsed.method === 'HEAD')
          ? '' : fillTemplate(parsed.bodyTemplate, vec.rendered);
        var finalCookie = hasCookie ? fillTemplate(parsed.cookieTemplate, vec.rendered) : '';

        try {
          var resp = await sendReq(parsed.method, finalUrl, contentType, finalBody, finalCookie, requestHeaders);
          applyResp(rec, resp);
        } catch (err) {
          rec.stSpan.textContent = ' [Error: ' + err.message + ']';
          rec.stSpan.style.color = '#ef4444';
        }

        completed++;
        if (completed % 25 === 0 || completed === vectors.length) {
          var rate = Math.round(completed / Math.max(0.001, (Date.now() - startedAt) / 1000));
          window.KHackBar.UI.setText(status, '[+] ' + modeName + ' ' + completed + '/' + vectors.length + ' (' + rate + ' req/s)...');
          results.scrollTop = results.scrollHeight;
        }
        if (delay > 0 && !stopped && !signal.aborted) {
          await new Promise(function (r) { return setTimeout(r, delay); });
        }
      }
    }

    var pool = [];
    for (var w = 0; w < concurrency; w++) pool.push(workerLoop());
    await Promise.all(pool);

    setRunning(false);
    highlightOutliers();
    // Keep any active size filter applied to the freshly finished run, so a
    // filter set before/while the attack was running still narrows the list.
    // Applied quietly: the completion line below reports the filter in its own
    // words, so the filter must not write a status line that gets replaced.
    if (isLengthFilterActive()) applyLengthFilter(true);
    var secs = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (!stopped && !signal.aborted) {
      window.KHackBar.UI.setText(status, '[+] ' + modeName + ' completed — ' + vectors.length + ' requests in ' + secs + 's.' + lengthFilterNote());
      logAudit('intruder_completed', probeUrlFor(parsed), 'Completed ' + vectors.length + ' requests in ' + secs + 's');
    } else {
      window.KHackBar.UI.setText(status, '[!] Intruder stopped (' + completed + '/' + vectors.length + ' done).');
    }
  }

  function clampInt(v, def, min, max) {
    var n = parseInt(v, 10);
    if (isNaN(n)) n = def;
    return Math.max(min, Math.min(max, n));
  }

  // Find the "odd ones out" by response length: the common length is the mode,
  // and any response whose length differs is flagged — exactly the signal that
  // separates a valid username / successful case from the identical failures.
  function highlightOutliers() {
    var withLen = records.filter(function (r) { return r.length != null; });
    // reset any prior highlight
    records.forEach(function (r) {
      r.row.style.background = '';
      r.row.style.borderLeft = '';
      r.markSpan.textContent = '';
    });
    if (withLen.length === 0) {
      baselineLen = null;
      if (summaryEl) window.KHackBar.UI.setText(summaryEl, '');
      return;
    }

    // mode of lengths
    var counts = {};
    withLen.forEach(function (r) { counts[r.length] = (counts[r.length] || 0) + 1; });
    var modeLen = null, modeCount = -1;
    Object.keys(counts).forEach(function (len) {
      if (counts[len] > modeCount) { modeCount = counts[len]; modeLen = parseInt(len, 10); }
    });
    // Remember the baseline (most common) length so the size filter can offer
    // a one-click "hide everything that looks like a plain failure" view.
    baselineLen = modeLen;

    var outliers = withLen.filter(function (r) { return r.length !== modeLen; });
    outliers.forEach(function (r) {
      r.row.style.background = 'rgba(34,197,94,0.14)';
      r.row.style.borderLeft = '3px solid #22c55e';
      r.markSpan.style.color = '#22c55e';
      r.markSpan.textContent = '  ⭐ differs (' + (r.length - modeLen > 0 ? '+' : '') + (r.length - modeLen) + ' bytes)';
    });

    if (summaryEl) {
      var msg;
      if (outliers.length === 0) {
        msg = withLen.length + ' responses · all ' + modeLen + ' bytes — no differences found';
      } else {
        msg = withLen.length + ' responses · most common ' + modeLen + ' bytes (×' + modeCount + ') · ' + outliers.length + ' outlier(s) highlighted ⭐';
      }
      window.KHackBar.UI.setText(summaryEl, msg);
    }
  }

  // Re-append existing rows in a new order (keeps highlight/markers intact).
  // Clicking the same sort key again TOGGLES ascending/descending. This matters
  // because the interesting response isn't always the longest: on a login
  // bruteforce the success page is often LONGER, but on other targets the tell
  // is a SHORTER error/redirect. A one-way (descending-only) sort would bury a
  // short outlier at the bottom, off-screen — which looked like "sort not
  // working". Toggling lets you pull outliers to the top from either end.
  var sortState = { key: null, dir: 'desc' };
  function sortResults(key) {
    if (!records.length) return;

    // Same key again → flip direction; new key → sensible default direction.
    if (sortState.key === key) {
      sortState.dir = (sortState.dir === 'desc') ? 'asc' : 'desc';
    } else {
      sortState.key = key;
      // len/status default to desc (biggest/highest first). idx defaults to
      // asc (original order). group defaults to asc too, but for a
      // different reason: "ascending" there means ascending GROUP SIZE, so
      // asc = the rarest response-size group first — that's the entire
      // point of this button, so it has to be what the first click shows.
      sortState.dir = (key === 'idx' || key === 'group') ? 'asc' : 'desc';
    }
    var dir = sortState.dir;
    var mul = (dir === 'asc') ? -1 : 1; // comparators below are written descending

    var arr = records.slice();
    if (key === 'len') {
      arr.sort(function (a, b) {
        var la = (a.length == null ? -1 : a.length);
        var lb = (b.length == null ? -1 : b.length);
        return mul * (lb - la) || (a.idx - b.idx);
      });
    } else if (key === 'status') {
      arr.sort(function (a, b) {
        return mul * ((b.status || 0) - (a.status || 0)) || (a.idx - b.idx);
      });
    } else if (key === 'group') {
      // Cluster identical response lengths together (contiguous), then
      // order the CLUSTERS by how many members they have — not by the raw
      // length value, which has no relation to rarity. This is the actual
      // "find the odd one out" workflow: 20 identical responses, 5 of one
      // other length, 1 unique length → ascending puts the lone outlier on
      // top, the group of 5 next, the common group of 20 last, regardless
      // of what the three length values actually are.
      var counts = {};
      arr.forEach(function (r) {
        var k = (r.length == null ? 'null' : r.length);
        counts[k] = (counts[k] || 0) + 1;
      });
      arr.sort(function (a, b) {
        var ka = (a.length == null ? 'null' : a.length);
        var kb = (b.length == null ? 'null' : b.length);
        var byCount = mul * (counts[kb] - counts[ka]);
        if (byCount) return byCount;
        // Tiebreak keeps same-length rows adjacent (never split across the
        // sort) and preserves original relative order within one exact
        // group — same idx tiebreak convention as len/status above.
        var la = (a.length == null ? -1 : a.length);
        var lb = (b.length == null ? -1 : b.length);
        return (la - lb) || (a.idx - b.idx);
      });
    } else {
      // Original order is always by index; toggling reverses it.
      arr.sort(function (a, b) { return mul * (b.idx - a.idx); });
    }
    arr.forEach(function (r) { results.appendChild(r.row); });

    var arrow = (dir === 'asc') ? '↑ ascending' : '↓ descending';
    var label = key === 'len' ? 'length' : (key === 'status' ? 'status' : (key === 'group' ? 'response-size groups — rarest first when ascending' : 'original order'));
    window.KHackBar.UI.setText(status, '[+] Sorted by ' + label + ' (' + arrow + ') — click again to reverse.');
  }

  function probeUrlFor(parsed) {
    return fillTemplate(parsed.urlTemplate, parsed.bases);
  }

  // ---- Response-size filter ----
  // Read the current filter controls into a plain object.
  function readLengthFilter() {
    function numOf(el) {
      if (!el) return null;
      var raw = String(el.value == null ? '' : el.value).trim();
      if (raw === '') return null;
      var n = parseInt(raw, 10);
      return isNaN(n) ? null : n;
    }
    var min = numOf(minLenEl);
    var max = numOf(maxLenEl);
    if (min != null && max != null && min > max) { var t = min; min = max; max = t; }
    return {
      min: min,
      max: max,
      hideBaseline: !!(hideBaselineEl && hideBaselineEl.checked),
      baseline: baselineLen
    };
  }

  // True when the user has narrowed the list in any way.
  function isLengthFilterActive() {
    return !!((minLenEl && String(minLenEl.value || '').trim() !== '') ||
              (maxLenEl && String(maxLenEl.value || '').trim() !== '') ||
              (hideBaselineEl && hideBaselineEl.checked));
  }

  // Apply the filter to the finished rows. Hidden rows stay in `records` (so
  // sorting and the outlier summary keep working on the full result set) and
  // are simply display:none. When `quiet` is true the status line is left
  // alone, so a caller that is about to write its own message (the end-of-run
  // "completed in Ns" line) does not have it overwritten a moment later.
  function applyLengthFilter(quiet) {
    if (!records.length) return;
    var filter = readLengthFilter();
    var hidden = 0;
    records.forEach(function (r) {
      var show = passesLengthFilter(r.length, filter);
      r.row.style.display = show ? '' : 'none';
      if (!show) hidden++;
    });
    if (quiet) return;
    var shown = records.length - hidden;
    var parts = [];
    if (filter.min != null) parts.push('≥ ' + filter.min);
    if (filter.max != null) parts.push('≤ ' + filter.max);
    if (filter.hideBaseline) parts.push(filter.baseline == null ? 'baseline (none yet)' : '≠ baseline ' + filter.baseline);
    var rule = parts.length ? ' [' + parts.join(', ') + ']' : '';
    window.KHackBar.UI.setText(status, '[+] Showing ' + shown + '/' + records.length +
      ' result(s)' + rule + (hidden ? ' — ' + hidden + ' hidden by size filter.' : '.'));
  }

  // Short suffix describing the current filter state for the end-of-run
  // status line ('' when no filter narrows the list).
  function lengthFilterNote() {
    if (!isLengthFilterActive()) return '';
    var filter = readLengthFilter();
    var hidden = records.filter(function (r) {
      return !passesLengthFilter(r.length, filter);
    }).length;
    return ' Showing ' + (records.length - hidden) + '/' + records.length +
      ' result(s) after the size filter.';
  }

  // Clear every filter control and reveal all rows again.
  function resetLengthFilter() {
    if (minLenEl) minLenEl.value = '';
    if (maxLenEl) maxLenEl.value = '';
    if (hideBaselineEl) hideBaselineEl.checked = false;
    records.forEach(function (r) { r.row.style.display = ''; });
    window.KHackBar.UI.setText(status, '[+] Size filter cleared — showing all ' + records.length + ' result(s).');
  }

  // ---- Wire up controls ----
  // "Add § position": wrap the current selection (in whichever of URL/body
  // was last focused) with §§ — Burp's "Add §" button. With no selection it
  // drops a §STRING§ placeholder with STRING pre-selected to type over.
  if (btnAddPos) {
    btnAddPos.onclick = function () {
      var target = (lastFocused === urlEl) ? urlEl : bodyEl;
      window.KHackBar.UI.wrapSelectionWithTemplate(target, MARKER + '{{SEL}}' + MARKER);
      renderPayloadSets();
    };
  }
  if (btnClearPos) {
    btnClearPos.onclick = function () {
      var re = new RegExp(MARKER, 'g');
      urlEl.value = urlEl.value.replace(re, '');
      bodyEl.value = bodyEl.value.replace(re, '');
      clearChildren(setsWrap);
      payloadInputs = [];
      window.KHackBar.UI.setText(status, '[+] Cleared all § markers.');
    };
  }
  // Detect target cookies and the latest captured request headers for the same
  // origin and path. Header history remains opt-in because it can contain
  // credentials; this action never enables capture implicitly.
  if (btnDetectRequest && cookieEl) {
    btnDetectRequest.onclick = function () {
      var target;
      try {
        target = new URL(urlEl.value.replace(/§/g, '').trim());
        if (target.protocol !== 'http:' && target.protocol !== 'https:') throw new Error('Use an HTTP or HTTPS target URL.');
      } catch (err) {
        window.KHackBar.UI.setText(status, '[!] ' + (err.message || 'Enter a valid target URL first.'));
        return;
      }

      chrome.cookies.getAll({ url: target.href }, function (cookies) {
        var cookieError = chrome.runtime.lastError && chrome.runtime.lastError.message;
        chrome.storage.local.get(['request_header_logs'], function (stored) {
          var endpoint = target.origin + target.pathname;
          var entries = (stored && stored.request_header_logs) || [];
          var match = null;
          for (var i = entries.length - 1; i >= 0; i--) {
            try {
              var entryUrl = new URL(entries[i].url);
              if (entryUrl.origin + entryUrl.pathname === endpoint) { match = entries[i]; break; }
            } catch (e) {}
          }

          var headers = match && Array.isArray(match.headers) ? match.headers : [];
          var capturedCookie = headers.filter(function (header) {
            return header.name && header.name.toLowerCase() === 'cookie';
          })[0];
          var customHeaderCount = 0;
          if (capturedCookie && capturedCookie.value) {
            cookieEl.value = capturedCookie.value;
          } else if (!cookieError && cookies && cookies.length) {
            cookieEl.value = cookies.map(function (cookie) { return cookie.name + '=' + cookie.value; }).join('; ');
          }

          if (requestHeadersEl) {
            var blocked = /^(accept-encoding|connection|content-length|host|te|trailer|transfer-encoding|upgrade|via)$/i;
            var customHeaders = headers.filter(function (header) {
              var name = (header.name || '').toLowerCase();
              return name && name !== 'cookie' && name !== 'content-type' &&
                !blocked.test(name) && !name.startsWith('sec-') && typeof header.value === 'string';
            });
            customHeaderCount = customHeaders.length;
            requestHeadersEl.value = customHeaders.map(function (header) {
              return header.name + ': ' + header.value;
            }).join('\n');
          }

          var contentTypeHeader = headers.filter(function (header) {
            return header.name && header.name.toLowerCase() === 'content-type' && header.value;
          })[0];
          if (contentTypeHeader && ctypeEl) {
            var baseType = contentTypeHeader.value.split(';')[0].trim().toLowerCase();
            for (var option = 0; option < ctypeEl.options.length; option++) {
              if (ctypeEl.options[option].value === baseType) { ctypeEl.value = baseType; break; }
            }
          }

          var cookieCount = capturedCookie && capturedCookie.value
            ? 1 : ((!cookieError && cookies) ? cookies.length : 0);
          var headerNote = match ? (customHeaderCount + ' captured header(s) loaded') : 'no matching captured headers; enable Request Header History and make a request first';
          window.KHackBar.UI.setText(status,
            '[+] Auto-detected ' + cookieCount + ' cookie(s); ' + headerNote + '.' +
            (cookieError ? ' Cookie access failed: ' + cookieError : ''));
        });
      });
    };
  }

  // "Load captured POST": pull the last request captured by the v1.8 POST
  // auto-capture (stored in chrome.storage.local by the background worker) and
  // drop its URL, body and content-type straight into the Intruder, set to
  // POST — so a login you just submitted becomes fuzzable in one click.
  if (btnLoadCapture) {
    btnLoadCapture.onclick = function () {
      chrome.storage.local.get(['last_captured_post'], function (result) {
        var cap = result && result.last_captured_post;
        if (!cap) {
          window.KHackBar.UI.setText(status, '[!] No captured POST yet. Enable "🔴 Auto-capture POST" in the POST section, then submit the login form.');
          return;
        }
        urlEl.value = cap.url || '';
        bodyEl.value = cap.body || '';
        if (methodEl) methodEl.value = 'POST';
        if (ctypeEl && cap.contentType) {
          var baseType = cap.contentType.split(';')[0].trim().toLowerCase();
          for (var i = 0; i < ctypeEl.options.length; i++) {
            if (ctypeEl.options[i].value === baseType) { ctypeEl.value = baseType; break; }
          }
        }
        window.KHackBar.UI.setText(status, '[+] Loaded captured POST: ' + cap.url + ' — now wrap a value with §§ and Detect positions.');
      });
    };
  }

  // In-Intruder "Auto-capture" toggle — a convenience mirror of the checkbox
  // in the POST section so you don't have to scroll up to enable capture. It
  // drives the same background setting + storage key, and stays in sync with
  // the top toggle via storage.onChanged.
  if (captureEl) {
    chrome.storage.local.get(['capture_post_enabled'], function (result) {
      captureEl.checked = !!(result && result.capture_post_enabled);
    });
    captureEl.onchange = function () {
      var enabled = captureEl.checked;
      chrome.runtime.sendMessage({ type: 'set_capture_post_enabled', enabled: enabled }, function () {
        window.KHackBar.UI.setText(status, enabled
          ? '[+] POST capture ON — submit the login form, then click "Load captured POST".'
          : '[+] POST capture stopped.');
      });
    };
    if (chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local' && changes.capture_post_enabled) {
          captureEl.checked = !!changes.capture_post_enabled.newValue;
        }
      });
    }
  }

  if (btnDetect) btnDetect.onclick = renderPayloadSets;
  if (attackTypeEl) attackTypeEl.onchange = function () { if (payloadInputs.length) renderPayloadSets(); };
  btnStart.onclick = run;
  if (btnStop) {
    btnStop.onclick = function () {
      stopped = true;
      if (abortController) abortController.abort();
      window.KHackBar.UI.setText(status, '[!] Stopping Intruder...');
    };
  }
  if (btnClear && results) {
    btnClear.onclick = function () {
      clearChildren(results);
      records = [];
      // Drop the baseline too: it described the run that was just discarded, so
      // keeping it would let "Hide baseline size" filter the next run by a
      // length that no longer exists in the result set.
      baselineLen = null;
      if (summaryEl) window.KHackBar.UI.setText(summaryEl, '');
      window.KHackBar.UI.setText(status, '[+] Results cleared.');
    };
  }

  // Sort controls — re-order the finished results to surface the outlier fast.
  if (btnSortLen) btnSortLen.onclick = function () { sortResults('len'); };
  if (btnSortStatus) btnSortStatus.onclick = function () { sortResults('status'); };
  if (btnSortIdx) btnSortIdx.onclick = function () { sortResults('idx'); };
  if (btnSortGroup) btnSortGroup.onclick = function () { sortResults('group'); };

  // Size filter controls — narrow the result list to interesting byte ranges.
  // Wrapped so a DOM event object can never be passed as applyLengthFilter's
  // `quiet` argument (an Event is truthy and would suppress the status line).
  if (btnFilterApply) btnFilterApply.onclick = function () { applyLengthFilter(); };
  if (btnFilterReset) btnFilterReset.onclick = function () { resetLengthFilter(); };
  if (hideBaselineEl) hideBaselineEl.onchange = function () { applyLengthFilter(); };
  if (minLenEl) minLenEl.onchange = function () { applyLengthFilter(); };
  if (maxLenEl) maxLenEl.onchange = function () { applyLengthFilter(); };

  // ---- Generate CSRF PoC (Burp-style) ----
  function htmlEscapeAttr(s) {
    return String(s)
      .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      .replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // Build a self-submitting HTML page that reproduces the current request. Uses
  // the base values (markers stripped), like Burp's "Generate CSRF PoC".
  function buildCsrfPoc() {
    var parsed = parseAll();
    var url = fillTemplate(parsed.urlTemplate, parsed.bases);
    if (!/^https?:\/\//i.test(url)) return { error: 'Enter a full http(s) target URL first.' };
    var method = parsed.method || 'POST';
    var body = (method === 'GET' || method === 'HEAD') ? '' : fillTemplate(parsed.bodyTemplate, parsed.bases);
    var ctype = (ctypeEl && ctypeEl.value ? ctypeEl.value : 'application/x-www-form-urlencoded').split(';')[0].trim().toLowerCase();

    var html;
    if (method === 'GET') {
      // A GET <form> submission replaces the action URL's query string with
      // the form's own fields — an action with no hidden inputs would submit
      // to the bare path and silently drop every query param (this used to
      // happen here). Parse the query string into hidden inputs instead, the
      // same way Burp's "Generate CSRF PoC" does for GET-based vulnerabilities
      // like DVWA's CSRF challenge (?password_new=...&password_conf=...).
      var qIndex = url.indexOf('?');
      var actionUrl = qIndex === -1 ? url : url.slice(0, qIndex);
      var queryString = qIndex === -1 ? '' : url.slice(qIndex + 1);
      var hashIndex = queryString.indexOf('#');
      if (hashIndex !== -1) queryString = queryString.slice(0, hashIndex); // fragment is never sent to the server
      var getInputs = '';
      queryString.split('&').forEach(function (pair) {
        if (!pair) return;
        var eq = pair.indexOf('=');
        var rawK = eq === -1 ? pair : pair.slice(0, eq);
        var rawV = eq === -1 ? '' : pair.slice(eq + 1);
        var k, v;
        try { k = decodeURIComponent(rawK.replace(/\+/g, ' ')); } catch (e) { k = rawK; }
        try { v = decodeURIComponent(rawV.replace(/\+/g, ' ')); } catch (e) { v = rawV; }
        getInputs += '      <input type="hidden" name="' + htmlEscapeAttr(k) + '" value="' + htmlEscapeAttr(v) + '">\n';
      });
      html = '<html>\n  <body>\n    <form action="' + htmlEscapeAttr(actionUrl) + '" method="GET">\n' +
             getInputs +
             '      <input type="submit" value="Submit request">\n    </form>\n' +
             '    <script>document.forms[0].submit();</script>\n  </body>\n</html>\n';
    } else if (ctype === 'application/x-www-form-urlencoded' || ctype === 'multipart/form-data') {
      var enctypeAttr = ctype === 'multipart/form-data' ? ' enctype="multipart/form-data"' : '';
      var inputs = '';
      body.split('&').forEach(function (pair) {
        if (!pair) return;
        var eq = pair.indexOf('=');
        var rawK = eq === -1 ? pair : pair.slice(0, eq);
        var rawV = eq === -1 ? '' : pair.slice(eq + 1);
        var k, v;
        try { k = decodeURIComponent(rawK.replace(/\+/g, ' ')); } catch (e) { k = rawK; }
        try { v = decodeURIComponent(rawV.replace(/\+/g, ' ')); } catch (e) { v = rawV; }
        inputs += '      <input type="hidden" name="' + htmlEscapeAttr(k) + '" value="' + htmlEscapeAttr(v) + '">\n';
      });
      html = '<html>\n  <body>\n    <form action="' + htmlEscapeAttr(url) + '" method="POST"' + enctypeAttr + '>\n' +
             inputs +
             '      <input type="submit" value="Submit request">\n    </form>\n' +
             '    <script>document.forms[0].submit();</script>\n  </body>\n</html>\n';
    } else {
      // JSON / raw body — a normal form can't set this content-type, so use a
      // credentialed fetch. NOTE: cross-site this triggers a CORS preflight, so
      // it only works against endpoints that don't enforce CORS on the request.
      html = '<html>\n  <body>\n    <script>\n' +
             '      // Cross-site fetch PoC. A JSON content-type triggers a CORS\n' +
             '      // preflight, so this works only if the target does not enforce it.\n' +
             '      fetch(' + JSON.stringify(url) + ', {\n' +
             '        method: ' + JSON.stringify(method) + ',\n' +
             '        credentials: "include",\n' +
             '        headers: { "Content-Type": ' + JSON.stringify(ctype || 'text/plain') + ' },\n' +
             '        body: ' + JSON.stringify(body) + '\n' +
             '      });\n    </script>\n  </body>\n</html>\n';
    }
    return { html: html };
  }

  if (btnCsrf && csrfOutput && csrfWrap) {
    btnCsrf.onclick = function () {
      var res = buildCsrfPoc();
      if (res.error) { window.KHackBar.UI.setText(status, '[!] ' + res.error); return; }
      csrfOutput.value = res.html;
      csrfWrap.style.display = 'block';
      window.KHackBar.UI.setText(status, '[+] CSRF PoC generated. Copy / download / open it, then load it in a logged-in browser to test.');
      logAudit('intruder_csrf_poc', '', 'Generated CSRF PoC');
    };
  }
  if (btnCsrfCopy && csrfOutput) {
    btnCsrfCopy.onclick = function () {
      navigator.clipboard.writeText(csrfOutput.value)
        .then(function () { window.KHackBar.UI.setText(status, '[+] CSRF PoC copied to clipboard.'); })
        .catch(function () { csrfOutput.select(); window.KHackBar.UI.setText(status, '[!] Copy failed — text selected, press Ctrl+C.'); });
    };
  }
  if (btnCsrfDownload && csrfOutput) {
    btnCsrfDownload.onclick = function () {
      if (!csrfOutput.value) return;
      var blob = new Blob([csrfOutput.value], { type: 'text/html' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'csrf-poc.html';
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    };
  }
  if (btnCsrfOpen && csrfOutput) {
    btnCsrfOpen.onclick = function () {
      if (!csrfOutput.value) return;
      var blob = new Blob([csrfOutput.value], { type: 'text/html' });
      var u = URL.createObjectURL(blob);
      if (chrome.tabs && chrome.tabs.create) chrome.tabs.create({ url: u });
      else window.open(u, '_blank');
    };
  }
};
