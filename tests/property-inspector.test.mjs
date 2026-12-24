import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createInspectorFixture } from './helpers/inspector-harness.mjs';
import { createInspectorBridge } from '../src/inspector/bridge.mjs';
import { createInspectorController, installJsonImport } from '../src/inspector/run.mjs';
import { parseArguments } from '../src/core/arguments.mjs';
import { getInspectorConfiguration, validateSettings } from '../src/core/settings.mjs';

const initial = { executable: '/program', argsText: 'old', cwd: '', runRequested: false };
const importToken = 'a'.repeat(32), otherImportToken = 'b'.repeat(32);
function registerImport(h, token = importToken, importSequence = 0) {
  const selected = h.bridge.beginScriptImport(token), request = h.last();
  h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: initial, scriptToken: importToken, importSequence });
  return { selected, request };
}
function controls() {
  return createInspectorFixture().fields;
}
const normalMessages = socket => socket.sent;
const traceMessages = socket => socket.sent.filter(message => message.payload?.type === 'canvas:trace');
function harness(overrides = {}) {
  const sockets = [], timers = new Map(), errors = [], statuses = [], connections = [];
  const fields = controls();
  let id = 0, controller;
  const bridge = createInspectorBridge({
    inspectorId: 'test-inspector',
    createSocket(url) {
      const socket = { url, readyState: 0, sent: [], closed: false, send(text) { this.sent.push(JSON.parse(text)); }, close() { this.closed = true; this.readyState = 3; } };
      sockets.push(socket);
      return socket;
    },
    setTimer(callback, delay) { const key = ++id; timers.set(key, { callback, delay }); return key; },
    clearTimer(key) { timers.delete(key); },
    onSettings(configuration, protectedFields, options) { controller.hydrate(configuration, protectedFields, options); },
    onError(code, stage) { errors.push(code); controller.showError(code, stage); },
    onStatus(value) { statuses.push(value); controller.showStatus(value); },
    onConnectionState(snapshot) {
      connections.push(snapshot);
    },
    ...overrides,
  });
  controller = createInspectorController({ ...fields, bridge });
  const normal = (socket = sockets.at(-1)) => normalMessages(socket);
  const last = () => normal().at(-1).payload;
  function reply(payload, socket = sockets.at(-1)) {
    socket.onmessage({ data: JSON.stringify({ event: 'sendToPropertyInspector', payload }) });
  }
  function connect(settings = initial, context = 'key-context', info = '{}') {
    bridge.connect('12345', 'pi-id', 'registerPropertyInspector', info, JSON.stringify({ context, action: 'git.renaudcerrato.deckforge.stream', payload: { settings } }));
    sockets.at(-1).readyState = 1;
    sockets.at(-1).onopen();
  }
  function ready(settings = initial, info = '{}') {
    connect(settings, 'key-context', info);
    reply({ ...last(), type: 'canvas:reply', status: 'challenge', token: 'test-token', settings });
    reply({ ...last(), type: 'canvas:reply', status: 'saved', settings });
  }
  function tick(delay) {
    for (const [key, timer] of [...timers]) {
      if (timer.delay === delay) { timers.delete(key); timer.callback(); }
    }
  }
  return { bridge, controller, fields, sockets, timers, errors, statuses, connections, normal, connect, ready, reply, last, tick };
}

// IMPORT-2: real browser import/bridge behavior with DOM, socket and clock boundaries only.
function jsonHarness() {
  const h = harness(); h.ready();
  const document = { getElementById(id) { return h.fields[id.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] ?? (id === 'settings-status' ? h.fields.status : null); } };
  installJsonImport(document, h.bridge);
  return { ...h, async select(path) {
    h.fields.importFile.click();
    h.fields.importFile.value = path;
  } };
}

// STATUS1: copy assertions describe guidance/limits rather than complete editorial sentences.
for (const [code, guidance] of [
  ['INVALID_EXECUTABLE', /program.*full path/i], ['INVALID_CWD', /full folder path/i],
  ['ARGS_TEXT_INVALID', /quotes.*escapes.*Arguments/i], ['ARGS_JSON_INVALID', /arguments/i],
  ['ARGS_NOT_ARRAY', /arguments/i], ['INVALID_ARGUMENT', /arguments/i],
  ['INVALID_SETTINGS', /check.*settings/i], ['STATE_SAVE_FAILED', /confirm.*save.*reopen/i],
  ['THEME_COLOR_INVALID', /six-digit.*#969696/i], ['INTERVAL_INVALID', /whole.*1.*86400/i],
  ['ACTION_ON_PRESS_INVALID', /Start \/ Refresh.*Start \/ Stop/], ['TITLE_INVALID', /8192.*NUL/i],
  ['SCRIPT_IMPORT_FAILED', /confirm.*settings.*link/i],
  ['JSON_IMPORT_INVALID', /\b1\s*MiB\b/i],
  ['JSON_IMPORT_READ_FAILED', /read.*JSON file.*open/i],
  ['JSON_IMPORT_WRITE_FAILED', /save.*imported script/i],
  ['JSON_IMPORT_UNCERTAIN', /confirm.*settings.*trying again/i],
  ['JSON_IMPORT_BUSY', /wait.*finish.*select.*again/i],
]) {
  test(`STATUS1 ${code} provides fixed actionable plaintext guidance`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
    // Act
    h.controller.showError(code);
    const diagnosed = h.fields.status.textContent;
    h.controller.showError('<script>PRIVATE_PATH_TOKEN_PAYLOAD</script>');
    // Assert: arbitrary backend text is never a status or HTML source.
    assert.match(diagnosed, guidance);
    assert.match(h.fields.status.textContent, /confirm.*save/i);
    assert.doesNotMatch(h.fields.status.textContent, /PRIVATE|<script>/);
    if (code === 'JSON_IMPORT_INVALID') {
      assert.match(diagnosed, /\bJSON\s+file\b/i);
      const fileScope = /\b(?:(?:complete|entire|whole)\s+(?:JSON\s+)?file|(?:total|overall)\s+(?:JSON\s+)?file\s+size|file[’']s\s+(?:total|overall)\s+size|file\s+as\s+a\s+whole)\b/i;
      const hasFileLimit = text => text.split(/(?<=[.!?])\s+/).some((sentence, index, sentences) =>
        /\b1\s*MiB\b/i.test(sentence) && (fileScope.test(sentence) || (
          /\bits\s+(?:total|overall)\s+size\b/i.test(sentence)
          && /\bJSON\s+file\b(?!.*\b(?:script|source)\b)/i.test(sentences[index - 1] ?? ''))));
      assert.ok(hasFileLimit(diagnosed), 'the 1 MiB limit must describe the total JSON file size');
      assert.ok(hasFileLimit('This JSON file isn’t valid. Check its total size, including the script: at most 1 MiB UTF-8.'));
      assert.equal(hasFileLimit('This JSON file isn’t valid. Check the script’s total size: at most 1 MiB UTF-8.'), false);
      assert.doesNotMatch(diagnosed, /\b(?:128\s*Ki?B|131[,_ ]?072)\b/i);
    }
    if (code.startsWith('JSON_IMPORT_')) assert.doesNotMatch(diagnosed, /unchanged|not changed|Arguments|Interval/i);
  });
}

for (const state of ['pending typing', 'sent save', 'pending import', 'registration']) {
  test(`STATUS1 ${state} rejects selection with busy guidance and no queued import`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
    if (state === 'pending typing' || state === 'sent save') {
      h.fields.title.value = 'local'; if (state === 'sent save') h.tick(200);
    } else if (state === 'pending import') h.bridge.importJson('/synthetic/first.json');
    else h.bridge.beginScriptImport(importToken);
    const before = h.normal().length;
    // Act: this file is unexamined and must not be diagnosed as invalid.
    const accepted = h.bridge.importJson('/synthetic/PRIVATE_unexamined.json');
    const busy = h.fields.status.textContent;
    if (state === 'pending typing') h.tick(200);
    h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: { ...initial, title: 'local' },
      ...(state === 'registration' ? { scriptToken: importToken, importSequence: 0 } : {}) });
    h.tick(200);
    // Assert: completion permits only an explicit new selection, never an automatic retry.
    assert.equal(accepted, false); assert.equal(h.statuses.includes('import-busy'), true);
    assert.match(busy, /wait.*finish.*select.*again/i);
    assert.doesNotMatch(busy, /invalid|PRIVATE|contents|1 MiB/i);
    if (state === 'pending import') assert.match(busy, /Importing/);
    if (state === 'sent save' || state === 'pending typing') assert.match(busy, /Saving/);
    assert.equal(h.normal().length, before + (state === 'pending typing' ? 1 : 0));
    assert.equal(h.normal().some(message => message.payload?.changes?.path?.includes('PRIVATE')), false);
    assert.equal(h.bridge.importJson('/synthetic/retry.json'), true);
  });
}

for (const state of ['unconnected', 'handshaking', 'closed']) {
  test(`STATUS1 ${state} import reports unavailable without blaming the file`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); });
    if (state === 'handshaking') h.connect();
    if (state === 'closed') { h.ready(); h.sockets[0].onclose(); }
    const before = h.sockets.flatMap(socket => socket.sent).length;
    // Act
    const accepted = h.bridge.importJson('/synthetic/PRIVATE.json');
    // Assert: an existing terminal save error outranks the new unavailable notice.
    assert.equal(accepted, false); assert.equal(h.statuses.at(-1), 'import-unavailable');
    assert.match(h.fields.status.textContent, state === 'closed' ? /confirm.*save/i : /reopen.*settings/i);
    assert.doesNotMatch(h.fields.status.textContent, /PRIVATE|invalid|contents/i);
    assert.equal(h.sockets.flatMap(socket => socket.sent).length, before);
  });
}

for (const failure of ['timeout', 'send', 'close', 'malformed reply', 'invalid saved settings', 'unknown error']) {
  test(`STATUS1 direct import ${failure} is uncertain and value-free, never invalid JSON`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
    if (failure === 'send') h.sockets[0].send = () => { throw Error('PRIVATE_PATH_TOKEN_PAYLOAD'); };
    // Act
    const accepted = h.bridge.importJson('/synthetic/PRIVATE.json');
    const request = h.last();
    if (failure === 'timeout') h.tick(15000);
    if (failure === 'close') h.sockets[0].onclose({ reason: 'PRIVATE_PATH_TOKEN_PAYLOAD' });
    if (failure === 'malformed reply') h.sockets[0].onmessage({ data: '{PRIVATE' });
    if (failure === 'invalid saved settings') h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: [] });
    if (failure === 'unknown error') h.reply({ ...request, type: 'canvas:reply', status: 'error', diagnosticCode: '<script>PRIVATE</script>' });
    // Assert
    assert.equal(accepted, failure !== 'send');
    assert.equal(h.errors.at(-1), 'JSON_IMPORT_UNCERTAIN');
    assert.match(h.fields.status.textContent, /confirm.*settings/i);
    assert.doesNotMatch(h.fields.status.textContent, /PRIVATE|<script>|invalid|unchanged/i);
    assert.equal(h.fields.executable.value, initial.executable);
  });
}

for (const firstFailure of ['error', 'timeout']) {
  test(`STATUS1 direct import ${firstFailure} followed by close retains import uncertainty`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
    h.bridge.importJson('/synthetic/PRIVATE.json');
    const request = h.last(), socket = h.sockets[0];
    // Act
    if (firstFailure === 'error') socket.onerror({ message: 'PRIVATE_TRANSPORT' });
    else h.tick(15000);
    const failed = h.fields.status.textContent, errorsBeforeClose = h.errors.length;
    socket.onclose({ reason: 'PRIVATE_CLOSE' });
    socket.onclose({ reason: 'PRIVATE_DUPLICATE_CLOSE' });
    h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, title: 'stale' } });
    // Assert: repeated terminal callbacks and late acknowledgments cannot replace the operation's failure.
    assert.equal(h.errors.at(-1), 'JSON_IMPORT_UNCERTAIN');
    assert.equal(h.fields.status.textContent, failed); assert.match(failed, /confirm.*settings/i);
    assert.doesNotMatch(failed, /PRIVATE|invalid|script imported/i);
    if (firstFailure === 'error') assert.equal(h.errors.length, errorsBeforeClose);
    assert.equal(h.fields.title.value, initial.title ?? '');
  });
}

for (const operation of ['ordinary save', 'completed import', 'completed registration', 'pending save after registration failure']) {
  test(`STATUS1 ${operation} still reports a subsequent connection failure`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
    if (operation === 'ordinary save') h.bridge.edit({ title: 'pending' }, { immediate: true });
    else if (operation === 'completed registration') registerImport(h);
    else if (operation === 'pending save after registration failure') {
      h.bridge.beginScriptImport(importToken);
      h.reply({ ...h.last(), type: 'canvas:reply', status: 'error', diagnosticCode: 'STATE_SAVE_FAILED' });
      h.fields.title.value = 'pending';
    }
    else {
      h.bridge.importJson('/synthetic/input.json');
      h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: initial });
    }
    // Act
    h.sockets[0].onclose();
    // Assert: import-specific retention does not suppress ordinary transport errors.
    assert.equal(h.errors.at(-1), 'STATE_SAVE_FAILED');
    assert.match(h.fields.status.textContent, /confirm.*save.*reopen/i);
  });
}

test('STATUS1 backend busy reply displays retry guidance without queuing the unexamined JSON selection', t => {
  // Arrange
  const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
  h.bridge.importJson('/synthetic/PRIVATE_unexamined.json');
  const request = h.last(), beforeReply = h.normal().length;
  // Act: the backend may be importing a URL even when the inspector has no pending request.
  h.reply({ ...request, type: 'canvas:reply', status: 'error', diagnosticCode: 'JSON_IMPORT_BUSY' });
  h.tick(200); h.tick(15000);
  // Assert
  assert.equal(h.errors.at(-1), 'JSON_IMPORT_BUSY');
  assert.match(h.fields.status.textContent, /wait.*finish.*select.*again/i);
  assert.doesNotMatch(h.fields.status.textContent, /PRIVATE|invalid|confirm|contents/i);
  assert.equal(h.normal().length, beforeReply);
  assert.equal(h.fields.executable.value, initial.executable);
  assert.equal(h.bridge.importJson('/synthetic/retry.json'), true);
});

test('STATUS1 ChatGPT registration cannot clear an unresolved direct import failure', t => {
  // Arrange
  const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
  h.bridge.importJson('/synthetic/input.json');
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'error', diagnosticCode: 'JSON_IMPORT_WRITE_FAILED' });
  const failed = h.fields.status.textContent;
  // Act
  h.controller.showNotice();
  registerImport(h);
  h.controller.showNotice('chatgpt-json');
  const afterRegistration = h.fields.status.textContent;
  h.bridge.importJson('/synthetic/retry.json');
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: initial });
  // Assert: registration is not a settings acknowledgment; confirmed replacement is.
  assert.match(failed, /save.*imported script/i); assert.equal(afterRegistration, failed);
  assert.equal(h.statuses.at(-1), 'imported'); assert.doesNotMatch(h.fields.status.textContent, /couldn.t save/i);
});

for (const previousError of [false, true]) for (const failure of [
  'timeout', 'send', 'error reply', 'unknown reply', 'malformed reply', 'invalid settings', 'invalid configuration', 'missing token', 'invalid token', 'error event', 'close',
]) {
  test(`STATUS1 registration ${failure} ${previousError ? 'preserves the unresolved import error' : 'offers link-specific guidance'}`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
    if (previousError) {
      h.bridge.importJson('/synthetic/input.json');
      h.reply({ ...h.last(), type: 'canvas:reply', status: 'error', diagnosticCode: 'JSON_IMPORT_READ_FAILED' });
    }
    const previous = h.fields.status.textContent, errors = [...h.errors], socket = h.sockets[0];
    let request;
    if (failure === 'send') socket.send = text => { request = JSON.parse(text).payload; throw Error('PRIVATE_SEND'); };
    // Act
    h.bridge.beginScriptImport(importToken);
    request ??= h.last();
    const messagesAfterRegistration = h.normal().length;
    if (failure === 'timeout') h.tick(15000);
    if (failure === 'error reply' || failure === 'unknown reply') {
      h.reply({ ...request, type: 'canvas:reply', status: 'error', diagnosticCode: failure === 'error reply' ? 'STATE_SAVE_FAILED' : 'PRIVATE_UNKNOWN' });
    }
    if (failure === 'malformed reply') socket.onmessage({ data: '{PRIVATE' });
    if (failure === 'invalid settings') h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: [] });
    if (failure === 'invalid configuration') h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { executable: 42 }, scriptToken: importToken, importSequence: 0 });
    if (failure === 'missing token') h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: initial });
    if (failure === 'invalid token') h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: initial, scriptToken: 'PRIVATE_TOKEN', importSequence: 0 });
    if (failure === 'error event') socket.onerror({ message: 'PRIVATE_ERROR' });
    if (failure === 'close') socket.onclose({ reason: 'PRIVATE_CLOSE' });
    h.controller.showNotice('chatgpt-json');
    const failed = h.fields.status.textContent;
    socket.onclose({ reason: 'PRIVATE_LATER_CLOSE' });
    socket.onclose({ reason: 'PRIVATE_DUPLICATE_CLOSE' });
    h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, title: 'stale' }, scriptToken: importToken, importSequence: 0 });
    // Assert: no settings-save error, private exception, late success, or fallback replaces this outcome.
    assert.equal(h.statuses.includes('registration-failed'), true); assert.deepEqual(h.errors, errors);
    if (previousError) assert.equal(failed, previous);
    else assert.match(failed, /import link.*Import JSON.*reopen.*Ask ChatGPT/i);
    assert.equal(h.fields.status.textContent, failed); assert.equal(h.fields.title.value, initial.title ?? '');
    assert.equal(h.normal().length, messagesAfterRegistration);
    assert.doesNotMatch(failed, /PRIVATE|confirm.*save|browser.*opened|script imported/i);
  });
}

for (const terminal of ['send', 'close']) for (const previousError of [false, true]) {
  test(`STATUS1 registration ${terminal} retains feedback after an unsent title edit${previousError ? ' with an earlier import error' : ''}`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
    if (previousError) {
      h.bridge.importJson('/synthetic/input.json');
      h.reply({ ...h.last(), type: 'canvas:reply', status: 'error', diagnosticCode: 'JSON_IMPORT_READ_FAILED' });
    }
    const socket = h.sockets[0]; let request;
    if (terminal === 'send') socket.send = text => { request = JSON.parse(text).payload; throw Error('PRIVATE_SEND'); };
    h.bridge.beginScriptImport(importToken); request ??= h.last();
    if (terminal === 'close') socket.onclose({ reason: 'PRIVATE_CLOSE' });
    const feedback = h.fields.status.textContent, beforeEdit = h.normal().length;
    // Act
    h.fields.title.value = 'unsent title'; h.tick(200); h.tick(15000);
    h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, title: 'stale' }, scriptToken: importToken, importSequence: 0 });
    // Assert: visible local edits are not save acknowledgments, and terminal transport queues nothing.
    assert.equal(h.fields.title.value, 'unsent title');
    if (previousError) assert.equal(h.fields.status.textContent, feedback);
    else assert.match(h.fields.status.textContent, /confirm.*save.*reopen/i);
    assert.equal(h.errors.at(-1), 'STATE_SAVE_FAILED');
    assert.match(feedback, previousError ? /read.*JSON file/i : /import link.*reopen/i);
    assert.doesNotMatch(feedback, /PRIVATE|script imported/i); assert.equal(h.normal().length, beforeEdit);
  });
}

for (const terminal of ['send', 'close']) for (const retry of ['picker', 'Ask ChatGPT']) for (const previousError of [false, true]) {
  test(`STATUS1 built registration ${terminal} then ${retry} retry keeps an unsent title diagnosed${previousError ? ' below the original import error' : ''}`, t => {
    // Arrange: real entry/controller/bridge; only DOM, crypto, socket and clock boundaries are faked.
    const script = readFileSync(new URL('../git.renaudcerrato.deckforge.sdPlugin/ui/run.js', import.meta.url), 'utf8');
    const fixture = createInspectorFixture(readFileSync(new URL('../git.renaudcerrato.deckforge.sdPlugin/ui/run.html', import.meta.url), 'utf8'));
    const sockets = [], timers = new Map(), events = new Map(); let timerId = 0, registration;
    const window = { addEventListener(type, callback) { events.set(type, callback); } };
    const document = { readyState: 'complete', addEventListener() {}, getElementById: fixture.getElementById };
    class Socket {
      constructor() { this.sent = []; sockets.push(this); }
      send(text) {
        const message = JSON.parse(text);
        if (message.payload?.type === 'canvas:script') {
          registration = message.payload;
          if (terminal === 'send') throw Error('PRIVATE_REGISTRATION_SEND');
        }
        this.sent.push(message);
      }
      close() {}
    }
    runInNewContext(script, { window, document, WebSocket: Socket, TextEncoder,
      crypto: { getRandomValues(bytes) { bytes.fill(1); return bytes; } },
      setTimeout(callback, delay) { const id = ++timerId; timers.set(id, { callback, delay }); return id; },
      clearTimeout(id) { timers.delete(id); },
    }, { timeout: 1000 });
    t.after(() => events.get('unload')());
    window.connectElgatoStreamDeckSocket('12345', 'pi-id', 'registerPropertyInspector', '{}', JSON.stringify({
      context: 'key', action: 'git.renaudcerrato.deckforge.stream', payload: { settings: initial },
    }));
    const socket = sockets[0], fields = fixture.fields;
    const lastRequest = () => socket.sent.filter(message => message.event === 'sendToPlugin').at(-1).payload;
    const reply = payload => socket.onmessage({ data: JSON.stringify({ event: 'sendToPropertyInspector', payload }) });
    socket.onopen();
    reply({ ...lastRequest(), type: 'canvas:reply', status: 'challenge', token: 'challenge', settings: initial });
    reply({ ...lastRequest(), type: 'canvas:reply', status: 'saved', settings: initial });
    if (previousError) {
      fields.importFile.value = '/synthetic/input.json';
      reply({ ...lastRequest(), type: 'canvas:reply', status: 'error', diagnosticCode: 'JSON_IMPORT_READ_FAILED' });
    }
    fields.askChatgpt.dispatch('click');
    assert.ok(registration);
    if (terminal === 'close') socket.onclose({ reason: 'PRIVATE_CLOSE' });
    const originalFeedback = fields.status.textContent, beforeRetry = socket.sent.length;
    // Act: disposable notices from later failed attempts must not allow an unsent edit to go silent.
    if (retry === 'picker') fields.importFile.value = '/synthetic/PRIVATE_retry.json';
    else fields.askChatgpt.dispatch('click');
    fields.title.value = 'unsent title';
    for (const [id, timer] of [...timers]) { timers.delete(id); timer.callback(); }
    reply({ ...registration, type: 'canvas:reply', status: 'saved', scriptToken: importToken, importSequence: 0,
      settings: { ...initial, title: 'stale' } });
    socket.onclose({ reason: 'PRIVATE_DUPLICATE_CLOSE' });
    // Assert: actual failed-save guidance or the unresolved earlier diagnosis, never false confirmation or retry.
    assert.match(originalFeedback, previousError ? /read.*JSON file/i : /import link.*reopen/i);
    if (previousError) assert.equal(fields.status.textContent, originalFeedback);
    else assert.match(fields.status.textContent, /confirm.*save.*reopen/i);
    assert.doesNotMatch(fields.status.textContent, /PRIVATE|script imported|Saving/i);
    assert.equal(fields.title.value, 'unsent title'); assert.equal(fields.executable.value, initial.executable);
    assert.equal(socket.sent.length, beforeRetry); assert.equal(timers.size, 0); assert.equal(sockets.length, 1);
  });
}

for (const [label, settings] of [
  ['array', []], ['null', null], ['invalid configuration', { ...initial, executable: 42, title: 'PRIVATE_CALLBACK' }],
]) {
  test(`STATUS1 saved URL callback with ${label} is an import failure, never registration success or hydration`, t => {
    // Arrange
    const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
    const { request } = registerImport(h), beforeCallback = h.normal().length;
    const previous = { executable: h.fields.executable.value, title: h.fields.title.value, argsText: h.fields.argsText.value };
    const statuses = h.statuses.length;
    // Act
    h.reply({ ...request, type: 'canvas:script-result', importSequence: 1, status: 'saved', settings });
    const failed = h.fields.status.textContent;
    // Assert: reject the entire invalid snapshot, not just the field that failed validation.
    assert.equal(h.errors.at(-1), 'SCRIPT_IMPORT_FAILED'); assert.match(failed, /import.*confirm/i);
    assert.doesNotMatch(failed, /PRIVATE|prepare.*link|script imported/i);
    assert.equal(h.statuses.slice(statuses).includes('registration-failed'), false);
    assert.equal(h.statuses.slice(statuses).includes('imported'), false);
    assert.deepEqual({ executable: h.fields.executable.value, title: h.fields.title.value, argsText: h.fields.argsText.value }, previous);
    assert.equal(h.normal().length, beforeCallback);
    // A later valid URL callback retains the existing partial-import semantics and clears the failure.
    h.reply({ ...request, type: 'canvas:script-result', importSequence: 2, status: 'saved', settings: { ...initial, title: 'confirmed' } });
    assert.equal(h.fields.title.value, 'confirmed'); assert.equal(h.statuses.at(-1), 'imported');
  });
}

test('STATUS1 registration failure cannot overwrite a local invalid draft', t => {
  // Arrange
  const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); });
  const settings = { executable: initial.executable, argsText: initial.argsText, cwd: '', intervalSeconds: 60, actionOnPress: 'refresh' };
  h.bridge.connect('12345', 'pi-id', 'registerPropertyInspector', '{}', JSON.stringify({
    context: 'key-context', action: 'git.renaudcerrato.deckforge.loop', payload: { settings },
  }));
  h.sockets[0].onopen();
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'test-token', settings });
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings });
  h.fields.intervalPreset.value = 'custom'; h.fields.intervalSeconds.value = '0';
  const invalid = h.fields.status.textContent;
  // Act
  h.bridge.beginScriptImport(importToken); h.tick(15000);
  // Assert
  assert.equal(h.fields.status.textContent, invalid); assert.match(invalid, /whole.*1.*86400/i);
  assert.equal(h.fields.intervalSeconds.value, '0'); assert.deepEqual(h.errors, []);
  // A later unsent edit also stays below the local overlay, then becomes visible on correction.
  const beforeClose = h.normal().length;
  h.sockets[0].onclose(); h.fields.title.value = 'unsent title';
  assert.equal(h.fields.status.textContent, invalid); assert.equal(h.fields.intervalSeconds.value, '0');
  h.fields.intervalSeconds.value = '60'; h.tick(200);
  assert.match(h.fields.status.textContent, /confirm.*save.*reopen/i);
  assert.equal(h.errors.at(-1), 'STATE_SAVE_FAILED'); assert.equal(h.normal().length, beforeClose);
});

test('STATUS1 registration failure cannot overwrite newer save progress or its confirmed outcome', t => {
  // Arrange
  const h = harness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); }); h.ready();
  h.bridge.beginScriptImport(importToken);
  const registration = h.last();
  h.fields.title.value = 'new draft';
  // Act
  h.reply({ ...registration, type: 'canvas:reply', status: 'error', diagnosticCode: 'PRIVATE_UNKNOWN' });
  const progress = h.fields.status.textContent;
  h.tick(200);
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: { ...initial, title: 'new draft' } });
  // Assert
  assert.match(progress, /Saving/); assert.equal(h.fields.status.textContent, '');
  assert.equal(h.fields.title.value, 'new draft'); assert.deepEqual(h.errors, []);
});

test('JSON SDPI selection sends one direct path request and hydrates confirmed plaintext settings', async () => {
  // Arrange
  const h = jsonHarness(), path = '/synthetic/PRIVATE.json';
  // Act
  const before = h.normal().length;
  await h.select(path); const request = h.last();
  h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, executable: '/managed/script.py', title: '<img onerror=PRIVATE>' } });
  // Assert: fixture innerHTML throws; untrusted values must remain text.
  assert.deepEqual(request.changes, { path }); assert.equal(request.type, 'canvas:import');
  assert.equal(h.fields.title.value, '<img onerror=PRIVATE>'); assert.equal(h.statuses.at(-1), 'imported');
  assert.equal(h.normal().length, before + 1); assert.equal(h.fields.executable.value, '/managed/script.py');
  assert.equal(h.sockets.length, 1); assert.equal(h.normal().some(message => message.event === 'setSettings'), false);
  h.controller.dispose(); h.bridge.disconnect();
});

for (const invalidField of ['intervalSeconds', 'actionOnPress']) for (const saved of [true, false]) {
  test(`${saved ? 'successful' : 'failed'} JSON import ${saved ? 'clears' : 'preserves'} local ${invalidField} validation`, () => {
    // Arrange: invalid local drafts never leave the controller as settings edits.
    const h = harness(), settings = { executable: '/old', argsText: '', cwd: '', intervalSeconds: 17, actionOnPress: 'stop' };
    h.bridge.connect('12345', 'pi-id', 'registerPropertyInspector', '{}', JSON.stringify({
      context: 'key-context', action: 'git.renaudcerrato.deckforge.loop', payload: { settings },
    }));
    h.sockets.at(-1).readyState = 1; h.sockets.at(-1).onopen();
    h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'test-token', settings });
    h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings });
    h.fields.intervalPreset.value = 'custom';
    h.fields[invalidField].value = '';
    const staleValidation = h.fields.status.textContent;
    // Act: selection alone must not discard an invalid draft before confirmation.
    const accepted = h.bridge.importJson('/synthetic/complete.json');
    const pendingDraft = h.fields[invalidField].value;
    const beforeReply = h.normal().length;
    h.reply({ ...h.last(), type: 'canvas:reply', status: saved ? 'saved' : 'error', diagnosticCode: 'INVALID_SETTINGS', settings: {
      ...settings, executable: '/managed/new.py', intervalSeconds: 60, actionOnPress: 'refresh',
    } });
    // Assert: only confirmed imports supersede local validation; neither outcome triggers another save.
    assert.notEqual(staleValidation, ''); assert.equal(accepted, true); assert.equal(pendingDraft, '');
    if (saved) {
      assert.equal(h.fields.intervalSeconds.value, '60'); assert.equal(h.fields.intervalPreset.value, '60');
      assert.equal(h.fields.customInterval.hidden, true); assert.equal(h.fields.actionOnPress.value, 'refresh');
      assert.equal(h.statuses.at(-1), 'imported'); assert.equal(h.fields.status.textContent.includes(staleValidation), false);
    } else {
      assert.equal(h.fields[invalidField].value, ''); assert.equal(h.fields.executable.value, settings.executable);
      assert.equal(h.fields.status.textContent, staleValidation); assert.equal(h.statuses.at(-1), 'error');
    }
    assert.equal(h.normal().length, beforeReply);
    h.controller.dispose(); h.bridge.disconnect();
  });
}

for (const [label, path] of [['relative path', 'relative.json'], ['NUL path', '/synthetic/bad\0.json'], ['oversized path', '/' + 'x'.repeat(8192)]]) {
  test(`JSON picker rejects ${label} without an import request`, async () => {
    // Arrange
    const h = jsonHarness(), before = h.normal().length;
    // Act
    await h.select(path);
    // Assert
    assert.equal(h.normal().length, before); assert.equal(h.statuses.at(-1), 'import-path-invalid');
    assert.match(h.fields.status.textContent, /choose.*JSON file.*computer/i);
    assert.equal(h.fields.status.textContent.includes(path), false);
    assert.equal(h.fields.executable.value, initial.executable); h.controller.dispose(); h.bridge.disconnect();
  });
}

test('JSON picker is recreated and allows the same path to be selected again', async () => {
  // Arrange
  const h = jsonHarness(), original = h.fields.importFile, path = '/synthetic/repeated.json';
  // Act
  await h.select(path); const first = h.last(), replacement = h.fields.importFile;
  h.reply({ ...first, type: 'canvas:reply', status: 'saved', settings: { ...initial, executable: '/managed/first.py' } });
  await h.select(path); const second = h.last();
  original.value = '/synthetic/retired.json';
  // Assert
  assert.notEqual(replacement, original); assert.equal(replacement.getAttribute('value'), null);
  assert.deepEqual(second.changes, { path }); assert.equal(second.type, 'canvas:import');
  assert.ok(second.requestId > first.requestId); assert.deepEqual(h.last(), second);
  h.controller.dispose(); h.bridge.disconnect();
});

test('native JSON picker cancellation sends nothing and preserves settings and status', async () => {
  // Arrange
  const h = jsonHarness(), before = h.normal().length, status = h.fields.status.textContent, picker = h.fields.importFile;
  // Act
  h.fields.importFile.click(); h.fields.importFile.value = '';
  h.fields.importFile.value = undefined;
  // Assert
  assert.equal(h.normal().length, before); assert.equal(h.fields.importFile, picker);
  assert.equal(h.fields.executable.value, initial.executable); assert.equal(h.fields.status.textContent, status);
  h.controller.dispose(); h.bridge.disconnect();
});

for (const phase of ['importing', 'imported', 'error']) {
  test(`STATUS1 picker cancellation preserves ${phase} without becoming a new action`, async t => {
    // Arrange
    const h = jsonHarness(); t.after(() => { h.controller.dispose(); h.bridge.disconnect(); });
    h.bridge.importJson('/synthetic/input.json');
    if (phase !== 'importing') h.reply({ ...h.last(), type: 'canvas:reply', status: phase === 'imported' ? 'saved' : 'error',
      settings: initial, diagnosticCode: 'JSON_IMPORT_INVALID' });
    const status = h.fields.status.textContent, before = h.normal().length;
    // Act
    await h.select('');
    // Assert
    assert.notEqual(status, ''); assert.equal(h.fields.status.textContent, status);
    assert.equal(h.normal().length, before); assert.equal(h.fields.executable.value, initial.executable);
  });
}

for (const change of ['timeout', 'disconnect', 'reconnect']) {
  test(`JSON late saved reply cannot survive ${change}`, async () => {
    // Arrange
    const h = jsonHarness(); await h.select('/synthetic/old.json'); const request = h.last();
    // Act
    if (change === 'timeout') h.tick(15000);
    if (change === 'disconnect') h.bridge.disconnect();
    if (change === 'reconnect') h.ready({ ...initial, executable: '/current/program' });
    const before = h.normal().length, executable = h.fields.executable.value, status = h.fields.status.textContent;
    h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, executable: '/stale/program' } });
    // Assert
    assert.equal(h.normal().length, before);
    assert.equal(h.fields.executable.value, executable); assert.equal(h.fields.status.textContent, status);
    h.controller.dispose(); h.bridge.disconnect();
  });
}

for (const defect of ['context', 'inspectorId', 'requestId']) {
  test(`JSON direct import rejects a foreign ${defect} reply`, () => {
    // Arrange
    const h = harness(); h.ready(); const accepted = h.bridge.importJson('/synthetic/input.json'), request = h.last();
    const status = h.fields.status.textContent;
    // Act
    h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, executable: '/foreign/program' },
      [defect]: defect === 'requestId' ? request.requestId + 1 : 'foreign' });
    // Assert
    assert.equal(accepted, true); assert.equal(h.fields.executable.value, initial.executable);
    assert.equal(h.fields.status.textContent, status); assert.deepEqual(h.errors, []);
    h.controller.dispose(); h.bridge.disconnect();
  });
}

test('JSON pending import consumes edits and duplicate selection without queuing work', () => {
  // Arrange
  const h = harness(); h.ready();
  // Act
  const first = h.bridge.importJson('/synthetic/input.json'), edit = h.bridge.edit({ title: 'blocked' }), second = h.bridge.importJson('/synthetic/second.json');
  const request = h.last();
  h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: initial }); h.tick(200);
  const afterReply = h.normal().length, later = h.bridge.importJson('/synthetic/second.json');
  // Assert
  assert.equal(first, true); assert.equal(edit, false); assert.equal(second, false);
  assert.equal(later, true); assert.equal(h.normal().length, afterReply + 1);
  assert.equal(h.normal().filter(message => message.payload?.type === 'canvas:import').length, 2);
  assert.equal(h.normal().some(message => message.payload?.type === 'canvas:edit'), false);
  h.controller.dispose(); h.bridge.disconnect();
});

for (const resumeRequested of [true, false]) {
  test(`Stream inspector cannot edit saved intent ${resumeRequested} even inside a mixed configuration edit`, () => {
    // Arrange
    const h = harness(); h.ready({ ...initial, resumeRequested: true }); const before = h.normal().length;
    // Act
    const accepted = h.bridge.edit({ title: 'not saved', resumeRequested }, { immediate: true });
    // Assert
    assert.equal(accepted, false); assert.equal(h.normal().length, before); assert.equal(h.errors.at(-1), 'INVALID_SETTINGS');
    h.controller.dispose(); h.bridge.disconnect();
  });
}

test('repeat import results update controls successively; duplicate and reordered outcomes cannot revert them', () => {
  // Arrange: sequence ordering is a safety contract, not arrival-time deduplication.
  const h = harness(); h.ready(); const { request } = registerImport(h);
  const result = (sequence, executable, status = 'saved') => ({ ...request, type: 'canvas:script-result', importSequence: sequence, status, settings: { ...initial, executable } });
  // Act
  h.reply(result(1, '/synthetic/first.py')); const first = h.fields.executable.value;
  h.reply(result(3, '/synthetic/latest.py')); const status = h.fields.status.textContent;
  h.reply(result(2, '/synthetic/older.py')); h.reply(result(3, '/synthetic/duplicate.py', 'error'));
  // Assert
  assert.equal(first, '/synthetic/first.py'); assert.equal(h.fields.executable.value, '/synthetic/latest.py');
  assert.equal(status, 'Script imported. Press the key to run.'); assert.equal(h.fields.status.textContent, status);
  assert.deepEqual(h.errors, []); h.controller.dispose(); h.bridge.disconnect();
});

for (const defect of ['context', 'inspectorId', 'requestId', 'missing sequence', 'invalid sequence', 'unknown status']) {
  test(`import result rejects ${defect} without changing controls or status`, () => {
    // Arrange
    const h = harness(); h.ready(); const { request } = registerImport(h);
    const result = { ...request, type: 'canvas:script-result', importSequence: 1, status: 'saved', settings: { ...initial, executable: '/foreign.py' } };
    if (['context', 'inspectorId'].includes(defect)) result[defect] = 'foreign';
    if (defect === 'requestId') result.requestId++;
    if (defect === 'missing sequence') delete result.importSequence;
    if (defect === 'invalid sequence') result.importSequence = 1.5;
    if (defect === 'unknown status') result.status = 'PRIVATE_STATUS';
    const before = h.fields.status.textContent;
    // Act
    h.reply(result);
    // Assert
    assert.equal(h.fields.executable.value, initial.executable); assert.equal(h.fields.status.textContent, before);
    assert.deepEqual(h.errors, []); h.controller.dispose(); h.bridge.disconnect();
  });
}

test('Ask retains canonical token across registrations and receives it from a reopened owner claim', () => {
  // Arrange
  const h = harness(); h.ready(); const first = registerImport(h);
  // Act
  const second = registerImport(h, otherImportToken);
  const oldSocket = h.sockets[0]; h.connect(initial);
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'challenge', settings: initial });
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: initial, scriptToken: importToken, importSequence: 2 });
  const reopened = h.bridge.beginScriptImport(otherImportToken);
  // Assert
  assert.equal(first.selected, importToken); assert.equal(second.selected, importToken); assert.equal(reopened, importToken);
  assert.equal(h.last().changes.token, importToken); assert.equal(oldSocket.closed, true);
  assert.deepEqual(h.errors, []); h.controller.dispose(); h.bridge.disconnect();
});

for (const state of ['pending typing', 'sent edit', 'registration pending', 'disconnected', 'reconnected']) {
  test(`import results cannot overwrite ${state} or falsely acknowledge local edits`, () => {
    // Arrange
    const h = harness(); h.ready(); const { request } = registerImport(h), oldSocket = h.sockets[0];
    const result = { ...request, type: 'canvas:script-result', status: 'saved', importSequence: 1, settings: { ...initial, title: 'PRIVATE_REMOTE', executable: '/stale.py' } };
    // Act
    if (state === 'pending typing' || state === 'sent edit') {
      h.fields.title.value = 'local title'; if (state === 'sent edit') h.tick(200);
    }
    if (state === 'registration pending') h.bridge.beginScriptImport(otherImportToken);
    if (state === 'disconnected') h.bridge.disconnect();
    if (state === 'reconnected') h.ready({ ...initial, title: 'new session' });
    const before = { title: h.fields.title.value, path: h.fields.executable.value, status: h.fields.status.textContent };
    h.reply(result, oldSocket);
    const after = { title: h.fields.title.value, path: h.fields.executable.value, status: h.fields.status.textContent };
    const retry = h.bridge.beginScriptImport(otherImportToken);
    // Assert
    assert.deepEqual(after, before); assert.notEqual(after.title, 'PRIVATE_REMOTE');
    if (state !== 'reconnected') assert.equal(retry, false);
    h.controller.dispose(); h.bridge.disconnect();
  });
}

test('current import failure is fixed plaintext; a later success clears it without rendering supplied HTML', () => {
  // Arrange: fixture innerHTML assignment throws, including on untrusted result contents.
  const h = harness(); h.ready(); const { request } = registerImport(h);
  // Act
  h.reply({ ...request, type: 'canvas:script-result', importSequence: 1, status: 'error', diagnosticCode: '<script>PRIVATE</script>' });
  const failure = h.fields.status.textContent;
  h.reply({ ...request, type: 'canvas:script-result', importSequence: 2, status: 'saved', settings: { ...initial, title: '<script>PRIVATE</script>' } });
  // Assert
   assert.match(failure, /import.*confirm/i); assert.equal(failure.includes('PRIVATE'), false);
  assert.equal(h.fields.title.value, '<script>PRIVATE</script>'); assert.equal(h.fields.status.textContent, 'Script imported. Press the key to run.');
  assert.deepEqual(h.errors, ['SCRIPT_IMPORT_FAILED']); h.controller.dispose(); h.bridge.disconnect();
});

// S2: the SDK registration platform is connection-local, never a settings field.
test('TITLE-1 Stream inspector hydrates saved title only, repaints dynamic placeholder and debounces literal edits', () => {
  // Arrange
  const h = harness(); h.ready({ ...initial, executable: '/synthetic/report.PY' });
  const hydration = h.normal().filter(message => message.payload?.type === 'canvas:edit');
  const hint = h.fields.title.renderedHint;
  // Act
  h.fields.title.value = 'a/b\\c.txt'; const before = h.normal().length;
  h.tick(200); const request = h.last();
  h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, executable: '/synthetic/report.PY', title: 'a/b\\c.txt' } });
  h.fields.executable.value = '/synthetic/other.SH'; const changedHint = h.fields.title.renderedHint;
  h.fields.title.value = ''; h.tick(200); const cleared = h.last();
  // Assert
  assert.deepEqual(hydration, []); assert.equal(hint, 'report'); assert.equal(changedHint, 'other');
  assert.deepEqual(request.changes, { title: 'a/b\\c.txt' }); assert.ok(h.normal().length > before);
  assert.equal(h.fields.title.value, ''); assert.equal(cleared.changes.title, '');
  assert.deepEqual(h.errors, []); assert.equal(h.sockets.length, 1);
  h.controller.dispose(); h.bridge.disconnect();
});
test('TITLE-1 Stream inspector rejects invalid titles atomically and ignores old title acknowledgement after rebind', () => {
  // Arrange
  const h = harness(); h.ready({ ...initial, title: 'old' });
  h.fields.title.value = 'pending'; h.tick(200); const old = h.last(), socket = h.sockets[0];
  // Act
  h.ready({ ...initial, executable: '/new.py', title: 'new binding' });
  h.reply({ ...old, type: 'canvas:reply', status: 'saved', settings: { ...initial, title: 'stale' } }, socket);
  const before = h.normal().length;
  const rejected = [null, 42, {}, 'bad\0title', 'x'.repeat(8193)].map(title => h.bridge.edit({ title, themeColor: '#abcdef' }));
  h.tick(200);
  // Assert
  assert.equal(h.fields.title.value, 'new binding'); assert.equal(h.fields.title.renderedHint, 'new');
  assert.deepEqual(rejected, Array(5).fill(false)); assert.equal(h.normal().length, before);
  assert.deepEqual(h.errors, Array(5).fill('TITLE_INVALID'));
  assert.equal(h.fields.status.textContent.includes('bad'), false);
  h.controller.dispose(); h.bridge.disconnect();
});

test('argument projection follows Windows to Mac and back registration, ignoring stale replies without saves', () => {
  // Arrange: multiline stored text forces read-only parsing and one-line projection.
  const h = harness(), argsText = 'two\\ words\n--flag';
  const windows = { executable: 'C:/program', argsText }, mac = { executable: '/program', argsText };
  const windowsInfo = JSON.stringify({ application: { platform: 'windows' } });
  // Act
  h.ready(windows, windowsInfo);
  const first = parseArguments(h.fields.argsText.value, 'win32'), oldSocket = h.sockets[0], oldReply = h.last();
  h.ready(mac, JSON.stringify({ application: { platform: 'mac' } }));
  h.reply({ ...oldReply, type: 'canvas:reply', status: 'saved', settings: windows }, oldSocket);
  const second = parseArguments(h.fields.argsText.value, 'posix');
  h.ready(windows, windowsInfo);
  const third = parseArguments(h.fields.argsText.value, 'win32');
  // Assert
  assert.deepEqual(first, ['two\\', 'words', '--flag']); assert.deepEqual(second, ['two words', '--flag']);
  assert.deepEqual(third, first); assert.equal(oldSocket.closed, true);
  assert.equal(/[\r\n]/.test(h.fields.argsText.value), false); assert.deepEqual(h.errors, []);
  assert.equal(h.sockets.flatMap(socket => socket.sent).some(message => message.event === 'setSettings' || message.payload?.type === 'canvas:edit'), false);
  assert.equal(windows.argsText, argsText); assert.equal(mac.argsText, argsText);
  h.controller.dispose(); h.bridge.disconnect();
});

test('Windows Stream inspector keeps malformed argument text invalid instead of projecting legacy argv', () => {
  // Arrange
  const h = harness(), settings = { executable: 'C:/program', args: ['legacy'], argsText: '"private\nunterminated' };
  // Act
  h.ready(settings, JSON.stringify({ application: { platform: 'windows' } }));
  // Assert
  assert.equal(h.fields.argsText.value, undefined); assert.ok(h.errors.includes('ARGS_TEXT_INVALID'));
  assert.equal(h.normal().some(message => message.payload?.type === 'canvas:edit'), false);
  assert.equal(h.fields.status.textContent.includes('private'), false);
  h.controller.dispose(); h.bridge.disconnect();
});

test('Windows inspector accepts drive picker immediately, keeps text debounce and rejects nonlocal paths', () => {
  // Arrange
  const h = harness(), settings = { executable: 'C:/old.EXE', argsText: '', cwd: '' };
  h.ready(settings, JSON.stringify({ application: { platform: 'windows' } }));
  const hydrationEdits = h.normal().filter(message => message.payload?.type === 'canvas:edit');
  // Act
  h.fields.executable.value = String.raw`C:\folder\é report.EXE`;
  const picker = h.last();
  h.reply({ ...picker, type: 'canvas:reply', status: 'saved', settings: { ...settings, executable: String.raw`C:\folder\é report.EXE` } });
  const beforeText = h.normal().length;
  h.fields.argsText.value = String.raw`'C:\literal\arg' ''`; h.fields.cwd.value = 'D:/work';
  const beforeDebounce = h.normal().length; h.tick(200); const text = h.last();
  const beforeInvalid = h.normal().length;
  for (const path of ['', 'C:relative', '/posix/program', String.raw`\\server\share\program`, String.raw`\\?\C:\program`]) h.fields.executable.value = path;
  // Assert
  assert.deepEqual(hydrationEdits, []); assert.equal(h.bridge.getConnectionState().platform, 'win32');
  assert.deepEqual(picker.changes, { executable: String.raw`C:\folder\é report.EXE` });
  assert.equal(beforeDebounce, beforeText); assert.deepEqual(text.changes, { argsText: String.raw`'C:\literal\arg' ''`, cwd: 'D:/work' });
  assert.equal(h.normal().length, beforeInvalid); assert.equal(h.fields.executable.value, String.raw`C:\folder\é report.EXE`);
  assert.deepEqual(h.errors, Array(5).fill('INVALID_EXECUTABLE'));
  assert.equal(h.sockets.length, 1); assert.equal(h.sockets[0].sent[0].uuid, 'pi-id');
  assert.equal(text.context, 'key-context'); assert.equal(text.inspectorId, 'test-inspector');
  assert.equal(h.sockets[0].sent.some(message => message.event === 'setSettings'), false);
});
for (const info of ['{}', '{bad json', JSON.stringify({ application: { platform: 'mac' } }), JSON.stringify({ application: { platform: 'win32' } })]) {
  test('reconnecting from Windows to missing, malformed or non-Windows registration resets path authority', () => {
    // Arrange
    const h = harness(); h.ready({ executable: 'C:/old', argsText: '' }, JSON.stringify({ application: { platform: 'windows' } }));
    const oldSocket = h.sockets[0]; h.fields.executable.value = 'D:/pending'; const oldReply = h.last();
    // Act
    h.ready(initial, info); const count = h.normal().length;
    h.fields.executable.value = 'C:/must-reject';
    h.reply({ ...oldReply, type: 'canvas:reply', status: 'saved', settings: { executable: 'C:/stale', argsText: '' } }, oldSocket);
    h.fields.executable.value = '/synthetic/new';
    // Assert
    assert.equal(oldSocket.closed, true); assert.equal(h.bridge.getConnectionState().platform, 'posix');
    assert.equal(h.normal().length, count + 1); assert.deepEqual(h.last().changes, { executable: '/synthetic/new' });
    assert.equal(h.fields.executable.value, '/synthetic/new'); assert.deepEqual(h.errors, ['INVALID_EXECUTABLE']);
  });
}

// Real projection/controller/bridge; only DOM, transport and clock are doubles.
for (const [platform, executable, cwd, hint] of [
  ['windows', String.raw`C:\synthetic\report.EXE`, String.raw`D:\synthetic\work`, String.raw`C:\absolute\path\to\working-directory`],
  ['mac', '/synthetic/report', '/synthetic/work', '/absolute/path/to/working-directory'],
]) {
  test(`${platform} source inspector starts with an attribute-only cwd control and hydrates stored fields without writes`, () => {
    // Arrange
    const settings = { executable, argsText: '"two words" ""', cwd, runRequested: true };
    const original = structuredClone(settings);
    let h;
    // Act
    const startup = () => { h = harness(); h.ready(settings, JSON.stringify({ application: { platform } })); };
    // Assert: the former plain-string property assignment aborts this startup.
    assert.doesNotThrow(startup);
    assert.equal(h.fields.executable.value, executable); assert.equal(h.fields.argsText.value, settings.argsText); assert.equal(h.fields.cwd.value, cwd);
    assert.equal(h.fields.cwd.renderedHint, hint); assert.equal(h.sockets.length, 1); assert.deepEqual(h.errors, []);
    assert.equal(h.sockets[0].sent.some(message => message.event === 'setSettings' || message.payload?.type === 'canvas:edit'), false);
    assert.deepEqual(settings, original);
  });
}
test('cwd boundary rejects plain placeholder property text and paints attribute text only after an explicit update', () => {
  // Arrange
  const field = controls().cwd, original = field.renderedHint, hint = String.raw`C:\absolute\path\to\working-directory`;
  // Act
  let rejected; try { field.placeholder = hint; } catch (error) { rejected = error; }
  field.setAttribute('placeholder', hint); const beforeRender = field.renderedHint; field.requestUpdate();
  // Assert: keep the regression double strict without recreating SDPI/Lit internals.
  assert.ok(rejected instanceof TypeError); assert.equal(beforeRender, original); assert.equal(field.renderedHint, hint);
});
test('synchronous preconnection hydration projects legacy argv without edits or writes', () => {
  // Arrange
  const h = harness();
  const args = ['', 'two words', 'é😀', '$(literal); * | >'];
  const settings = { executable: '/program', args, cwd: '', runRequested: true };
  const original = structuredClone(settings);
  // Act
  h.bridge.hydrate(settings);
  // Assert
  assert.deepEqual(parseArguments(h.fields.argsText.value), args);
  assert.deepEqual(settings, original);
  assert.deepEqual(h.sockets, []);
  assert.deepEqual(h.statuses, []);
  assert.equal(h.timers.size, 0);
});

test('new empty arguments hydrate without writing an invented value', () => {
  // Arrange
  const h = harness();
  // Act
  h.bridge.hydrate({});
  // Assert
  assert.equal(h.fields.argsText.value, '');
  assert.deepEqual(h.statuses, []);
  assert.equal(h.timers.size, 0);
});

test('malformed legacy remains intact and gives a fixed diagnosis without guessed arguments', () => {
  // Arrange
  const h = harness();
  const settings = { executable: '/program', args: 'private-invalid-legacy' };
  const original = structuredClone(settings);
  // Act
  h.bridge.hydrate(settings);
  // Assert
  assert.deepEqual(settings, original);
  assert.equal(h.fields.argsText.value, undefined);
  assert.deepEqual(h.errors, ['ARGS_JSON_INVALID']);
   assert.match(h.fields.status.textContent, /arguments/i);
   assert.equal(h.fields.status.textContent.includes('private-invalid-legacy'), false);
  assert.deepEqual(h.sockets, []);
});

test('one socket registers and claims ownership without hydration edits', () => {
  // Arrange
  const h = harness();
  // Act
  h.ready();
  // Assert
  assert.equal(h.sockets.length, 1);
  assert.equal(h.sockets[0].url, 'ws://127.0.0.1:12345');
  assert.deepEqual(h.sockets[0].sent[0], { event: 'registerPropertyInspector', uuid: 'pi-id' });
  assert.deepEqual(h.normal().slice(1).map(message => message.payload.type), ['canvas:hello', 'canvas:claim']);
  assert.deepEqual(traceMessages(h.sockets[0]), []);
  assert.equal(h.sockets[0].sent.some(message => message.event === 'setSettings'), false);
  assert.equal(h.fields.status.textContent, '');
  assert.deepEqual(h.errors, []);
});

test('ordinary text edits coalesce into narrow latest-value autosave', () => {
  // Arrange
  const h = harness(); h.ready();
  const before = h.normal().length;
  // Act
  h.fields.argsText.value = 'first';
  h.fields.argsText.value = '"daily report" ""';
  h.fields.cwd.value = '/work';
  const beforeTick = h.normal().length;
  h.tick(200);
  // Assert
  assert.equal(beforeTick, before);
  assert.equal(h.normal().length, before + 1);
  assert.equal(h.last().type, 'canvas:edit');
  assert.deepEqual(h.last().changes, { argsText: '"daily report" ""', cwd: '/work' });
  assert.equal(h.fields.status.textContent, 'Saving…');
  assert.equal(h.statuses.at(-1), 'saving');
});

test('absolute picker sends immediately while invalid selections retain previous path', () => {
  // Arrange
  const h = harness(); h.ready();
  // Act
  h.fields.executable.value = '/selected folder/program';
  const selectedRequest = h.last();
  const count = h.normal().length;
  for (const invalid of ['program', 'relative/program', '~/program', '', 'private\0']) h.fields.executable.value = invalid;
  // Assert
  assert.deepEqual(selectedRequest.changes, { executable: '/selected folder/program' });
  assert.equal(h.normal().length, count);
  assert.equal(h.fields.executable.value, '/selected folder/program');
  assert.deepEqual(h.errors, Array(5).fill('INVALID_EXECUTABLE'));
   assert.match(h.fields.status.textContent, /program.*full path/i);
});

test('late acknowledgment cannot overwrite newer pending typing or claim it saved', () => {
  // Arrange
  const h = harness(); h.ready();
  h.fields.argsText.value = 'first'; h.tick(200);
  const old = h.last();
  // Act
  h.fields.argsText.value = 'second still typing';
  h.reply({ ...old, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'first' } });
  h.tick(200); // P4: only B's trailing deadline, not A's acknowledgment, makes B eligible.
  const next = h.last();
  const statusBeforeNextAck = h.statuses.at(-1);
  const textBeforeNextAck = h.fields.argsText.value;
  h.reply({ ...next, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'second still typing' } });
  // Assert
  assert.equal(textBeforeNextAck, 'second still typing');
  assert.equal(statusBeforeNextAck, 'saving');
  assert.deepEqual(next.changes, { argsText: 'second still typing' });
  assert.equal(h.fields.argsText.value, 'second still typing');
  assert.equal(h.statuses.at(-1), 'saved');
});

for (const foreign of ['context', 'inspectorId', 'requestId']) {
  test(`foreign ${foreign} acknowledgment cannot alter current controls/status`, () => {
    // Arrange
    const h = harness(); h.ready();
    h.fields.argsText.value = 'local typing'; h.tick(200);
    const request = h.last();
    const payload = { ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'foreign' }, [foreign]: foreign === 'requestId' ? request.requestId + 1 : 'foreign-key' };
    // Act
    h.reply(payload);
    // Assert
    assert.equal(h.fields.argsText.value, 'local typing');
    assert.equal(h.statuses.at(-1), 'saving');
    assert.deepEqual(h.errors, []);
  });
}

test('older request reply cannot replace acknowledged newest edit', () => {
  // Arrange
  const h = harness(); h.ready();
  h.fields.argsText.value = 'first'; h.bridge.flush(); const old = h.last();
  h.fields.argsText.value = 'second'; h.bridge.flush(); const latest = h.last();
  // Act
  h.reply({ ...latest, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'second' } });
  h.reply({ ...old, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'first' } });
  // Assert
  assert.equal(h.fields.argsText.value, 'second');
  assert.equal(h.statuses.at(-1), 'saved');
  assert.deepEqual(h.errors, []);
});

test('reply timeout reports unconfirmed settings and late saved reply is ignored', () => {
  // Arrange
  const h = harness(); h.ready();
  h.fields.argsText.value = 'local'; h.bridge.flush();
  const request = h.last();
  // Act
  h.tick(15_000);
  h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'late' } });
  // Assert
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']);
  assert.equal(h.statuses.at(-1), 'error');
   assert.match(h.fields.status.textContent, /confirm.*save/i);
  assert.equal(h.fields.argsText.value, 'local');
});

test('send failure is redacted and never displayed as saved', () => {
  // Arrange
  const h = harness(); h.ready();
  h.sockets[0].send = () => { throw new Error('private transport details'); };
  // Act
  h.fields.argsText.value = 'private argv'; h.bridge.flush();
  // Assert
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']);
  assert.equal(h.statuses.at(-1), 'error');
  assert.equal(h.fields.status.textContent.includes('private'), false);
});

test('untrusted error replies expose only allowlisted inspector diagnosis', () => {
  // Arrange
  const h = harness(); h.ready();
  h.fields.argsText.value = 'local'; h.bridge.flush();
  // Act
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'error', diagnosticCode: '<script>private-stderr</script>' });
  // Assert
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']);
   assert.match(h.fields.status.textContent, /confirm.*save/i);
   assert.equal(h.fields.status.textContent.includes('private-stderr'), false);
});

test('reconnection changes inspector session and ignores old socket callbacks', () => {
  // Arrange
  const h = harness(); h.ready();
  const oldSocket = h.sockets[0], old = h.last();
  // Act
  h.connect({ ...initial, argsText: 'new context' }, 'new-context');
  const current = h.last();
  h.reply({ ...old, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'old context' } }, oldSocket);
  oldSocket.onerror();
  // Assert
  assert.equal(oldSocket.closed, true);
  assert.notEqual(current.inspectorId, old.inspectorId);
  assert.equal(h.fields.argsText.value, 'new context');
  assert.deepEqual(h.errors, []);
});

test('disconnect and controller disposal prevent queued and subsequent edits', () => {
  // Arrange
  const h = harness(); h.ready();
  h.fields.argsText.value = 'pending';
  const count = h.normal().length;
  // Act
  h.controller.dispose(); h.bridge.disconnect();
  h.fields.argsText.value = 'after disposal'; h.tick(200);
  // Assert
  assert.equal(h.normal().length, count);
  assert.equal(h.sockets[0].closed, true);
  assert.equal(h.timers.size, 0);
});

test('built browser entry replaces vendor connection wrapper and opens only one mocked socket', () => {
  // Arrange
  const script = readFileSync(new URL('../git.renaudcerrato.deckforge.sdPlugin/ui/run.js', import.meta.url), 'utf8');
  const fixture = createInspectorFixture(readFileSync(new URL('../git.renaudcerrato.deckforge.sdPlugin/ui/run.html', import.meta.url), 'utf8'));
  const fields = fixture.fields, sockets = [], timers = new Map(), events = new Map();
  let chained = 0, timerId = 0;
  const window = { connectElgatoStreamDeckSocket() { chained++; }, addEventListener(type, callback) { events.set(type, callback); } };
  const document = { readyState: 'complete', addEventListener() {}, getElementById: fixture.getElementById };
  class Socket {
    constructor(url) { this.url = url; this.readyState = 0; this.sent = []; sockets.push(this); }
    send(text) { this.sent.push(JSON.parse(text)); }
    close() { this.closed = true; }
  }
  // Act: vendor, actual sockets, SDK, host and profiles are deliberately absent.
  const context = { window, document, WebSocket: Socket, TextEncoder, setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; }, clearTimeout(id) { timers.delete(id); } };
  runInNewContext(script, context, { timeout: 1_000 });
  window.connectElgatoStreamDeckSocket('12345', 'pi-id', 'registerPropertyInspector', '{}', JSON.stringify({ context: 'key', action: 'git.renaudcerrato.deckforge.stream', payload: { settings: initial } }));
  sockets[0].readyState = 1; sockets[0].onopen();
  events.get('unload')();
  // Assert
  assert.equal(chained, 0);
  assert.equal(sockets.length, 1);
  assert.deepEqual(normalMessages(sockets[0]).map(message => message.event), ['registerPropertyInspector', 'sendToPlugin']);
  assert.deepEqual(traceMessages(sockets[0]), []);
  assert.equal(sockets[0].sent[1].payload.type, 'canvas:hello');
  assert.equal(fields.argsText.value, 'old');
  assert.equal(sockets[0].closed, true);
  assert.equal(timers.size, 0);
});

const newlineArgv = ['LF\nvalue', 'CR\rvalue', 'CRLF\r\nvalue', "quote'\\\nUnicodeé😀", '\\n', '\\r', ''];
for (const [label, argumentSettings] of [
  ['array', { args: newlineArgv }],
  ['JSON', { args: JSON.stringify(newlineArgv) }],
  ['raw multiline text', { argsText: "'LF\nvalue' 'CR\rvalue' 'CRLF\r\nvalue' \"quote'\\\\\nUnicodeé😀\" '\\n' '\\r' ''", args: ['retained legacy'] }],
]) {
  test(`${label} newline arguments survive native render and ordinary editing/autosave`, () => {
    // Arrange
    const h = harness();
    const settings = { executable: '/program', cwd: '', runRequested: true, ...argumentSettings };
    const original = structuredClone(settings);
    const projected = getInspectorConfiguration(settings).argsText;
    // Act
    h.ready(settings);
    const rendered = h.fields.argsText.value;
    const editsBefore = h.sockets[0].sent.filter(message => message.payload?.type === 'canvas:edit');
    h.fields.argsText.userEdit(`${rendered} --append\r\n`);
    h.tick(200);
    const edit = h.last();
    // Assert
    assert.equal(/[\r\n]/.test(projected), false);
    assert.equal(rendered, projected);
    assert.deepEqual(parseArguments(rendered), newlineArgv);
    assert.deepEqual(editsBefore, []);
    assert.equal(h.fields.argsText.value, `${rendered} --append`);
    assert.deepEqual(parseArguments(edit.changes.argsText), [...newlineArgv, '--append']);
    assert.deepEqual(settings, original);
  });
}

test('native input strips actual CR/LF on render and edit, making raw projection unsafe', () => {
  // Arrange
  const native = controls().argsText;
  // Act
  native.value = 'a\r\nb\rc\nd';
  const rendered = native.value;
  native.userEdit('next\nvalue\r');
  // Assert
  assert.equal(rendered, 'abcd');
  assert.equal(native.value, 'nextvalue');
});

test('invalid multiline stored text is diagnosed without hydration edits or guessed valid text', () => {
  // Arrange
  const h = harness();
  const settings = { executable: '/program', argsText: "'private\nunterminated", args: ['preserved'] };
  const original = structuredClone(settings);
  // Act
  h.bridge.hydrate(settings);
  // Assert
  assert.equal(h.fields.argsText.value, undefined);
  assert.deepEqual(h.errors, ['ARGS_TEXT_INVALID']);
  assert.deepEqual(h.sockets, []);
  assert.deepEqual(settings, original);
});

// These are authorized synthetic strings only: neither executable is accessed or run.
const newSelection = '/synthetic/new-program.py';
const oldSelection = '/synthetic/old-program.py';
const oldSnapshot = { executable: oldSelection, argsText: '', cwd: '', runRequested: false };

test('picker edit before first SDK callback survives old initial/challenge/claim hydration and saves once', () => {
  // Arrange
  const h = harness();
  const original = structuredClone(oldSnapshot);
  // Act
  h.fields.executable.userEdit(newSelection);
  const beforeConnect = h.fields.executable.value;
  h.connect(oldSnapshot);
  const afterInitial = h.fields.executable.value;
  const hello = h.last();
  h.reply({ ...hello, type: 'canvas:reply', status: 'challenge', token: 'opaque-token', settings: oldSnapshot });
  const afterChallenge = h.fields.executable.value;
  const claim = h.last();
  const editsBeforeReady = h.normal().filter(message => message.payload?.type === 'canvas:edit');
  h.reply({ ...claim, type: 'canvas:reply', status: 'saved', settings: oldSnapshot });
  const afterClaim = h.fields.executable.value;
  const edit = h.last();
  const canonicalHostSettings = { ...oldSnapshot, ...edit.changes };
  h.reply({ ...edit, type: 'canvas:reply', status: 'saved', settings: canonicalHostSettings });
  h.bridge.flush(); h.bridge.flush();
  const launchInput = validateSettings(canonicalHostSettings);
  // Assert: matching fake host readback proves configuration only, not launch/durability.
  assert.deepEqual([beforeConnect, afterInitial, afterChallenge, afterClaim, h.fields.executable.value], Array(5).fill(newSelection));
  assert.deepEqual(editsBeforeReady, []);
  assert.deepEqual(edit.changes, { executable: newSelection });
  const requests = h.normal().filter(message => message.event === 'sendToPlugin').map(message => message.payload);
  assert.deepEqual(requests.map(request => request.type), ['canvas:hello', 'canvas:claim', 'canvas:edit']);
  assert.equal(new Set(requests.map(request => request.requestId)).size, requests.length);
  assert.ok(requests.every((request, index) => Number.isSafeInteger(request.requestId)
    && (index === 0 || request.requestId > requests[index - 1].requestId)
    && request.context === 'key-context' && request.inspectorId === edit.inspectorId));
  assert.equal(launchInput.executable, newSelection);
  assert.equal(h.statuses.at(-1), 'saved');
  assert.deepEqual(oldSnapshot, original);
  assert.deepEqual(traceMessages(h.sockets[0]), []);
  assert.equal(h.sockets.length, 1);
});

test('invalid initial JSON, port and identity do not discard preconnection accepted picker edit', () => {
  // Arrange
  const h = harness();
  h.fields.executable.userEdit(newSelection);
  const validInfo = JSON.stringify({ context: 'key-context', action: 'git.renaudcerrato.deckforge.stream', payload: { settings: oldSnapshot } });
  // Act
  h.bridge.connect('12345', 'pi-id', 'registerPropertyInspector', '{}', '{invalid');
  h.bridge.connect('0', 'pi-id', 'registerPropertyInspector', '{}', validInfo);
  h.bridge.connect('12345', 'pi-id', 'registerPropertyInspector', '{}', JSON.stringify({ payload: { settings: oldSnapshot } }));
  const beforeValid = h.fields.executable.value;
  const socketsBeforeValid = h.sockets.length;
  h.ready(oldSnapshot);
  const edit = h.last();
  // Assert
  assert.equal(beforeValid, newSelection);
  assert.equal(socketsBeforeValid, 0);
  assert.equal(h.fields.executable.value, newSelection);
  assert.deepEqual(edit.changes, { executable: newSelection });
  assert.equal(h.normal().filter(message => message.payload?.type === 'canvas:edit').length, 1);
  assert.equal(h.errors.length, 3);
  assert.deepEqual(traceMessages(h.sockets[0]), []);
});

test('valid binding then different-key reconnect drops pending old selection and acknowledgments without diagnostic traffic', () => {
  // Arrange
  const h = harness();
  h.connect(oldSnapshot, 'old-key');
  h.fields.executable.userEdit(newSelection);
  const oldSocket = h.sockets[0], oldRequest = h.last();
  const oldBinding = h.bridge.getConnectionState();
  const nextSettings = { ...initial, executable: '/new-key/program' };
  // Act
  h.connect(nextSettings, 'new-key');
  h.reply({ ...oldRequest, type: 'canvas:reply', status: 'saved', settings: { ...oldSnapshot, executable: newSelection } }, oldSocket);
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'new-token', settings: nextSettings });
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: nextSettings });
  h.bridge.flush(); h.bridge.flush();
  const newSocket = h.sockets[1];
  const newBinding = h.bridge.getConnectionState();
  h.connect(nextSettings, 'new-key');
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'third-token', settings: nextSettings });
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: nextSettings });
  // Assert
  assert.equal(oldSocket.closed, true);
  assert.equal(h.fields.executable.value, nextSettings.executable);
  assert.equal(h.sockets.slice(1).some(socket => normalMessages(socket).some(message => message.payload?.type === 'canvas:edit')), false);
  assert.equal(newBinding.context, 'new-key');
  assert.notEqual(newBinding.inspectorId, oldBinding.inspectorId);
  assert.notEqual(newBinding.version, oldBinding.version);
  assert.ok(newSocket.sent.filter(message => message.event === 'sendToPlugin').every(message => message.payload.context === 'new-key'));
  assert.ok(h.sockets.every(socket => traceMessages(socket).length === 0));
  assert.equal(JSON.stringify(h.sockets.slice(1).map(socket => socket.sent)).includes(newSelection), false);
  assert.deepEqual(h.errors, []);
});

test('valid identity with failed initial hydration still binds and cannot carry edits to a later key', () => {
  // Arrange
  const h = harness();
  h.fields.executable.userEdit(newSelection);
  // Act
  h.bridge.connect('12345', 'pi-id', 'registerPropertyInspector', '{}', JSON.stringify({ context: 'first-key', action: 'git.renaudcerrato.deckforge.stream', payload: { settings: [] } }));
  const socketsAfterFailure = h.sockets.length;
  const failedBinding = h.bridge.getConnectionState();
  h.connect({ ...initial, executable: '/later-key/program' }, 'later-key');
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'token', settings: { ...initial, executable: '/later-key/program' } });
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: { ...initial, executable: '/later-key/program' } });
  // Assert
  assert.equal(socketsAfterFailure, 0);
  assert.equal(h.fields.executable.value, '/later-key/program');
  assert.equal(h.normal().some(message => message.payload?.type === 'canvas:edit'), false);
  const newBinding = h.bridge.getConnectionState();
  assert.equal(newBinding.context, 'later-key');
  assert.notEqual(newBinding.inspectorId, failedBinding.inspectorId);
  assert.notEqual(newBinding.version, failedBinding.version);
  assert.ok(h.sockets[0].sent.filter(message => message.event === 'sendToPlugin').every(message => message.payload.context === 'later-key'));
  assert.deepEqual(traceMessages(h.sockets[0]), []);
  assert.equal(JSON.stringify(h.sockets[0].sent).includes(newSelection), false);
});

test('preclaim local observations do not send diagnostics, advance request IDs or write settings', () => {
  // Arrange
  const h = harness();
  // Act
  h.connect(initial);
  const hello = h.last();
  const timerKeysBefore = [...h.timers.keys()];
  for (let index = 0; index < 5; index++) h.bridge.getConnectionState();
  const beforeClaim = h.last();
  const timerKeysAfter = [...h.timers.keys()];
  const sentBeforeClaim = traceMessages(h.sockets[0]);
  h.reply({ ...hello, type: 'canvas:reply', status: 'challenge', token: 'secret-token', settings: initial });
  const claim = h.last();
  h.reply({ ...claim, type: 'canvas:reply', status: 'saved', settings: initial });
  // Assert
  assert.deepEqual(beforeClaim, hello);
  assert.deepEqual(timerKeysAfter, timerKeysBefore);
  assert.ok(Number.isSafeInteger(hello.requestId) && Number.isSafeInteger(claim.requestId));
  assert.ok(claim.requestId > hello.requestId);
  assert.equal(claim.context, hello.context); assert.equal(claim.inspectorId, hello.inspectorId);
  assert.deepEqual(sentBeforeClaim, []);
  assert.deepEqual(h.normal().slice(1).map(message => message.payload.type), ['canvas:hello', 'canvas:claim']);
  assert.equal(h.sockets[0].sent.some(message => message.event === 'setSettings'), false);
  assert.equal(JSON.stringify(traceMessages(h.sockets[0])).includes('secret-token'), false);
});

test('repeated preconnection hydration does not buffer diagnostic traffic or invent edits', () => {
  // Arrange
  const h = harness();
  // Act
  for (let index = 0; index < 80; index++) h.bridge.hydrate({ ...initial, executable: `/queued/${index}` });
  h.connect(initial);
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'token', settings: initial });
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: initial });
  // Assert
  assert.deepEqual(traceMessages(h.sockets[0]), []);
  assert.equal(JSON.stringify(h.sockets[0].sent).includes('/queued/'), false);
  assert.equal(h.fields.executable.value, initial.executable);
  assert.equal(h.normal().some(message => message.payload?.type === 'canvas:edit'), false);
  assert.deepEqual(h.errors, []);
});

test('throwing local connection observer cannot reject picker selection or change save correlation', () => {
  // Arrange
  const h = harness({ onConnectionState() { throw new Error('observer failure'); } });
  // Act
  h.fields.executable.userEdit(newSelection);
  h.ready(oldSnapshot);
  const edit = h.last();
  h.reply({ ...edit, type: 'canvas:reply', status: 'saved', settings: { ...oldSnapshot, executable: newSelection } });
  // Assert
  const requests = h.normal().filter(message => message.event === 'sendToPlugin').map(message => message.payload);
  assert.deepEqual(requests.map(request => request.type), ['canvas:hello', 'canvas:claim', 'canvas:edit']);
  assert.equal(new Set(requests.map(request => request.requestId)).size, requests.length);
  assert.ok(requests.every((request, index) => Number.isSafeInteger(request.requestId)
    && (index === 0 || request.requestId > requests[index - 1].requestId)
    && request.context === edit.context && request.inspectorId === edit.inspectorId));
  assert.deepEqual(edit.changes, { executable: newSelection });
  assert.equal(h.fields.executable.value, newSelection);
  assert.equal(h.statuses.at(-1), 'saved');
  assert.deepEqual(h.errors, []);
});

test('transport rejecting diagnostic envelopes still permits correlated configuration saves without extra traffic', () => {
  // Arrange
  const h = harness(); h.connect(initial);
  const socket = h.sockets[0], originalSend = socket.send;
  const hello = h.last(), timerKeys = [...h.timers.keys()];
  socket.send = function(text) { if (JSON.parse(text).payload?.type === 'canvas:trace') throw new Error('trace-only failure'); originalSend.call(this, text); };
  // Act
  h.bridge.getConnectionState();
  const requestAfterFailure = h.last(), timersAfterFailure = [...h.timers.keys()];
  h.reply({ ...hello, type: 'canvas:reply', status: 'challenge', token: 'token', settings: initial });
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: initial });
  h.fields.executable.userEdit(newSelection);
  const edit = h.last();
  h.reply({ ...edit, type: 'canvas:reply', status: 'saved', settings: { ...initial, executable: newSelection } });
  // Assert
  assert.deepEqual(requestAfterFailure, hello);
  assert.deepEqual(timersAfterFailure, timerKeys);
  assert.ok(Number.isSafeInteger(edit.requestId) && edit.requestId > hello.requestId);
  assert.equal(edit.context, hello.context); assert.equal(edit.inspectorId, hello.inspectorId);
  assert.deepEqual(edit.changes, { executable: newSelection });
  assert.equal(h.statuses.at(-1), 'saved');
  assert.deepEqual(h.errors, []);
  assert.equal(h.normal().filter(message => message.payload?.type === 'canvas:edit').length, 1);
  assert.deepEqual(traceMessages(socket), []);
});

test('configuration envelopes route by PI registration UUID while payload and reply guards use action context', () => {
  // Arrange
  const h = harness(); h.ready();
  // Act
  h.fields.executable.userEdit(newSelection);
  const edit = h.last();
  h.reply({ ...edit, type: 'canvas:reply', context: 'pi-id', status: 'saved', settings: { ...initial, executable: '/wrong-reply/program' } });
  const statusAfterWrongContext = h.statuses.at(-1);
  h.reply({ ...edit, type: 'canvas:reply', status: 'saved', settings: { ...initial, executable: newSelection } });
  // Assert
  const envelopes = h.sockets[0].sent.filter(message => message.event === 'sendToPlugin');
  assert.ok(envelopes.length > 0);
  assert.ok(envelopes.every(message => message.context === 'pi-id' && message.payload.context === 'key-context' && message.action === 'git.renaudcerrato.deckforge.stream'));
  assert.equal(envelopes.some(message => message.payload.type === 'canvas:trace'), false);
  assert.equal(statusAfterWrongContext, 'saving');
  assert.equal(h.fields.executable.value, newSelection);
  assert.equal(h.statuses.at(-1), 'saved');
});

test('local connection observations retain controller identity without sending diagnostic socket traffic', () => {
  // Arrange
  const h = harness();
  const before = h.bridge.getConnectionState();
  // Act
  h.connect(initial);
  const helloState = h.bridge.getConnectionState();
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'secret-token', settings: initial });
  const claimState = h.bridge.getConnectionState();
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: initial });
  const readyState = h.bridge.getConnectionState();
  // Assert
  assert.equal(before.bindingValid, false);
  assert.equal(helloState.bindingValid, true);
  assert.equal(helloState.actionUuid, 'git.renaudcerrato.deckforge.stream');
  assert.equal(helloState.context, 'key-context');
  assert.equal(helloState.platform, 'posix');
  assert.equal(claimState.inspectorId, helloState.inspectorId);
  assert.equal(readyState.version, helloState.version);
  assert.equal(h.statuses.at(-1), 'saved');
  assert.equal(JSON.stringify(readyState).includes('secret-token'), false);
  assert.ok(h.connections.some(state => state.bindingValid && state.context === 'key-context'));
  assert.deepEqual(h.sockets[0].sent.slice(1).map(message => message.payload.type), ['canvas:hello', 'canvas:claim']);
  assert.deepEqual(traceMessages(h.sockets[0]), []);
});

test('S33 unchanged exported connection snapshots do not notify on edits, sends or stale/matching replies', () => {
  // Arrange: request bookkeeping is not part of the exported identity/platform snapshot.
  const h = harness(); h.ready(); const established = structuredClone(h.connections);
  // Act
  h.fields.argsText.value = 'local'; h.tick(200); const request = h.last();
  h.reply({ ...request, type: 'canvas:reply', context: 'foreign', status: 'saved', settings: initial });
  h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'local' } });
  h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: initial });
  h.tick(15000);
  const observed = structuredClone(h.connections), value = h.fields.argsText.value, status = h.statuses.at(-1);
  h.controller.dispose(); h.bridge.disconnect();
  // Assert: real save/hydration still happens without an unchanged identity notification.
  assert.deepEqual(observed, established);
  assert.equal(value, 'local'); assert.equal(status, 'saved'); assert.deepEqual(h.errors, []);
});

test('S33 changed binding is observed before its settings hydrate, including same-key session resets', () => {
  // Arrange: callbacks are public observer boundaries; projection and binding logic remain real.
  const observations = [], hydrations = []; let current;
  const h = harness({
    onConnectionState(snapshot) { current = snapshot; observations.push(structuredClone(snapshot)); },
    onSettings(configuration) { hydrations.push({ argsText: configuration.argsText, binding: structuredClone(current) }); },
  });
  // Act
  h.ready({ ...initial, argsText: 'A' }); const old = h.bridge.getConnectionState();
  h.ready({ ...initial, argsText: 'B' }); const next = h.bridge.getConnectionState();
  h.controller.dispose(); h.bridge.disconnect();
  // Assert: deduplication must not suppress the actual reset or delay it until after hydration.
  const b = hydrations.filter(value => value.argsText === 'B');
  assert.ok(b.length > 0);
  assert.ok(b.every(value => value.binding.bindingValid && value.binding.context === next.context
    && value.binding.inspectorId === next.inspectorId && value.binding.version === next.version));
  assert.notEqual(next.inspectorId, old.inspectorId); assert.notEqual(next.version, old.version);
  assert.ok(observations.some(value => !value.bindingValid && value.version === next.version));
});

test('invalid callback preserves a fixed error without exposing raw metadata or sending traffic', () => {
  // Arrange
  const h = harness();
  // Act
  h.bridge.connect('12345', 'pi-id', 'registerPropertyInspector', 'forbidden-info-body', '{forbidden-action-body');
  const invalid = h.bridge.getConnectionState();
  // Assert
  assert.equal(invalid.bindingValid, false);
  assert.deepEqual(h.sockets, []);
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']);
  assert.equal(JSON.stringify(invalid).includes('forbidden'), false);
  assert.equal(JSON.stringify(h.connections).includes('forbidden'), false);
});

test('connection snapshots are detached and observation cannot write settings or corrupt correlation', () => {
  // Arrange
  const h = harness(); h.connect(initial);
  const hello = h.last();
  // Act
  const snapshot = h.bridge.getConnectionState();
  snapshot.context = 'foreign'; snapshot.bindingValid = false; snapshot.inspectorId = 'mutated'; snapshot.platform = 'win32';
  h.tick(15_000);
  const timeout = h.bridge.getConnectionState();
  timeout.actionUuid = 'mutated';
  const current = h.bridge.getConnectionState();
  // Assert
  assert.equal(current.context, 'key-context');
  assert.equal(current.bindingValid, true);
  assert.equal(current.inspectorId, hello.inspectorId);
  assert.equal(current.platform, 'posix');
  assert.equal(current.actionUuid, 'git.renaudcerrato.deckforge.stream');
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']);
  assert.deepEqual(h.normal().slice(1).map(message => message.payload.type), ['canvas:hello']);
  assert.deepEqual(traceMessages(h.sockets[0]), []);
});

test('transport error reports a fixed failure and pending typing cannot leak into local observations or socket traffic', () => {
  // Arrange
  const h = harness(); h.ready();
  const before = h.sockets[0].sent.length;
  // Act
  h.sockets[0].onerror({ type: 'error', message: 'forbidden-private-error' });
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']);
  h.sockets[0].onclose({ reason: 'forbidden-close-body' });
  h.sockets[0].onclose({ reason: 'forbidden-duplicate-close-body' });
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']); // Terminal callbacks remain idempotent before a new edit.
  h.fields.argsText.userEdit('forbidden-argument-text');
  h.tick(200); h.tick(15000);
  h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'stale' } });
  const errorState = h.bridge.getConnectionState();
  // Assert
   assert.match(h.fields.status.textContent, /confirm.*save/i);
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED', 'STATE_SAVE_FAILED']); // The unsent edit reports its own failure.
  assert.equal(h.fields.argsText.value, 'forbidden-argument-text'); assert.equal(h.timers.size, 0);
  assert.equal(h.fields.status.textContent.includes('forbidden'), false);
  assert.equal(JSON.stringify(h.connections).includes('forbidden'), false);
  assert.equal(JSON.stringify(errorState).includes('forbidden'), false);
  assert.equal(h.sockets[0].sent.length, before);
  assert.deepEqual(traceMessages(h.sockets[0]), []);
});

test('socket close never publishes event reason, raw exception or diagnostic traffic', () => {
  // Arrange
  const h = harness(); h.ready();
  // Act
  h.sockets[0].readyState = 3;
  h.sockets[0].onclose({ type: 'close', code: 1006, wasClean: false, reason: 'forbidden-close-body', error: new Error('forbidden-stack') });
  const state = h.bridge.getConnectionState();
  // Assert
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']);
   assert.match(h.fields.status.textContent, /confirm.*save/i);
  assert.equal(JSON.stringify(state).includes('forbidden'), false);
  assert.equal(JSON.stringify(h.connections).includes('forbidden'), false);
  assert.deepEqual(traceMessages(h.sockets[0]), []);
});

test('P6 socket construction failure retains Error through valid typing and drops the draft on rebind', t => {
  // Arrange
  let failConstruction = true;
  const sockets = [];
  const h = harness({ createSocket() {
    if (failConstruction) throw new Error('forbidden-construction-stack');
    const socket = { readyState: 0, sent: [], send(text) { this.sent.push(JSON.parse(text)); }, close() { this.readyState = 3; } };
    sockets.push(socket); return socket;
  } });
  t.after(() => { h.controller.dispose(); h.bridge.disconnect(); });
  // Act
  h.bridge.connect('12345', 'pi-id', 'registerPropertyInspector', '{}', JSON.stringify({ context: 'key', action: 'git.renaudcerrato.deckforge.stream', payload: { settings: initial } }));
  const state = h.bridge.getConnectionState();
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED']); // Construction fails once before any edit is attempted.
  h.fields.argsText.userEdit('forbidden-local-draft');
  const local = h.fields.argsText.value;
  h.tick(200); h.tick(15000);
  const failed = { status: h.fields.status.textContent, timers: h.timers.size, sockets: sockets.length };
  failConstruction = false;
  const next = { ...initial, argsText: 'next-binding' };
  h.bridge.connect('12345', 'pi-id', 'registerPropertyInspector', '{}', JSON.stringify({ context: 'next-key', action: 'git.renaudcerrato.deckforge.stream', payload: { settings: next } }));
  const socket = sockets[0]; socket.readyState = 1; socket.onopen();
  h.reply({ ...socket.sent.at(-1).payload, type: 'canvas:reply', status: 'challenge', token: 'token', settings: next }, socket);
  h.reply({ ...socket.sent.at(-1).payload, type: 'canvas:reply', status: 'saved', settings: next }, socket);
  h.tick(200);
  // Assert
  assert.equal(state.bindingValid, true);
  assert.deepEqual(h.errors, ['STATE_SAVE_FAILED', 'STATE_SAVE_FAILED']); // One construction failure, one unsent-edit failure.
  assert.equal(JSON.stringify(h.connections).includes('forbidden'), false);
  assert.deepEqual(h.sockets, []);
   assert.match(failed.status, /confirm.*save/i);
   assert.deepEqual({ timers: failed.timers, sockets: failed.sockets }, { timers: 0, sockets: 0 });
  assert.equal(local, 'forbidden-local-draft');
  assert.equal(h.fields.argsText.value, 'next-binding'); assert.equal(h.fields.status.textContent, '');
  assert.equal(h.timers.size, 0);
  assert.deepEqual(socket.sent.filter(message => message.event === 'sendToPlugin').map(message => message.payload.type), ['canvas:hello', 'canvas:claim']);
  assert.equal(JSON.stringify(socket.sent).includes('forbidden'), false);
});

for (const event of ['input', 'change']) {
  test(`native theme ${event}-only delivery saves while assignment alone and disposed listeners do not`, () => {
    // Arrange: native assignment does not stand in for either independent event listener.
    const h = harness(); h.ready();
    const before = h.normal().length;
    // Act
    h.fields.themeColor.value = '#ABCDEF'; h.tick(200);
    const assigned = h.normal().length;
    h.fields.themeColor.dispatch(event); h.tick(200); const request = h.last();
    h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, themeColor: '#abcdef' } });
    h.fields.themeColor.dispatch(event); h.tick(200);
    h.controller.dispose(); h.fields.themeColor.value = '#123456'; h.fields.themeColor.dispatch(event); h.tick(200);
    // Assert
    assert.equal(assigned, before);
    assert.deepEqual(request.changes, { themeColor: '#abcdef' });
    assert.equal(h.normal().filter(message => message.payload?.type === 'canvas:edit').length, 1);
    assert.deepEqual(h.errors, []); h.bridge.disconnect();
  });
}

test('native theme input hydrates fallback without edits and coalesces deduplicated input/change events', () => {
  // Arrange
  const h = harness(); h.ready({ ...initial, themeColor: 'malformed stored' });
  const before = h.normal().length;
  // Act
  const hydrated = h.fields.themeColor.value;
  h.fields.themeColor.userEdit('#ABCDEF'); h.fields.themeColor.dispatch('input');
  h.fields.themeColor.dispatch('change');
  h.fields.themeColor.userEdit('#123456'); h.fields.themeColor.dispatch('input');
  const beforeTimer = h.normal().length;
  h.tick(200); const request = h.last();
  h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, themeColor: '#123456' } });
  h.fields.themeColor.dispatch('input'); h.fields.themeColor.dispatch('change'); h.tick(200);
  // Assert
  assert.equal(hydrated, '#969696');
  assert.equal(beforeTimer, before);
  assert.deepEqual(request.changes, { themeColor: '#123456' });
  assert.equal(h.normal().filter(message => message.payload?.type === 'canvas:edit').length, 1);
  assert.equal(h.fields.themeColor.value, '#123456');
  assert.deepEqual(h.errors, []);
});
test('precallback color remains protected through first challenge/claim and emits one narrow edit', () => {
  // Arrange
  const h = harness();
  // Act
  h.fields.themeColor.userEdit('#ABCDEF'); h.fields.themeColor.dispatch('input'); h.tick(200);
  h.ready(initial);
  const edit = h.last();
  const saved = { ...initial, themeColor: '#abcdef' };
  h.reply({ ...edit, type: 'canvas:reply', status: 'saved', settings: saved });
  // Assert
  assert.deepEqual(edit.changes, { themeColor: '#abcdef' });
  assert.equal(h.fields.themeColor.value, '#abcdef');
  assert.equal(h.normal().filter(message => message.payload?.type === 'canvas:edit').length, 1);
  assert.equal(h.sockets.length, 1);
});
test('late color acknowledgment cannot overwrite newer native selection or falsely claim it saved', () => {
  // Arrange
  const h = harness(); h.ready();
  h.fields.themeColor.userEdit('#abcdef'); h.fields.themeColor.dispatch('input'); h.tick(200); const old = h.last();
  // Act
  h.fields.themeColor.userEdit('#123456'); h.fields.themeColor.dispatch('input');
  h.reply({ ...old, type: 'canvas:reply', status: 'saved', settings: { ...initial, themeColor: '#abcdef' } });
  h.tick(200); // P4: the newer color follows the same trailing text-edit debounce.
  const current = h.last(), beforeAck = h.fields.themeColor.value, statusBefore = h.statuses.at(-1);
  h.reply({ ...current, type: 'canvas:reply', status: 'saved', settings: { ...initial, themeColor: '#123456' } });
  h.reply({ ...old, type: 'canvas:reply', status: 'saved', settings: { ...initial, themeColor: '#abcdef' } });
  // Assert
  assert.equal(beforeAck, '#123456');
  assert.equal(statusBefore, 'saving');
  assert.deepEqual(current.changes, { themeColor: '#123456' });
  assert.equal(h.fields.themeColor.value, '#123456');
  assert.equal(h.statuses.at(-1), 'saved');
});
test('different-key connection drops pending native color and independent inspector edits remain isolated', () => {
  // Arrange
  const first = harness(), second = harness(); first.ready(); second.ready();
  first.fields.themeColor.userEdit('#abcdef'); first.fields.themeColor.dispatch('input'); const oldSocket = first.sockets[0], oldRequest = first.last();
  // Act
  first.connect({ ...initial, themeColor: '#123456' }, 'other-key');
  first.reply({ ...first.last(), type: 'canvas:reply', status: 'challenge', token: 'token', settings: { ...initial, themeColor: '#123456' } });
  first.reply({ ...first.last(), type: 'canvas:reply', status: 'saved', settings: { ...initial, themeColor: '#123456' } });
  first.reply({ ...oldRequest, type: 'canvas:reply', status: 'saved', settings: { ...initial, themeColor: '#abcdef' } }, oldSocket);
  first.tick(200); second.fields.themeColor.userEdit('#fedcba'); second.fields.themeColor.dispatch('input'); second.tick(200);
  // Assert
  assert.equal(first.fields.themeColor.value, '#123456');
  assert.equal(first.normal().some(message => message.payload?.type === 'canvas:edit'), false);
  assert.deepEqual(second.last().changes, { themeColor: '#fedcba' });
  assert.equal(oldSocket.closed, true);
});
test('malformed native theme edit is fixed-diagnostic rejected without save or diagnostic traffic', () => {
  // Arrange
  const h = harness(); h.ready(); const before = h.normal().length;
  // Act
  h.fields.themeColor.userEdit('private-css-injection'); h.fields.themeColor.dispatch('input'); h.tick(200);
  // Assert
  assert.equal(h.normal().length, before);
  assert.ok(h.errors.length > 0 && h.errors.every(code => code === 'THEME_COLOR_INVALID'));
   assert.match(h.fields.status.textContent, /six-digit hex color/i);
  assert.deepEqual(traceMessages(h.sockets[0]), []);
  assert.equal(JSON.stringify(h.sockets[0].sent).includes('private-css-injection'), false);
});

// Slice 2 isolation objective: Timer's optional control cannot become a Run setting.
for (const policy of ['refresh', 'stop']) {
  test(`Run rejects programmatic Timer press policy ${policy} while common autosave stays narrow`, () => {
    // Arrange
    const h = harness(); h.ready();
    // Act
    const accepted = h.bridge.edit({ actionOnPress: policy }, { immediate: true });
    h.fields.argsText.value = 'Run-local'; h.tick(200); const request = h.last();
    h.reply({ ...request, type: 'canvas:reply', status: 'saved', settings: { ...initial, argsText: 'Run-local' } });
    // Assert
    assert.equal(accepted, false); assert.deepEqual(h.errors, ['INVALID_SETTINGS']);
    assert.deepEqual(request.changes, { argsText: 'Run-local' }); assert.equal(h.fields.status.textContent, '');
    assert.equal(h.normal().filter(message => message.payload?.type === 'canvas:edit').length, 1);
    assert.equal(h.sockets[0].sent.some(message => message.event === 'setSettings'), false);
  });
}
test('foreign policy rejection keeps its fixed diagnosis without diagnostic traffic or settings dumps', () => {
  // Arrange
  const h = harness(); h.ready(); const before = h.sockets[0].sent.length;
  // Act
  const accepted = h.bridge.edit({ actionOnPress: 'PRIVATE_POLICY' }, { immediate: true });
  // Assert
  assert.equal(accepted, false); assert.deepEqual(h.errors, ['INVALID_SETTINGS']);
  assert.equal(h.sockets[0].sent.length, before); assert.deepEqual(traceMessages(h.sockets[0]), []);
  assert.equal(JSON.stringify(h.connections).includes('PRIVATE'), false);
});
for (const pending of ['debounced edit', 'sent edit', 'challenge']) {
  test(`move-integrity PI same-context reopen drops old ${pending} and edits only the moved snapshot`, () => {
    // Arrange: context stays the host slot while its complete settings change.
    const h = harness(), a = { ...initial, title: 'A', themeColor: '#123456' };
    const b = { ...initial, executable: '/moved/B.py', title: 'B', themeColor: '#654321' };
    if (pending === 'challenge') h.connect(a); else h.ready(a);
    if (pending !== 'challenge') { h.fields.title.userEdit('old typing'); if (pending === 'sent edit') h.tick(200); }
    const oldSocket = h.sockets[0], old = h.last();
    // Act
    h.connect(b, 'key-context');
    h.reply({ ...old, type: 'canvas:reply', status: pending === 'challenge' ? 'challenge' : 'saved', token: 'stale', settings: a }, oldSocket);
    h.reply({ ...h.last(), type: 'canvas:reply', status: 'challenge', token: 'new-token', settings: b });
    h.reply({ ...h.last(), type: 'canvas:reply', status: 'saved', settings: b });
    h.tick(200); const hydration = h.normal().filter(message => message.payload?.type === 'canvas:edit');
    const shown = { title: h.fields.title.value, executable: h.fields.executable.value, themeColor: h.fields.themeColor.value };
    h.fields.title.userEdit('B edited'); h.tick(200); const edit = h.last();
    h.reply({ ...edit, type: 'canvas:reply', status: 'saved', settings: { ...b, title: 'B edited' } });
    // Assert
    assert.deepEqual(shown, { title: 'B', executable: b.executable, themeColor: b.themeColor });
    assert.deepEqual(hydration, []); assert.equal(oldSocket.closed, true);
    assert.notEqual(edit.inspectorId, old.inspectorId); assert.equal(edit.context, old.context);
    assert.deepEqual(edit.changes, { title: 'B edited' }); assert.equal(h.fields.title.value, 'B edited');
    assert.equal(h.statuses.at(-1), 'saved'); assert.deepEqual(h.errors, []);
    assert.equal(h.sockets.flatMap(socket => socket.sent).some(message => message.event === 'setSettings'), false);
    h.controller.dispose(); h.bridge.disconnect();
  });
}
