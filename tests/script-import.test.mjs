import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { loadAdapterCode, createAdapterLoader } from './helpers/adapter-harness.mjs';
import { createInspectorFixture } from './helpers/inspector-harness.mjs';
import { parseArguments } from '../src/core/arguments.mjs';
import { getInspectorConfiguration } from '../src/core/settings.mjs';

const options = { timeout: 3000 };
const codes = await loadAdapterCode(['../plugin']);
const uuids = { Stream: 'git.renaudcerrato.deckforge.stream', Loop: 'git.renaudcerrato.deckforge.loop', Run: 'git.renaudcerrato.deckforge.run' };
const tokenA = 'a'.repeat(32), tokenB = 'b'.repeat(32);
const source = '#!/usr/bin/env python3\nprint("PRIVATE_SOURCE")\n';
const draft = { source, extension: 'py' };

// IMPORT-2: only a selected path crosses the PI boundary; bytes are read by the real bounded reader.
for (const platform of ['darwin', 'win32']) for (const chunk of [4093, 1048577]) {
  test(`selected ${platform} JSON exact byte bound survives short-read size ${chunk} without a reread`, options, async t => {
    // Arrange
    const h = harness(t, platform), r = h.runtime('bounded-read'); await h.appear(r); await h.claim(r);
    const input = { source: 'é'.repeat(65536), extension: 'py', ...(platform === 'win32' ? { interpreter: 'C:/python.exe' } : {}) };
    const json = JSON.stringify(input), document = json + ' '.repeat(1048576 - Buffer.byteLength(json));
    const filename = h.selected(document, { chunk });
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: filename } });
    // Assert
    assert.equal(h.replies.at(-1).status, 'saved'); assert.equal(h.files[0].writes[0].value, input.source);
    assert.equal(h.reads.length, 1); assert.equal(h.reads[0].closed, true); assert.equal(h.reads[0].closes, 1);
    assert.equal(h.reads[0].flags, 'r'); assert.ok(h.reads[0].calls.every(call => call.capacity <= 1048577 && call.offset + call.length <= 1048577));
    assert.deepEqual(h.launches, []); assert.equal(JSON.stringify(h.logs).includes('PRIVATE'), false);
  });
}

const selectedReadFailures = [
  ['stat error', { statError: true }], ['nonregular path', { regular: false }],
  ['oversize stat', { size: 1048577 }], ['negative stat', { size: -1 }], ['fractional stat', { size: 1.5 }],
  ['open error', { openError: true }], ['handle stat error', { handleStatError: true }],
  ['nonregular handle', { handleRegular: false }], ['grown handle size', { handleSize: 1048577 }],
  ['growth during read', { size: 2, handleSize: 2, text: ' '.repeat(1048577) }],
  ['read error', { readError: true }], ['close error', { closeError: true }], ['malformed JSON', { text: '{' }],
  ['truncated JSON', { text: '{"source":' }], ['empty file', { text: '' }],
];
for (const kind of ['Stream', 'Loop', 'Run']) for (const [label, overrides] of selectedReadFailures) {
  test(`selected JSON ${kind} ${label} leaves active work/settings untouched`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('rejected-selected-read', kind, { executable: '/synthetic/old', argsText: '' });
    const done = deferred(); let starts = 0, stops = 0;
    h.io.startRun = () => { starts++; return { done: done.promise, async stop() { stops++; done.resolve({ status: 'stopped' }); return true; } }; };
    await h.appear(r, kind); await h.claim(r, kind);
    await h.actions[kind].onKeyDown({ action: r, payload: { settings: r.slot.value } });
    if (kind !== 'Stream') await h.actions[kind].onKeyUp({ action: r, payload: {} });
    const original = structuredClone(r.slot.value), writes = structuredClone(r.writes), filename = h.selected(JSON.stringify(draft), overrides);
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: filename } }, 'synthetic-pi', kind);
    const outcome = h.replies.at(-1);
    // Assert
    assert.equal(outcome.status, 'error');
    assert.equal(outcome.diagnosticCode, ['oversize stat', 'grown handle size', 'growth during read', 'malformed JSON', 'truncated JSON', 'empty file'].includes(label)
      ? 'JSON_IMPORT_INVALID' : 'JSON_IMPORT_READ_FAILED');
    assert.equal(starts, 1); assert.equal(stops, 0); assert.deepEqual(r.slot.value, original); assert.deepEqual(r.writes, writes);
    assert.deepEqual(h.files, []); assert.deepEqual(h.opens, []);
    assert.ok(h.reads.every(read => read.closes === 1));
    assert.equal(JSON.stringify([h.logs, h.replies]).includes('PRIVATE'), false);
  });
}

for (const platform of ['darwin', 'win32']) for (const input of ['', 'relative.json', '/bad\0.json', null, 42, {}, '/' + 'x'.repeat(8192),
  ...(platform === 'win32' ? ['/posix.json', 'C:relative.json', String.raw`\\server\share\input.json`, String.raw`\\?\C:\input.json`] : [])]) {
  test(`selected ${platform} malformed path ${typeof input} rejects before filesystem access`, options, async t => {
    // Arrange
    const h = harness(t, platform), r = h.runtime('invalid-selected-path'); await h.appear(r); await h.claim(r);
    const original = structuredClone(r.slot.value);
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: input } });
    // Assert
    assert.equal(h.replies.at(-1).status, 'error'); assert.deepEqual(h.statQueries, []); assert.deepEqual(h.reads, []); assert.deepEqual(h.files, []);
    assert.deepEqual(r.writes, []); assert.deepEqual(r.slot.value, original); assert.deepEqual(h.launches, []);
  });
}

for (const change of ['reselection', 'edit', 'new inspector', 'new owner']) {
  test(`selected JSON held read is fenced by ${change}`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('held-selected-read'); await h.appear(r); await h.claim(r);
    const gate = h.hold(), entered = deferred(), filename = h.selected(JSON.stringify(draft), { gate, entered });
    const reading = h.send(r, 'canvas:import', 3, { changes: { path: filename } }); await entered.promise;
    // Act
    if (change === 'reselection') await h.send(r, 'canvas:import', 4, { changes: { path: h.selected(JSON.stringify({ ...draft, title: 'latest' })) } });
    if (change === 'edit') await h.send(r, 'canvas:edit', 4, { changes: { title: 'local revision' } });
    if (change === 'new inspector') await h.claim(r, 'Stream', 'new-pi');
    if (change === 'new owner') { await h.actions.Stream.onWillDisappear({ action: r }); r.slot.value.title = 'moved'; await h.appear(r); }
    const settings = structuredClone(r.slot.value), writes = structuredClone(r.writes);
    gate.resolve(); await reading; await h.idle();
    // Assert
    assert.equal(h.replies.some(reply => reply.requestId === 3 && reply.status === 'saved'), false);
    assert.deepEqual(r.slot.value, settings); assert.deepEqual(r.writes, writes); assert.equal(h.files.length, change === 'reselection' ? 1 : 0); assert.deepEqual(h.launches, []);
    if (change === 'reselection') { assert.equal(settings.title, 'latest'); assert.equal(h.replies.at(-1).status, 'saved'); }
    assert.ok(h.reads.every(read => read.closed && read.closes === 1));
  });
}

for (const defect of ['unclaimed', 'foreign context', 'foreign inspector', 'stale request', 'browser document']) {
  test(`selected JSON rejects ${defect} before reading any path`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('selected-authority'); await h.appear(r);
    if (defect !== 'unclaimed') await h.claim(r);
    const filename = h.selected(JSON.stringify(draft));
    // Act
    await h.send(r, 'canvas:import', defect === 'stale request' ? 2 : 3,
      { changes: defect === 'browser document' ? { document: JSON.stringify(draft) } : { path: filename },
        ...(defect === 'foreign context' ? { context: 'other-key' } : {}) },
      defect === 'foreign inspector' ? 'other-pi' : 'synthetic-pi');
    // Assert
    assert.deepEqual(h.statQueries, []); assert.deepEqual(h.reads, []); assert.deepEqual(h.files, []);
    assert.deepEqual(r.writes, []); assert.deepEqual(h.launches, []);
  });
}
// Fake OS/SDK operations resolve in microtasks unless a test explicitly holds
// them. Drain a check-phase turn, not an internal coordinator/session queue.
const progress = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve;
  const promise = new Promise(yes => { resolve = yes; });
  return { promise, resolve };
}

// Only OS boundaries are doubled. No directory lookup, file creation, SDK connection
// or program execution can fall through this loader to the real machine.
function harness(t, platform = 'darwin') {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const local = platform === 'win32' ? 'C:/synthetic/Local' : undefined;
  const syntheticProcess = { platform, env: local ? { LOCALAPPDATA: local } : {}, cwd: () => '/synthetic/cwd' };
  const files = [], opens = [], directories = [], inspected = [], logs = [], replies = [], registrations = [], launches = [];
  const tracked = [], gates = [], availability = new Map();
  const selectedFiles = new Map(), reads = [], statQueries = [];
  const decorated = new Map(), resultWaiters = [];
  let sequence = 0, link;
  const io = { existing: false, badSegment: undefined, writeFailure: false, closeFailure: false,
    uuid: undefined, writeGate: undefined, writeEntered: deferred(), closeGate: undefined, closeEntered: deferred() };
  const filesystem = {
    async stat(filename) {
      statQueries.push(filename);
      const entry = selectedFiles.get(filename); assert.ok(entry, 'only explicitly selected synthetic files may be read');
      if (entry.statError) throw Error('PRIVATE_STAT');
      return { isFile: () => entry.regular !== false, size: entry.size ?? Buffer.byteLength(entry.text) };
    },
    async mkdir(filename, settings) {
      directories.push({ filename, settings });
      if (io.existing && !settings?.recursive) throw Object.assign(Error('PRIVATE_EEXIST'), { code: 'EEXIST' });
    },
    async realpath(filename) { return p.resolve(filename); },
    async lstat(filename) {
      inspected.push(filename);
      const bad = io.badSegment && p.basename(filename) === io.badSegment.name;
      return { isDirectory: () => !bad || io.badSegment.kind !== 'file', isSymbolicLink: () => Boolean(bad && io.badSegment.kind === 'symlink') };
    },
    async open(filename, flags, mode) {
      if (flags === 'r') {
        const entry = selectedFiles.get(filename); assert.ok(entry, 'read path must be explicitly selected');
        if (entry.openError) throw Error('PRIVATE_OPEN');
        const read = { filename, flags, closed: false, calls: [], closes: 0 }; reads.push(read);
        return {
          async stat() {
            if (entry.handleStatError) throw Error('PRIVATE_HANDLE_STAT');
            return { isFile: () => entry.handleRegular ?? entry.regular !== false,
              size: entry.handleSize ?? entry.size ?? Buffer.byteLength(entry.text) };
          },
          async read(buffer, offset, length, position) {
            read.calls.push({ capacity: buffer.length, offset, length, position }); entry.entered?.resolve();
            if (entry.gate) await entry.gate.promise;
            if (entry.readError) throw Error('PRIVATE_READ');
            const bytes = Buffer.from(entry.text), count = Math.min(length, entry.chunk ?? length, Math.max(0, bytes.length - position));
            bytes.copy(buffer, offset, position, position + count); return { bytesRead: count };
          },
          async close() { read.closes++; if (entry.closeError) throw Error('PRIVATE_READ_CLOSE'); read.closed = true; },
        };
      }
      opens.push({ filename, flags, mode });
      assert.equal(flags, 'wx', 'imports must never overwrite an existing file');
      if (files.some(file => file.filename === filename)) throw Object.assign(Error('PRIVATE_COLLISION'), { code: 'EEXIST' });
      const file = { filename, mode, writes: [], closed: false, closeCalls: 0 };
      files.push(file);
      return {
        async writeFile(value, encoding) {
          file.writes.push({ value, encoding }); io.writeEntered.resolve();
          if (io.writeGate) await io.writeGate.promise;
          if (io.writeFailure) throw Error('PRIVATE_WRITE_FAILURE');
        },
        async close() {
          file.closeCalls++; io.closeEntered.resolve();
          if (io.closeGate) await io.closeGate.promise;
          if (io.closeFailure) throw Error('PRIVATE_CLOSE_FAILURE'); file.closed = true;
        },
      };
    },
  };
  const subscribe = event => listener => {
    const listeners = availability.get(event) ?? [];
    listeners.push(listener); availability.set(event, listeners);
    return { dispose() {} };
  };
  const sdk = {
    info: { plugin: { uuid: 'git.renaudcerrato.deckforge', version: '0.1.0.0' },
      application: { platform: platform === 'win32' ? 'windows' : 'mac', version: '7.6', language: 'en', platformVersion: '26' } },
    logger: { setLevel() {}, info: value => logs.push(value), warn: value => logs.push(value) },
    actions: { registerAction(action) { registrations.push(action); } },
    devices: { onDeviceDidConnect: subscribe('connect'), onDeviceDidDisconnect: subscribe('disconnect') },
    system: { onSystemDidWakeUp: subscribe('wake'), onDidReceiveDeepLink(listener) { link = listener; return { dispose() {} }; } },
    ui: { async sendToPropertyInspector(value) {
      replies.push(structuredClone(value));
      io.onReply?.(structuredClone(value));
      if (value.type === 'canvas:script-result') for (const waiter of resultWaiters.splice(0)) waiter.resolve(value);
    } },
    connect: async () => {},
  };
  const load = createAdapterLoader(codes, { process: syntheticProcess, resolve(name) {
    if (name === '@elgato/streamdeck') return { default: sdk, SingletonAction: class {},
      action: metadata => Action => { decorated.set(Action, metadata.UUID); return Action; } };
    if (name === 'node:fs/promises') return filesystem;
    if (name === 'node:os') return { homedir: () => '/synthetic/home' };
    if (name === 'node:crypto') return { randomUUID: () => io.uuid ?? `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}` };
    if (name === '../core/process-runner.mjs') return { startProcessRun() {
      if (io.startRun) return io.startRun(...arguments);
      launches.push('unexpected launch'); throw Error('Unexpected process launch');
    } };
  } });
  const idle = progress;
  t.after(async () => {
    for (const gate of gates) gate.resolve();
    await idle();
    for (const { action, runtime } of tracked) await action.onWillDisappear({ action: runtime });
    for (const listener of availability.get('disconnect') ?? []) listener({ device: { id: 'synthetic-device', isConnected: false } });
    await idle();
  });
  load('../plugin');
  const actions = Object.fromEntries(Object.entries(uuids).map(([name, uuid]) => [name,
    registrations.find(action => decorated.get(action.constructor) === uuid)]));
  const writer = load('../script-import');
  function runtime(id, kind = 'Stream', input, slot) {
    slot ??= { value: structuredClone(input ?? { executable: platform === 'win32' ? 'C:/synthetic/old.exe' : '/synthetic/old', args: ['legacy'], extra: { keep: [true, 42] } }), writes: [] };
    return { id, manifestId: uuids[kind], slot, writes: slot.writes,
      isKey: () => true, coordinates: { row: 0, column: 0 }, device: { id: 'synthetic-device', isConnected: true },
      async getSettings() { return structuredClone(slot.value); },
      async setSettings(next) { slot.writes.push(structuredClone(next)); slot.value = structuredClone(next); },
      async setTitle() {}, async setImage() {},
    };
  }
  async function appear(r, kind = 'Stream') {
    const action = actions[kind]; tracked.push({ action, runtime: r });
    await action.onWillAppear({ action: r, payload: { settings: structuredClone(r.slot.value) } }); await idle();
  }
  async function send(r, type, requestId, extra = {}, inspectorId = 'synthetic-pi', kind = 'Stream') {
    await actions[kind].onSendToPlugin({ action: r, payload: { type, context: r.id, inspectorId, requestId, ...extra } });
  }
  async function claim(r, kind = 'Stream', inspectorId = 'synthetic-pi') {
    await send(r, 'canvas:hello', 1, {}, inspectorId, kind);
    await send(r, 'canvas:claim', 2, { token: replies.at(-1).token }, inspectorId, kind);
  }
  async function arm(r, token = tokenA, kind = 'Stream', inspectorId = 'synthetic-pi') {
    await claim(r, kind, inspectorId);
    await send(r, 'canvas:script', 3, { changes: { token } }, inspectorId, kind);
  }
  const parameters = (token = tokenA, changes = {}) => new URLSearchParams({ token, ...draft, ...changes });
  async function receive(query, route = '/import') {
    link({ url: { path: route, queryParameters: query, href: `${route}?${query}` } });
    await progress();
  }
  return { load, writer, actions, runtime, appear, send, claim, arm, parameters, receive, idle,
    selectedFiles, reads, statQueries,
    selected(text, overrides = {}) {
      const filename = platform === 'win32' ? `C:/synthetic/input-${selectedFiles.size}.json` : `/synthetic/input-${selectedFiles.size}.json`;
      selectedFiles.set(filename, { text, ...overrides }); return filename;
    },
    files, opens, directories, inspected, logs, replies, launches, io, syntheticProcess,
    hold() { const gate = deferred(); gates.push(gate); return gate; },
    dispatch(query) {
      const result = deferred(); resultWaiters.push(result);
      link({ url: { path: '/import', queryParameters: query, href: `/import?${query}` } }); return result.promise;
    },
  };
}

for (const kind of ['Stream', 'Loop', 'Run']) {
  test(`${kind} conversation imports distinct, identical and older revisions using the latest complete settings`, options, async t => {
    // Arrange: no source/version deduplication; the retained capability belongs to the owner.
    const h = harness(t), r = h.runtime('key', kind); await h.appear(r, kind); await h.arm(r, tokenA, kind);
    const original = structuredClone(r.slot.value), sources = [source, '#!/usr/bin/env python3\nprint("revision two")\n', source, source];
    // Act
    for (const [index, text] of sources.entries()) {
      if (index === 1) await h.send(r, 'canvas:edit', 4, { changes: { title: 'local title', themeColor: '#abcdef' } }, 'synthetic-pi', kind);
      await h.receive(h.parameters(tokenA, { source: text }));
    }
    await h.idle();
    const results = h.replies.filter(reply => reply.type === 'canvas:script-result');
    // Assert: each callback saves a fresh file and never starts any action mode.
    assert.equal(new Set(h.files.map(file => file.filename)).size, 4);
    assert.deepEqual(h.files.map(file => file.writes[0].value), sources);
    assert.deepEqual(results.map(result => [result.status, result.importSequence]), [['saved', 1], ['saved', 2], ['saved', 3], ['saved', 4]]);
    // Imports are execution edits: only remembering facades save cleared intent.
    assert.deepEqual(r.slot.value, { ...original, executable: h.files[3].filename, argsText: '', cwd: '', title: 'local title', themeColor: '#abcdef',
      ...(kind === 'Run' ? {} : { resumeRequested: false }) });
    assert.deepEqual(h.launches, []);
  });
}

test('owner keeps the canonical token through Ask registration, edits, hide/show and a new inspector claim', options, async t => {
  // Arrange
  const h = harness(t), r = h.runtime('key'); await h.appear(r); await h.arm(r);
  // Act
  await h.send(r, 'canvas:edit', 4, { changes: { title: 'keep me' } });
  await h.send(r, 'canvas:script', 5, { changes: { token: tokenB } }); const subsequent = h.replies.at(-1);
  await h.actions.Stream.onWillDisappear({ action: r });
  await h.receive(h.parameters()); await h.appear(r);
  await h.claim(r, 'Stream', 'reopened-pi'); const reopened = h.replies.at(-1);
  await h.receive(h.parameters()); await h.receive(h.parameters(tokenB)); await h.idle();
  // Assert: the old conversation survives; the unused proposal authorizes nothing.
  assert.equal(subsequent.scriptToken, tokenA); assert.equal(reopened.scriptToken, tokenA);
  assert.equal(reopened.importSequence, 1); assert.equal(h.files.length, 2);
  assert.equal(r.slot.value.title, 'keep me'); assert.deepEqual(h.launches, []);
  assert.equal(h.replies.at(-1).inspectorId, 'reopened-pi');
});

// Complete documents are independently validated by the plugin before stopping work.
for (const platform of ['darwin', 'win32']) for (const kind of ['Stream', 'Loop', 'Run']) {
  test(`JSON ${platform}/${kind} directly imports effective defaults and complete settings without running`, options, async t => {
    // Arrange
    const h = harness(t, platform), r = h.runtime('json-key', kind);
    r.slot.value = { ...r.slot.value, title: 'old', cwd: platform === 'win32' ? 'D:/old' : '/old', themeColor: '#123456',
      ...(kind === 'Run' ? {} : { rememberRunningState: false }), ...(kind === 'Loop' ? { intervalSeconds: 2, actionOnPress: 'stop' } : {}) };
    await h.appear(r, kind); await h.claim(r, kind);
    const document = JSON.stringify({ ...draft, ...(platform === 'win32' ? { interpreter: 'C:/synthetic/python.exe' } : {}) });
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: h.selected(document) } }, 'synthetic-pi', kind);
    await h.idle();
    // Assert
    assert.equal(h.replies.at(-1).status, 'saved'); assert.equal(h.files.length, 1);
    assert.deepEqual(h.replies.at(-1).settings, r.slot.value); assert.equal(h.replies.at(-1).requestId, 3);
    assert.equal(Object.hasOwn(h.replies.at(-1), 'source'), false);
    assert.equal(getInspectorConfiguration(r.slot.value, platform === 'win32' ? 'win32' : 'posix').title, ''); assert.equal(r.slot.value.cwd, ''); assert.equal(r.slot.value.themeColor, '#969696');
    assert.deepEqual(r.slot.value.extra, { keep: [true, 42] }); assert.deepEqual(r.slot.value.args, ['legacy']);
    if (kind !== 'Run') { assert.equal(r.slot.value.resumeRequested, false); assert.equal(r.slot.value.rememberRunningState, true); }
    if (kind === 'Loop') { assert.equal(r.slot.value.intervalSeconds, 60); assert.equal(r.slot.value.actionOnPress, 'refresh'); }
    assert.deepEqual(h.launches, []); assert.equal(JSON.stringify(h.logs).includes('PRIVATE'), false);
  });
}

for (const platform of ['darwin', 'win32']) {
  test(`JSON on ${platform} accepts a large script at 1 MiB total but rejects one extra byte`, options, t => {
    // Arrange
    const h = harness(t, platform), interpreter = platform === 'win32' ? 'C:/python.exe' : '/python';
    const input = { source: `${source}# café and \\ literal\n# `, extension: 'py', interpreter, args: "'{{script}}' 'two words'", cwd: platform === 'win32' ? 'D:/work' : '/work',
      title: '<b>literal</b>', themeColor: '#ABCDEF', rememberRunningState: false, intervalSeconds: 86400, actionOnPress: 'stop' };
    // Fill the script itself, leaving room for its UTF-8 bytes, escaping, and the other fields.
    input.source += 'x'.repeat(1_048_576 - Buffer.byteLength(JSON.stringify(input)));
    const exact = JSON.stringify(input);
    const oversized = JSON.stringify({ ...input, title: `${input.title}x` });
    // Act
    const parsed = h.writer.parseScriptDocument(exact, uuids.Loop);
    const parseOversized = () => h.writer.parseScriptDocument(oversized, uuids.Loop);
    const parseWithTrailingSpace = () => h.writer.parseScriptDocument(`${exact} `, uuids.Loop);
    // Assert
    assert.equal(Buffer.byteLength(exact), 1_048_576); assert.equal(Buffer.byteLength(oversized), 1_048_577);
    assert.equal(parsed.source, input.source);
    assert.equal(parsed.interpreter, interpreter); assert.equal(parsed.args, input.args); assert.equal(parsed.cwd, input.cwd);
    assert.equal(parsed.title, input.title); assert.equal(parsed.themeColor, '#abcdef'); assert.equal(parsed.rememberRunningState, false);
    assert.equal(parsed.intervalSeconds, 86400); assert.equal(parsed.actionOnPress, 'stop');
    assert.throws(parseOversized); assert.throws(parseWithTrailingSpace); assert.deepEqual(h.files, []);
  });
}

for (const kind of ['Stream', 'Loop', 'Run']) for (const [label, value] of [
  ['malformed', '{'], ['array', '[]'], ['null', 'null'], ['unknown', { ...draft, os: 'mac' }],
  ['saved intent', { ...draft, resumeRequested: true }], ['legacy intent', { ...draft, runRequested: false }],
  ['bad source type', { ...draft, source: 42 }], ['NUL source', { ...draft, source: 'x\0' }], ['bad color', { ...draft, themeColor: '#zzzzzz' }],
  ['bad title', { ...draft, title: 'bad\0' }], ['invalid args', { ...draft, args: "'open" }],
  ['relative cwd', { ...draft, cwd: 'relative' }], ['missing extension', { source }],
  ['bad remembering', { ...draft, rememberRunningState: 'true' }],
  ['bad interval', { ...draft, intervalSeconds: 0 }], ['bad policy', { ...draft, actionOnPress: 'launch' }],
  ...(kind === 'Run' ? [['remembering', { ...draft, rememberRunningState: true }]] : []),
  ...(kind !== 'Loop' ? [['interval', { ...draft, intervalSeconds: 60 }], ['policy', { ...draft, actionOnPress: 'refresh' }]] : []),
]) {
  test(`JSON ${kind} rejects ${label} without stopping active work or changing settings`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('invalid-json', kind, { executable: '/synthetic/old', argsText: '' });
    const done = deferred(); let starts = 0, stops = 0;
    h.io.startRun = () => { starts++; return { done: done.promise, async stop() { stops++; done.resolve({ status: 'stopped' }); return true; } }; };
    await h.appear(r, kind); await h.claim(r, kind);
    await h.actions[kind].onKeyDown({ action: r, payload: { settings: r.slot.value } });
    if (kind !== 'Stream') await h.actions[kind].onKeyUp({ action: r, payload: {} });
    const original = structuredClone(r.slot.value), writes = structuredClone(r.writes), document = typeof value === 'string' ? value : JSON.stringify(value);
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: h.selected(document) } }, 'synthetic-pi', kind);
    // Assert
    assert.equal(h.replies.at(-1).status, 'error'); assert.equal(h.replies.at(-1).diagnosticCode, 'JSON_IMPORT_INVALID');
    assert.deepEqual(r.slot.value, original);
    assert.deepEqual(r.writes, writes); assert.deepEqual(h.files, []); assert.equal(starts, 1); assert.equal(stops, 0);
  });
}

for (const kind of ['Stream', 'Loop', 'Run']) {
  test(`JSON ${kind} finishes validation before stopping and writes the captured bytes after cleanup`, options, async t => {
    // Arrange: hold only the filesystem read and owned process cleanup boundaries.
    const h = harness(t), r = h.runtime('validation-order', kind, { executable: '/synthetic/old', argsText: '' });
    const done = deferred(), stopped = h.hold(), stopEntered = deferred(); let starts = 0, stops = 0;
    h.io.startRun = () => { starts++; return { done: done.promise, async stop() {
      stops++; stopEntered.resolve(); await stopped.promise; done.resolve({ status: 'stopped' }); return true;
    } }; };
    await h.appear(r, kind); await h.claim(r, kind);
    await h.actions[kind].onKeyDown({ action: r, payload: { settings: r.slot.value } });
    if (kind !== 'Stream') await h.actions[kind].onKeyUp({ action: r, payload: {} });
    const gate = h.hold(), entered = deferred(), filename = h.selected(JSON.stringify(draft), { gate, entered });
    const original = structuredClone(r.slot.value), writes = structuredClone(r.writes);
    // Act
    const importing = h.send(r, 'canvas:import', 3, { changes: { path: filename } }, 'synthetic-pi', kind);
    await entered.promise;
    const duringRead = { stops, settings: structuredClone(r.slot.value), writes: structuredClone(r.writes), files: h.files.length };
    gate.resolve(); await stopEntered.promise;
    const beforeCleanup = h.files.length;
    h.selectedFiles.get(filename).text = 'PRIVATE_CHANGED_AFTER_VALIDATION';
    stopped.resolve(); await importing; await h.idle();
    // Assert: no stop/save/file before validation, no reread after validation, no implicit start.
    assert.deepEqual(duringRead, { stops: 0, settings: original, writes, files: 0 }); assert.equal(beforeCleanup, 0);
    assert.equal(starts, 1); assert.equal(stops, 1); assert.equal(h.replies.at(-1).status, 'saved');
    assert.equal(h.files[0].writes[0].value, source); assert.equal(h.reads.length, 1); assert.equal(h.reads[0].closed, true);
  });
}

test('direct JSON same-file reselection creates a fresh unique script each time', options, async t => {
  // Arrange
  const h = harness(t), r = h.runtime('same-file'); await h.appear(r); await h.claim(r);
  const filename = h.selected(JSON.stringify(draft));
  // Act
  await h.send(r, 'canvas:import', 3, { changes: { path: filename } });
  await h.send(r, 'canvas:import', 4, { changes: { path: filename } });
  // Assert
  assert.equal(h.replies.at(-1).status, 'saved'); assert.equal(h.files.length, 2);
  assert.notEqual(h.files[0].filename, h.files[1].filename); assert.equal(r.slot.value.executable, h.files[1].filename);
  assert.deepEqual(h.files.map(file => file.writes[0].value), [source, source]); assert.deepEqual(h.launches, []);
});

for (const valid of [true, false]) {
  test(`waiting Loop JSON ${valid ? 'success cancels' : 'rejection preserves'} the existing deadline`, options, async t => {
    // Arrange: advance the actual session's clock without waiting or executing a program.
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const h = harness(t), r = h.runtime('waiting-loop', 'Loop', { executable: '/synthetic/old', argsText: '', intervalSeconds: 1 });
    const runs = [];
    h.io.startRun = () => {
      const done = deferred(); runs.push(done);
      return { done: done.promise, async stop() { done.resolve({ status: 'stopped' }); return true; } };
    };
    await h.appear(r, 'Loop'); await h.claim(r, 'Loop');
    await h.actions.Loop.onKeyDown({ action: r, payload: { settings: r.slot.value } });
    await h.actions.Loop.onKeyUp({ action: r, payload: {} });
    runs[0].resolve({ status: 'success' }); await h.idle();
    const original = structuredClone(r.slot.value), writes = structuredClone(r.writes), beforeImport = runs.length;
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: h.selected(valid ? JSON.stringify(draft) : '{') } }, 'synthetic-pi', 'Loop');
    t.mock.timers.tick(1001); await h.idle();
    // Assert: rejected JSON does not even reset the deadline; success consumes the waiting intent.
    assert.equal(beforeImport, 1); assert.equal(runs.length, valid ? 1 : 2);
    assert.equal(h.replies.at(-1).status, valid ? 'saved' : 'error'); assert.equal(h.files.length, valid ? 1 : 0);
    if (valid) assert.equal(r.slot.value.resumeRequested, false);
    else { assert.deepEqual(r.slot.value, original); assert.deepEqual(r.writes, writes); }
  });
}

for (const kind of ['Loop', 'Run']) for (const valid of [true, false]) {
  test(`JSON ${kind} ${valid ? 'success consumes' : 'rejection preserves'} an unreleased start gesture`, options, async t => {
    // Arrange: keep the press below the hold threshold with a controlled clock.
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const h = harness(t), r = h.runtime('pending-gesture', kind, { executable: '/synthetic/old', argsText: '' });
    const launched = [];
    h.io.startRun = input => {
      const done = deferred(); launched.push(input.executable);
      return { done: done.promise, async stop() { done.resolve({ status: 'stopped' }); return true; } };
    };
    await h.appear(r, kind); await h.claim(r, kind);
    await h.actions[kind].onKeyDown({ action: r, payload: { settings: r.slot.value } });
    const beforeSelection = [...launched];
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: h.selected(valid ? JSON.stringify(draft) : '{') } }, 'synthetic-pi', kind);
    await h.actions[kind].onKeyUp({ action: r, payload: {} }); await h.idle();
    // Assert: success never turns a pre-import gesture into a launch of the new script.
    assert.deepEqual(beforeSelection, []); assert.deepEqual(launched, valid ? [] : ['/synthetic/old']);
    assert.equal(h.replies.at(-1).status, valid ? 'saved' : 'error'); assert.equal(h.files.length, valid ? 1 : 0);
  });
}

for (const failure of ['write', 'close', 'settings write', 'readback']) {
  test(`JSON import ${failure} failure cannot report saved or auto-launch`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('json-fault'); await h.appear(r); await h.claim(r);
    h.io.writeFailure = failure === 'write'; h.io.closeFailure = failure === 'close';
    if (failure === 'settings write') r.setSettings = async () => { throw Error('PRIVATE_STORAGE'); };
    if (failure === 'readback') { const old = structuredClone(r.slot.value); r.getSettings = async () => old; }
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: h.selected(JSON.stringify(draft)) } }); await h.idle();
    // Assert
    assert.equal(h.replies.at(-1).status, 'error'); assert.deepEqual(h.launches, []);
    assert.equal(h.replies.at(-1).diagnosticCode, ['write', 'close'].includes(failure) ? 'JSON_IMPORT_WRITE_FAILED' : 'JSON_IMPORT_UNCERTAIN');
    assert.equal(Object.hasOwn(h.replies.at(-1), 'settings'), false);
    assert.equal(JSON.stringify([h.replies, h.logs]).includes('PRIVATE'), false);
    assert.equal(h.replies.some(reply => reply.requestId === 3 && reply.status === 'saved'), false);
  });
}

for (const kind of ['Stream', 'Loop', 'Run']) {
  test(`STATUS1 ${kind} managed-file failure after stop reports write failure without promising unchanged work`, options, async t => {
    // Arrange: only process and filesystem boundaries fail; authority/session logic remains real.
    const h = harness(t), r = h.runtime('post-stop-fault', kind, { executable: '/synthetic/old', argsText: '' });
    const done = deferred(); let stops = 0;
    h.io.startRun = () => ({ done: done.promise, async stop() { stops++; done.resolve({ status: 'stopped' }); return true; } });
    await h.appear(r, kind); await h.claim(r, kind);
    await h.actions[kind].onKeyDown({ action: r, payload: { settings: r.slot.value } });
    if (kind !== 'Stream') await h.actions[kind].onKeyUp({ action: r, payload: {} });
    h.io.writeFailure = true;
    // Act
    await h.send(r, 'canvas:import', 3, { changes: { path: h.selected(JSON.stringify(draft)) } }, 'synthetic-pi', kind);
    // Assert: validation succeeded and replacement stopped work before storage failed.
    assert.equal(stops, 1); assert.equal(h.files.length, 1);
    assert.equal(h.replies.at(-1).status, 'error'); assert.equal(h.replies.at(-1).diagnosticCode, 'JSON_IMPORT_WRITE_FAILED');
    assert.equal(Object.hasOwn(h.replies.at(-1), 'settings'), false);
    if (kind !== 'Run') assert.equal(r.slot.value.resumeRequested, false);
    assert.equal(JSON.stringify([h.replies, h.logs]).includes('PRIVATE'), false);
  });
}

test('JSON import and deep links exclude concurrent storage; a later URL retains partial preference semantics', options, async t => {
  // Arrange
  const h = harness(t), r = h.runtime('serialized'); await h.appear(r); await h.arm(r);
  h.io.writeGate = h.hold();
  // Act
  const replacing = h.send(r, 'canvas:import', 4, { changes: { path: h.selected(JSON.stringify({ ...draft, title: 'JSON title', themeColor: '#abcdef' })) } }); await h.io.writeEntered.promise;
  await h.receive(h.parameters()); const heldFiles = h.files.length;
  h.io.writeGate.resolve(); await replacing; await h.receive(h.parameters()); await h.idle();
  // Assert
  assert.equal(heldFiles, 1); assert.equal(h.files.length, 2); assert.equal(r.slot.value.title, 'JSON title');
  assert.equal(r.slot.value.themeColor, '#abcdef'); assert.equal(h.replies.at(-1).status, 'saved'); assert.deepEqual(h.launches, []);
});

for (const kind of ['Stream', 'Loop', 'Run']) for (const certain of [true, false]) {
  test(`JSON ${kind} active same-interpreter replacement waits for certain cleanup=${certain}`, options, async t => {
    // Arrange: process execution/termination alone is faked, not session or settings logic.
    const h = harness(t), r = h.runtime('active-json', kind, { executable: '/synthetic/python', argsText: "'/old.py'", cwd: '' });
    const stopped = deferred(), done = deferred(), entered = deferred(); let starts = 0, stops = 0;
    h.io.startRun = () => { starts++; return { done: done.promise, async stop() { stops++; entered.resolve(); const result = await stopped.promise; done.resolve({ status: 'stopped' }); return result; } }; };
    await h.appear(r, kind); await h.claim(r, kind);
    await h.actions[kind].onKeyDown({ action: r, payload: { settings: r.slot.value } });
    if (kind !== 'Stream') await h.actions[kind].onKeyUp({ action: r, payload: {} });
    await h.idle();
    const document = JSON.stringify({ ...draft, interpreter: '/synthetic/python' });
    // Act
    const replacing = h.send(r, 'canvas:import', 3, { changes: { path: h.selected(document) } }, 'synthetic-pi', kind);
    await entered.promise; const filesBeforeStop = h.files.length;
    await h.actions[kind].onKeyDown({ action: r, payload: { settings: r.slot.value } });
    if (kind !== 'Stream') await h.actions[kind].onKeyUp({ action: r, payload: {} });
    stopped.resolve(certain); await replacing; await h.idle();
    // Assert
    assert.equal(starts, 1); assert.equal(stops, 1); assert.equal(filesBeforeStop, 0);
    assert.equal(h.files.length, certain ? 1 : 0); assert.equal(h.replies.at(-1).status, certain ? 'saved' : 'error');
    if (!certain) assert.equal(h.replies.at(-1).diagnosticCode, 'JSON_IMPORT_UNCERTAIN');
    if (kind !== 'Run') assert.equal(r.slot.value.resumeRequested, false);
  });
}

test('pre-write storage rejection leaves the owner link usable after the boundary recovers', options, async t => {
  // Arrange: a rejected owned-directory boundary must never create a script.
  const h = harness(t), r = h.runtime('key'); await h.appear(r); await h.arm(r);
  h.io.existing = true; h.io.badSegment = { name: 'scripts', kind: 'symlink' };
  // Act
  await h.receive(h.parameters()); const rejected = { files: h.files.length, writes: r.writes.length, status: h.replies.at(-1).status };
  h.io.badSegment = undefined; await h.receive(h.parameters()); await h.idle();
  // Assert
  assert.deepEqual(rejected, { files: 0, writes: 0, status: 'error' });
  assert.equal(h.files.length, 1); assert.equal(r.writes.length, 1); assert.equal(h.replies.at(-1).status, 'saved');
  assert.equal(h.replies.at(-1).importSequence, 2); assert.deepEqual(h.launches, []);
});

for (const mutation of ['superseding request', 'owner']) {
  test(`JSON held script creation cannot apply across a changed ${mutation}`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('held-json'); await h.appear(r); await h.claim(r);
    h.io.writeGate = h.hold();
    const replacing = h.send(r, 'canvas:import', 3, { changes: { path: h.selected(JSON.stringify(draft)) } }); await h.io.writeEntered.promise;
    // Act
    if (mutation === 'superseding request') {
      // A superseding PI request invalidates the in-flight commit, even if replacement consumes its edit.
      await h.send(r, 'canvas:edit', 4, { changes: { title: 'superseding request' } });
    } else {
      await h.actions.Stream.onWillDisappear({ action: r }); r.slot.value.title = 'moved owner'; await h.appear(r);
    }
    const before = structuredClone(r.slot.value), writes = structuredClone(r.writes);
    h.io.writeGate.resolve(); await replacing; await h.idle();
    // Assert: a managed orphan is permitted, stale settings are not.
    assert.deepEqual(r.slot.value, before); assert.deepEqual(r.writes, writes); assert.equal(h.files.length, 1);
    assert.equal(h.files[0].closed, true); assert.deepEqual(h.launches, []);
    assert.equal(h.replies.some(reply => reply.requestId === 3 && reply.status === 'saved'), false);
  });
}

test('JSON import is rejected during an in-flight URL and a fresh selection works after it completes', options, async t => {
  // Arrange
  const h = harness(t), r = h.runtime('url-first'); await h.appear(r); await h.arm(r);
  h.io.writeGate = h.hold(); const importing = h.receive(h.parameters()); await h.io.writeEntered.promise;
  const rejectedPath = h.selected(JSON.stringify(draft));
  // Act
  await h.send(r, 'canvas:import', 4, { changes: { path: rejectedPath } });
  const busy = h.replies.at(-1); h.io.writeGate.resolve(); await importing; await h.idle();
  await h.send(r, 'canvas:import', 5, { changes: { path: h.selected(JSON.stringify(draft)) } });
  // Assert
  assert.equal(busy.status, 'error'); assert.equal(busy.diagnosticCode, 'JSON_IMPORT_BUSY');
  assert.equal(busy.type, 'canvas:reply'); assert.equal(busy.requestId, 4);
  assert.equal(busy.context, r.id); assert.equal(busy.inspectorId, 'synthetic-pi');
  assert.equal(h.statQueries.includes(rejectedPath), false); assert.equal(h.reads.some(read => read.filename === rejectedPath), false);
  assert.equal(h.replies.at(-1).status, 'saved'); assert.equal(h.files.length, 2);
  assert.deepEqual(h.launches, []);
});

for (const kind of ['Stream', 'Loop', 'Run']) {
  test(`JSON ${kind} retired staged messages cannot stop active work or import a file`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('retired-protocol', kind, { executable: '/synthetic/old', argsText: '' });
    const done = deferred(); let stops = 0;
    h.io.startRun = () => ({ done: done.promise, async stop() { stops++; done.resolve({ status: 'stopped' }); return true; } });
    await h.appear(r, kind); await h.claim(r, kind);
    await h.actions[kind].onKeyDown({ action: r, payload: { settings: r.slot.value } });
    if (kind !== 'Stream') await h.actions[kind].onKeyUp({ action: r, payload: {} });
    const before = structuredClone(r.slot.value), writes = structuredClone(r.writes);
    // Act
    await h.send(r, 'canvas:import-preview', 3, { changes: { path: h.selected(JSON.stringify(draft)) } }, 'synthetic-pi', kind);
    await h.send(r, 'canvas:import-replace', 4, { changes: { previewId: '3' } }, 'synthetic-pi', kind);
    await h.send(r, 'canvas:import-cancel', 5, { changes: {} }, 'synthetic-pi', kind);
    // Assert
    assert.equal(stops, 0); assert.deepEqual(h.statQueries, []);
    assert.deepEqual(h.files, []); assert.deepEqual(r.slot.value, before); assert.deepEqual(r.writes, writes);
  });
}

test('concurrent direct JSON selection during storage is rejected and never queued', options, async t => {
  // Arrange: the second request supersedes correlation but cannot enqueue a commit.
  const h = harness(t), r = h.runtime('json-busy'); await h.appear(r); await h.claim(r);
  h.io.writeGate = h.hold();
  const firstPath = h.selected(JSON.stringify(draft)), nextPath = h.selected(JSON.stringify({ ...draft, title: 'later' }));
  const importing = h.send(r, 'canvas:import', 3, { changes: { path: firstPath } }); await h.io.writeEntered.promise;
  // Act
  await h.send(r, 'canvas:import', 4, { changes: { path: nextPath } }); const busy = h.replies.at(-1);
  h.io.writeGate.resolve(); await importing; await h.idle();
  const beforeRetry = { files: h.files.length, writes: r.writes.length, reads: h.reads.length };
  await h.send(r, 'canvas:import', 5, { changes: { path: nextPath } });
  // Assert: a stale managed orphan is allowed, but no hidden retry or stale settings save.
  assert.equal(busy.status, 'error'); assert.equal(busy.requestId, 4); assert.equal(busy.diagnosticCode, 'JSON_IMPORT_BUSY');
  assert.equal(busy.context, r.id); assert.equal(busy.inspectorId, 'synthetic-pi');
  assert.deepEqual(beforeRetry, { files: 1, writes: 0, reads: 1 });
  assert.equal(h.replies.some(reply => reply.requestId === 3 && reply.status === 'saved'), false);
  assert.equal(h.files.length, 2); assert.equal(r.slot.value.title, 'later'); assert.equal(h.replies.at(-1).status, 'saved');
  assert.deepEqual(h.launches, []);
});

for (const matching of [true, false]) {
  test(`direct JSON success waits for complete authority confirmation matching=${matching}`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('direct-confirmation'); await h.appear(r); await h.claim(r);
    const old = structuredClone(r.slot.value), gate = h.hold(), entered = deferred();
    r.getSettings = async () => { entered.resolve(structuredClone(r.slot.value)); return gate.promise; };
    // Act
    const importing = h.send(r, 'canvas:import', 3, { changes: { path: h.selected(JSON.stringify(draft)) } });
    const expected = await entered.promise; await h.idle();
    const premature = h.replies.some(reply => reply.requestId === 3);
    gate.resolve(matching ? expected : old); await importing; await h.idle();
    // Assert
    assert.equal(premature, false); assert.equal(h.files.length, 1); assert.equal(h.files[0].closed, true);
    assert.equal(h.replies.at(-1).status, matching ? 'saved' : 'error');
    assert.equal(Object.hasOwn(h.replies.at(-1), 'settings'), matching);
    if (matching) assert.deepEqual(h.replies.at(-1).settings, expected);
    else assert.equal(h.replies.at(-1).diagnosticCode, 'JSON_IMPORT_UNCERTAIN');
    assert.deepEqual(h.launches, []);
  });
}

for (const kind of ['Stream', 'Loop', 'Run']) {
  test(`built ${kind} JSON picker imports a script over 128 KiB, rejects invalid files and permits reselection`, options, async t => {
    // Arrange: actual browser bundle, backend validation, session and authority; only boundaries are faked.
    const h = harness(t), r = h.runtime('direct-browser', kind); await h.appear(r, kind);
    const fixture = createInspectorFixture(), queue = [], events = new Map(), timers = new Map();
    let socket, timerId = 0;
    class Socket {
      constructor() { socket = this; this.readyState = 0; }
      send(text) { const message = JSON.parse(text); if (message.event === 'sendToPlugin') queue.push(message.payload); }
      close() { this.readyState = 3; }
    }
    const window = { addEventListener(name, callback) { events.set(name, callback); } };
    runInNewContext(readFileSync(new URL('../git.renaudcerrato.deckforge.sdPlugin/ui/run.js', import.meta.url), 'utf8'), {
      window, document: { readyState: 'complete', getElementById: fixture.getElementById }, WebSocket: Socket,
      setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; }, clearTimeout(id) { timers.delete(id); },
    }, { timeout: 1000 });
    h.io.onReply = payload => socket.onmessage({ data: JSON.stringify({ event: 'sendToPropertyInspector', payload }) });
    async function pump() {
      while (queue.length) await h.actions[kind].onSendToPlugin({ action: r, payload: queue.shift() });
      await h.idle();
    }
    t.after(() => events.get('unload')());
    window.connectElgatoStreamDeckSocket('12345', 'synthetic-pi', 'registerPropertyInspector', '{}', JSON.stringify({ context: r.id, action: uuids[kind], payload: { settings: r.slot.value } }));
    socket.readyState = 1; socket.onopen(); await pump();
    const largeSource = `${source}# ${'é'.repeat(65_536)}\n`;
    const document = JSON.stringify({ ...draft, source: largeSource });
    const filename = h.selected(document);
    // Act: each valuechange is the complete user flow; no confirmation message is supplied.
    fixture.fields.importFile.value = filename;
    const firstImport = queue.find(request => request.type === 'canvas:import');
    await pump();
    const first = fixture.fields.executable.value, saved = structuredClone(r.slot.value), writes = structuredClone(r.writes);
    const firstStatus = fixture.fields.status.textContent;
    // Invalid Loop metadata belongs to the JSON file, never the local Interval control.
    fixture.fields.importFile.value = h.selected(kind === 'Loop' ? JSON.stringify({ ...draft, intervalSeconds: 0 }) : '{'); await pump();
    const rejected = { path: fixture.fields.executable.value, settings: structuredClone(r.slot.value), writes: structuredClone(r.writes), files: h.files.length };
    const rejectedStatus = fixture.fields.status.textContent;
    fixture.fields.importFile.value = h.selected(JSON.stringify(draft), { statError: true }); await pump();
    const readStatus = fixture.fields.status.textContent;
    h.io.writeFailure = true;
    fixture.fields.importFile.value = filename; await pump();
    const writeStatus = fixture.fields.status.textContent;
    h.io.writeFailure = false;
    fixture.fields.importFile.value = filename; await pump();
    const second = fixture.fields.executable.value, successStatus = fixture.fields.status.textContent;
    r.setSettings = async () => { throw Error('PRIVATE_STORAGE_TOKEN'); };
    fixture.fields.importFile.value = filename; await pump();
    const uncertainStatus = fixture.fields.status.textContent;
    // Assert: failed selection cannot mutate controls/settings, and success stays stopped with a unique file.
    assert.deepEqual(firstImport?.changes, { path: filename });
    assert.equal(first, h.files[0].filename);
    assert.equal(h.files[0].writes[0].value, largeSource);
    assert.deepEqual(rejected, { path: first, settings: saved, writes, files: 1 });
    assert.match(firstStatus, /imported.*press.*key/i);
    assert.match(rejectedStatus, /JSON file.*1 MiB/i); assert.doesNotMatch(rejectedStatus, /Interval|whole number of seconds/);
    assert.equal(successStatus, firstStatus);
    assert.match(readStatus, /read.*JSON file.*open/i); assert.match(writeStatus, /save.*imported script/i);
    assert.match(uncertainStatus, /confirm.*settings/i);
    assert.equal(new Set([rejectedStatus, readStatus, writeStatus, uncertainStatus]).size, 4);
    assert.doesNotMatch([readStatus, writeStatus, uncertainStatus].join(' '), /PRIVATE|unchanged|<script>/i);
    assert.equal(second, h.files[2].filename); assert.notEqual(h.files[0].filename, h.files[2].filename);
    assert.equal(h.files[2].writes[0].value, largeSource);
    assert.equal(fixture.fields.executable.value, second); // No unconfirmed hydration.
    assert.deepEqual(r.slot.value.extra, { keep: [true, 42] }); assert.deepEqual(h.launches, []);
    assert.equal(h.replies.at(-1).diagnosticCode, 'JSON_IMPORT_UNCERTAIN'); assert.equal(queue.length, 0);
    assert.equal(JSON.stringify(h.logs).includes('PRIVATE'), false);
  });
}

test('built Ask callback updates real settings and preserves failures across registration until confirmed retry', options, async t => {
  // Arrange: built browser code and actual import/authority/session logic, only external boundaries doubled.
  const h = harness(t), r = h.runtime('integration-key'); await h.appear(r);
  const fixture = createInspectorFixture(), queue = [], opened = [], events = new Map(), timers = new Map();
  let socket, timerId = 0, randomByte = 1;
  class Socket {
    constructor() { socket = this; this.readyState = 0; }
    send(text) { const message = JSON.parse(text); if (message.event === 'sendToPlugin') queue.push(message); else if (message.event === 'openUrl') opened.push(message.payload.url); }
    close() { this.readyState = 3; }
  }
  const window = { addEventListener(name, callback) { events.set(name, callback); } };
  runInNewContext(readFileSync(new URL('../git.renaudcerrato.deckforge.sdPlugin/ui/run.js', import.meta.url), 'utf8'), {
    window, document: { readyState: 'complete', getElementById: fixture.getElementById }, WebSocket: Socket, TextEncoder,
    crypto: { getRandomValues(bytes) { return bytes.fill(randomByte++); } },
    setTimeout(callback) { const id = ++timerId; timers.set(id, callback); return id; }, clearTimeout(id) { timers.delete(id); },
  }, { timeout: 1000 });
  h.io.onReply = payload => socket.onmessage({ data: JSON.stringify({ event: 'sendToPropertyInspector', payload }) });
  async function pump() {
    while (queue.length) await h.actions.Stream.onSendToPlugin({ action: r, payload: queue.shift().payload });
    await h.idle();
  }
  t.after(() => events.get('unload')());
  window.connectElgatoStreamDeckSocket('12345', 'synthetic-pi', 'registerPropertyInspector', '{}', JSON.stringify({ context: r.id, action: uuids.Stream, payload: { settings: r.slot.value } }));
  socket.readyState = 1; socket.onopen(); await pump();
  // Act: one conversation's actual prompt supplies the capability for revisions and explicit retry.
  fixture.fields.askChatgpt.dispatch('click'); await pump();
  const prompt = new URL(opened[0]).searchParams.get('q');
  const callback = new URL(prompt.match(/Return URL: (\S+)/)[1]);
  const query = new URLSearchParams(callback.search); for (const [key, value] of Object.entries(draft)) query.set(key, value);
  const malformed = new URLSearchParams(query); malformed.set('source', '');
  await h.receive(malformed); const rejectedFiles = h.files.length;
  await h.dispatch(query); await h.idle();
  const first = { path: fixture.fields.executable.value, status: fixture.fields.status.textContent };
  query.set('source', '#!/usr/bin/env python3\nprint("second")\n');
  await h.dispatch(query); await h.idle();
  const secondStatus = fixture.fields.status.textContent;
  socket.onmessage({ data: JSON.stringify({ event: 'sendToPropertyInspector', payload: {
    ...h.replies.at(-1), context: 'foreign-key', importSequence: 99, settings: { executable: '/foreign.py' },
  } }) });
  const afterForeign = fixture.fields.executable.value;
  fixture.fields.askChatgpt.dispatch('click'); await pump();
  const nextPrompt = new URL(opened[1]).searchParams.get('q');
  const retiredSuccess = fixture.fields.status.textContent;
  h.io.writeFailure = true; await h.dispatch(query); await h.idle();
  const failedImport = fixture.fields.status.textContent;
  fixture.fields.askChatgpt.dispatch('click'); await pump();
  const registeredAfterFailure = fixture.fields.status.textContent;
  h.io.writeFailure = false; await h.dispatch(query); await h.idle();
  // Assert: no mocked business logic, host durability or hardware claim.
  assert.equal(first.path, h.files[0].filename); assert.equal(first.status, 'Script imported. Press the key to run.');
  assert.equal(rejectedFiles, 0); assert.equal(secondStatus, first.status); assert.equal(afterForeign, h.files[1].filename);
  assert.equal(fixture.fields.executable.value, h.files[3].filename);
  assert.equal(retiredSuccess, ''); // A later action retires success, not a settings acknowledgment.
  assert.match(failedImport, /import.*confirm/i); assert.equal(registeredAfterFailure, failedImport);
  assert.equal(fixture.fields.status.textContent, first.status); // Applicable successful callback clears failure.
  assert.equal(new URL(nextPrompt.match(/Return URL: (\S+)/)[1]).searchParams.get('token'), query.get('token'));
  assert.match(prompt, /Reuse this same Return URL/); assert.notEqual(h.files[0].filename, h.files[1].filename);
  // The JSON budget applies to the complete file, not just the unescaped script.
  const fileThenLimit = /\bJSON\s+file\s+(?:(?:must|may|can)\s+be\s+(?:at\s+most|up\s+to|no\s+more\s+than)|(?:must\s+not|cannot)\s+exceed|within|(?:size\s+)?limit\s*:)\s*1\s*MiB\b/i;
  const limitThenFile = /\b1\s*MiB\s+(?:UTF[-‑]?8\s+)?(?:limit|budget|maximum)\s+(?:applies\s+to|covers|for)\s+(?:the\s+)?(?:(?:complete|entire|whole)\s+)?JSON\s+file\b/i;
  const hasJsonBudget = text => text.split(/(?<=[.!?])\s+/).some(sentence => {
    const inclusionLists = [
      sentence.match(/\b(?:including|counting|includes?|counts?)\s+([^;.!?]*)/i)?.[1],
      sentence.match(/(?:^|[,;:])\s*([^,;.!?]+?)\s+(?:included|counted)\b/i)?.[1],
    ];
    return (fileThenLimit.test(sentence) || limitThenFile.test(sentence)) && /\bUTF[-‑]?8\b/i.test(sentence)
      && inclusionLists.some(items => items && /\bescap\w*\b/i.test(items) && /\b(?:metadata|other fields)\b/i.test(items))
      && !/\b(?:before|exclud\w*|without|not\s+(?:includ\w*|count\w*))\s+(?:JSON\s+)?(?:escap\w*|metadata|other fields)\b/i.test(sentence);
  });
  assert.ok(hasJsonBudget(prompt), 'the prompt must apply 1 MiB UTF-8 to the JSON file including escaping and metadata');
  assert.ok(hasJsonBudget('The 1 MiB UTF-8 limit applies to the whole JSON file, counting metadata and JSON escaping.'));
  assert.ok(hasJsonBudget('The complete JSON file must be at most 1 MiB UTF-8, JSON escaping and metadata included.'));
  assert.equal(hasJsonBudget('Provide a JSON file. The script must be at most 1 MiB UTF-8 before JSON escaping and metadata.'), false);
  assert.equal(hasJsonBudget('The JSON file can include a script of at most 1 MiB UTF-8 before JSON escaping and metadata.'), false);
  assert.equal(hasJsonBudget('The JSON file can include a script of at most 1 MiB UTF-8, plus metadata and JSON escaping.'), false);
  assert.doesNotMatch(prompt, /\b(?:128\s*Ki?B|131[,_ ]?072)\b/i);
  assert.deepEqual(r.slot.value.extra, { keep: [true, 42] }); assert.deepEqual(r.slot.value.args, ['legacy']);
  assert.deepEqual(h.launches, []); assert.equal(JSON.stringify(h.logs).includes('PRIVATE'), false);
});

for (const kind of ['Stream', 'Loop', 'Run']) {
  test(`token callback configures only its ${kind} key with confirmed complete settings and no launch`, options, async t => {
    // Arrange: execute real plugin deep-link registration and the real adapter/authority graph.
    const h = harness(t), target = h.runtime('PRIVATE_TARGET', kind), other = h.runtime('other-key');
    await h.appear(target, kind); await h.appear(other); await h.arm(target, tokenA, kind);
    const original = structuredClone(target.slot.value), untouched = structuredClone(other.slot.value), registration = h.replies.at(-1);
    // Act
    const result = await h.dispatch(h.parameters(tokenA, { title: 'Imported title' })); await h.idle();
    // A visibility cycle must not turn an import into an implicit Start.
    await h.actions[kind].onWillDisappear({ action: target }); await h.appear(target, kind);
    // Assert: callback has no implicit Start and preserves the complete baseline.
    assert.equal(result.status, 'saved'); assert.equal(result.context, target.id);
    assert.equal(result.inspectorId, registration.inspectorId); assert.equal(result.requestId, registration.requestId);
    assert.deepEqual(target.writes, [{ ...original, executable: h.files[0].filename, argsText: '', cwd: '', title: 'Imported title',
      ...(kind === 'Run' ? {} : { resumeRequested: false }) }]);
    assert.deepEqual(result.settings, target.slot.value); assert.deepEqual(other.slot.value, untouched); assert.deepEqual(other.writes, []);
    assert.equal(h.files.length, 1); assert.equal(h.files[0].closed, true);
    assert.deepEqual(h.launches, []);
    assert.ok(h.logs.every(value => /^(?:SETTINGS_ACCEPTED_|SETTINGS_REJECTED_)/.test(value)));
    assert.equal(JSON.stringify(h.logs).includes('PRIVATE'), false);
  });
}

test('callback grammar, token targeting and invalid drafts reject before file I/O without consuming an unattempted token', options, async t => {
  // Arrange
  const h = harness(t), r = h.runtime('key'); await h.appear(r); await h.arm(r);
  const duplicate = h.parameters(); duplicate.append('source', 'other');
  const duplicateToken = h.parameters(); duplicateToken.append('token', tokenA);
  const missing = h.parameters(); missing.delete('extension');
  const cases = [h.parameters(tokenB), duplicate, duplicateToken, missing,
    h.parameters(tokenA, { source: '' }), h.parameters(tokenA, { extension: '../py' }),
    h.parameters(tokenA, { interpreter: 'relative' }), h.parameters(tokenA, { title: 'bad\0title' }),
    h.parameters(tokenA, { unknown: 'PRIVATE_UNKNOWN' }), h.parameters(tokenA, { source: 'x'.repeat(2000) })];
  // Act
  for (const query of cases) await h.receive(query);
  await h.receive(h.parameters(), '/wrong');
  const rejected = { files: h.files.length, writes: r.writes.length, replies: h.replies.length };
  await h.receive(h.parameters()); await h.idle();
  // Assert
  assert.deepEqual(rejected, { files: 0, writes: 0, replies: 3 });
  assert.equal(h.files.length, 1); assert.equal(r.writes.length, 1); assert.equal(h.replies.at(-1).status, 'saved');
  assert.deepEqual(h.launches, []); assert.equal(JSON.stringify(h.logs).includes('PRIVATE'), false);
});

for (const defect of ['foreign context', 'foreign inspector', 'stale request', 'invalid token', 'wrong action']) {
  test(`import prompt registration rejects ${defect} without authorizing a callback`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('key'); await h.appear(r); await h.claim(r);
    // Act
    const changes = { token: defect === 'invalid token' ? 'PRIVATE_BAD_TOKEN' : tokenA };
    await h.send(r, 'canvas:script', defect === 'stale request' ? 2 : 3,
      { changes, ...(defect === 'foreign context' ? { context: 'wrong-key' } : {}) },
      defect === 'foreign inspector' ? 'wrong-pi' : 'synthetic-pi', defect === 'wrong action' ? 'Run' : 'Stream');
    await h.receive(h.parameters()); await h.idle();
    // Assert
    assert.deepEqual(h.files, []); assert.deepEqual(r.writes, []); assert.deepEqual(h.launches, []);
    if (defect === 'invalid token') {
      assert.equal(h.replies.at(-1).status, 'error'); assert.equal(h.replies.at(-1).diagnosticCode, 'STATE_SAVE_FAILED');
      assert.equal(JSON.stringify(h.replies).includes('PRIVATE_BAD_TOKEN'), false);
    }
  });
}

test('one token cannot target two keys; busy callbacks drop but a later callback is admitted', options, async t => {
  // Arrange
  const h = harness(t), first = h.runtime('first'), other = h.runtime('other');
  await h.appear(first); await h.appear(other); await h.arm(first); await h.arm(other);
  const duplicateRegistration = h.replies.at(-1);
  h.io.writeGate = h.hold();
  // Act
  const importing = h.receive(h.parameters()); await h.io.writeEntered.promise;
  await h.receive(h.parameters()); const whileHeld = { files: h.files.length, writes: first.writes.length };
  h.io.writeGate.resolve(); await importing; await h.idle(); await h.receive(h.parameters()); await h.idle();
  // Assert
  assert.equal(duplicateRegistration.status, 'error'); assert.deepEqual(whileHeld, { files: 1, writes: 0 }); assert.equal(h.files.length, 2);
  assert.equal(first.writes.length, 2); assert.deepEqual(other.writes, []); assert.deepEqual(h.launches, []);
  assert.notEqual(h.files[0].filename, h.files[1].filename);
});

for (const stage of ['write', 'close']) {
  test(`registered import waits for file ${stage} completion before settings or a correlated result`, options, async t => {
    // Arrange: only the external file operation is held, not import or settings logic.
    const h = harness(t), r = h.runtime('completion-key'); await h.appear(r); await h.arm(r);
    const registration = h.replies.at(-1), original = structuredClone(r.slot.value), gate = h.hold();
    h.io[`${stage}Gate`] = gate;
    // Act: allow all runnable work to progress while the file boundary is held.
    const importing = h.dispatch(h.parameters()); await h.io[`${stage}Entered`].promise; await h.idle();
    const before = { writes: structuredClone(r.writes), settings: structuredClone(r.slot.value),
      results: h.replies.filter(reply => reply.type === 'canvas:script-result'), closed: h.files[0].closed };
    gate.resolve(); const result = await importing; await h.idle();
    // Assert: file completion is necessary, and releasing it really permits the same callback to save.
    assert.deepEqual(before, { writes: [], settings: original, results: [], closed: false });
    assert.equal(h.files[0].closed, true);
    assert.deepEqual(r.writes, [{ ...original, executable: h.files[0].filename, argsText: '', cwd: '', resumeRequested: false }]);
    assert.deepEqual(result, { type: 'canvas:script-result', context: r.id, inspectorId: registration.inspectorId,
      requestId: registration.requestId, importSequence: 1, status: 'saved', settings: r.slot.value });
    assert.deepEqual(h.launches, []);
  });
}

for (const matching of [true, false]) {
  test(`import completion waits for complete host confirmation and rejects mismatching readback=${!matching}`, options, async t => {
    // Arrange: file creation is not a settings acknowledgment or a launch authorization.
    const h = harness(t), r = h.runtime('key'); await h.appear(r); await h.arm(r);
    const old = structuredClone(r.slot.value), read = h.hold(), entered = deferred();
    r.getSettings = async () => { entered.resolve(structuredClone(r.slot.value)); return read.promise; };
    // Act
    const importing = h.receive(h.parameters()), expected = await entered.promise; await h.idle();
    const beforeReadback = h.replies.filter(reply => reply.type === 'canvas:script-result').length;
    read.resolve(matching ? expected : old); await importing;
    if (!matching) await h.receive(h.parameters());
    await h.idle();
    // Assert
    assert.equal(beforeReadback, 0); assert.equal(h.files.length, 1); assert.equal(r.writes.length, 1);
    assert.equal(h.replies.at(-1).status, matching ? 'saved' : 'error');
    assert.equal(Object.hasOwn(h.replies.at(-1), 'settings'), matching);
    if (matching) assert.deepEqual(h.replies.at(-1).settings, expected);
    else assert.equal(h.replies.some(reply => reply.type === 'canvas:script-result' && reply.status === 'saved'), false);
    assert.deepEqual(h.launches, []); assert.equal(JSON.stringify(h.logs).includes('PRIVATE'), false);
  });
}

for (const change of ['revision', 'same-facade owner', 'different-facade owner']) {
  test(`held import write cannot apply stale settings after ${change} changes`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('slot'); await h.appear(r); await h.arm(r);
    h.io.writeGate = h.hold(); const importing = h.receive(h.parameters()); await h.io.writeEntered.promise;
    // Act
    let current = r;
    if (change === 'revision') await h.send(r, 'canvas:edit', 4, { changes: { title: 'new local title' } });
    else {
      await h.actions.Stream.onWillDisappear({ action: r });
      r.slot.value = { ...r.slot.value, title: 'new owner' };
      const kind = change === 'same-facade owner' ? 'Stream' : 'Run';
      current = h.runtime(r.id, kind, undefined, r.slot); await h.appear(current, kind);
    }
    const latest = structuredClone(current.slot.value), writes = structuredClone(current.writes);
    h.io.writeGate.resolve(); await importing;
    if (change !== 'revision') await h.receive(h.parameters());
    await h.idle();
    // Assert: an already-created orphan is allowed; stale configuration application is not.
    assert.deepEqual(current.slot.value, latest); assert.deepEqual(current.writes, writes);
    assert.equal(h.files.length, 1); assert.equal(h.files[0].closed, true); assert.deepEqual(h.launches, []);
    assert.equal(h.replies.some(reply => reply.type === 'canvas:script-result' && reply.status === 'saved'), false);
    assert.deepEqual(current.slot.value.extra, { keep: [true, 42] }); assert.deepEqual(current.slot.value.args, ['legacy']);
  });
}

test('held import cannot bypass dispatched-write quarantine when the runtime owner is replaced', options, async t => {
  // Arrange
  const h = harness(t), r = h.runtime('slot'); await h.appear(r); await h.arm(r);
  h.io.writeGate = h.hold(); const importing = h.receive(h.parameters()); await h.io.writeEntered.promise;
  const read = h.hold(), entered = deferred();
  r.getSettings = async () => { entered.resolve(); return read.promise; };
  const editing = h.send(r, 'canvas:edit', 4, { changes: { title: 'dispatched edit' } }); await entered.promise;
  // Act
  const hiding = h.actions.Stream.onWillDisappear({ action: r });
  const written = structuredClone(r.slot.value);
  r.slot.value = { ...r.slot.value, title: 'moved owner' };
  const moved = h.runtime(r.id, 'Stream', undefined, r.slot), appearing = h.appear(moved);
  read.resolve(written); await Promise.all([editing, hiding, appearing]);
  await h.arm(moved, tokenB, 'Stream', 'new-pi');
  h.io.writeGate.resolve(); await importing; await h.receive(h.parameters(tokenB)); await h.idle();
  // Assert
  assert.equal(moved.writes.length, 1); assert.equal(moved.slot.value.title, 'moved owner');
  assert.equal(h.files.length, 1); assert.equal(h.replies.at(-1).status, 'error');
  assert.equal(h.replies.at(-1).diagnosticCode, 'STATE_SAVE_FAILED'); assert.deepEqual(h.launches, []);
});

for (const platform of ['darwin', 'win32']) {
  test(`real ${platform} writer uses unique exclusive files and literal interpreter argv`, options, async t => {
    // Arrange
    const h = harness(t, platform), interpreter = platform === 'win32' ? 'C:/synthetic/python.exe' : '/synthetic/python';
    const input = { ...draft, interpreter, args: `'{{script}}' 'two words' '$HOME'`, cwd: platform === 'win32' ? 'D:/work' : '/synthetic/work' };
    // Act
    const parsed = h.writer.parseScriptDraft(input);
    const first = await h.writer.writeImportedScript(parsed), second = await h.writer.writeImportedScript(parsed);
    // Assert
    assert.notEqual(h.files[0].filename, h.files[1].filename);
    assert.ok(h.opens.every(open => open.flags === 'wx' && open.mode === 0o700));
    assert.ok(h.files.every(file => file.closed && file.writes.length === 1 && file.writes[0].value === source && file.writes[0].encoding === 'utf8'));
    assert.equal(first.executable, interpreter); assert.equal(second.executable, interpreter); assert.equal(first.cwd, input.cwd);
    assert.deepEqual(parseArguments(first.argsText, platform === 'win32' ? 'win32' : 'posix'), [h.files[0].filename, 'two words', '$HOME']);
    const p = platform === 'win32' ? path.win32 : path.posix;
    const base = platform === 'win32' ? p.resolve('C:/synthetic/Local') : '/synthetic/home/Library/Application Support';
    assert.ok(h.files.every(file => p.dirname(file.filename) === p.join(base, 'git.renaudcerrato.deckforge', 'scripts')));
    assert.ok(h.files.every(file => file.filename.endsWith('.py'))); assert.deepEqual(h.launches, []);
  });
}

test('POSIX shebang import is directly executable, but Windows requires an explicit interpreter', options, async t => {
  // Arrange
  const mac = harness(t), windows = harness(t, 'win32');
  // Act
  const result = await mac.writer.writeImportedScript(mac.writer.parseScriptDraft(draft));
  const failure = await windows.writer.writeImportedScript(windows.writer.parseScriptDraft(draft)).catch(error => error);
  // Assert
  assert.equal(result.executable, mac.files[0].filename); assert.equal(result.argsText, '');
  assert.equal(mac.files[0].writes[0].value, source);
  assert.equal(failure.diagnosticCode, 'INVALID_SETTINGS'); assert.deepEqual(windows.opens, []);
});

test('exclusive collision refuses overwrite and does not retry with an unapproved filename', options, async t => {
  // Arrange
  const h = harness(t); h.io.uuid = '00000000-0000-4000-8000-000000000001';
  const parsed = h.writer.parseScriptDraft(draft); await h.writer.writeImportedScript(parsed);
  // Act
  const error = await h.writer.writeImportedScript(parsed).catch(value => value);
  // Assert
  assert.equal(error.code, 'EEXIST'); assert.equal(h.files.length, 1);
  assert.equal(h.files[0].writes.length, 1); assert.equal(h.files[0].closed, true);
});

for (const name of ['git.renaudcerrato.deckforge', 'scripts']) for (const kind of ['symlink', 'file']) {
  test(`writer rejects ${kind} at owned ${name} directory before opening a script`, options, async t => {
    // Arrange
    const h = harness(t); h.io.existing = true; h.io.badSegment = { name, kind };
    // Act
    const error = await h.writer.writeImportedScript(h.writer.parseScriptDraft(draft)).catch(value => value);
    // Assert
    assert.equal(error.diagnosticCode, 'INVALID_SETTINGS'); assert.deepEqual(h.opens, []);
  });
}
test('writer accepts existing real owned directories after their boundary checks', options, async t => {
  // Arrange
  const h = harness(t); h.io.existing = true;
  // Act
  await h.writer.writeImportedScript(h.writer.parseScriptDraft(draft));
  // Assert
  assert.equal(h.inspected.length, 2); assert.equal(h.files.length, 1); assert.equal(h.files[0].closed, true);
});
for (const base of [undefined, 'relative', String.raw`\\server\share`, String.raw`\\?\C:\local`]) {
  test('Windows import rejects missing or nonlocal storage bases without filesystem effects', options, async t => {
    // Arrange
    const h = harness(t, 'win32'); h.syntheticProcess.env = base === undefined ? {} : { LOCALAPPDATA: base };
    const parsed = h.writer.parseScriptDraft({ ...draft, interpreter: 'C:/python.exe' });
    // Act
    const error = await h.writer.writeImportedScript(parsed).catch(value => value);
    // Assert
    assert.equal(error.diagnosticCode, 'INVALID_SETTINGS'); assert.deepEqual(h.directories, []); assert.deepEqual(h.opens, []);
  });
}
for (const failure of ['write', 'close']) {
  test(`failed file ${failure} awaits handle close, redacts failure and permits an explicit retry`, options, async t => {
    // Arrange
    const h = harness(t), r = h.runtime('key'); await h.appear(r); await h.arm(r);
    const registration = h.replies.at(-1);
    h.io.writeFailure = failure === 'write'; h.io.closeFailure = failure === 'close';
    // Act
    await h.receive(h.parameters()); await h.idle();
    const result = h.replies.at(-1), failedFiles = h.files.length;
    h.io.writeFailure = h.io.closeFailure = false;
    await h.receive(h.parameters()); await h.idle();
    // Assert
    assert.equal(failedFiles, 1); assert.equal(h.files.length, 2); assert.equal(h.files[0].closeCalls, 1);
    assert.equal(h.files[0].closed, failure === 'write'); assert.equal(r.writes.length, 1);
    assert.deepEqual(result, { type: 'canvas:script-result', context: r.id, inspectorId: registration.inspectorId, requestId: registration.requestId, importSequence: 1, status: 'error' });
    assert.equal(h.replies.at(-1).status, 'saved'); assert.equal(h.replies.at(-1).importSequence, 2);
    assert.equal(JSON.stringify([result, h.logs]).includes('PRIVATE'), false); assert.deepEqual(h.launches, []);
  });
}

for (const [label, changes] of [
  ['empty source', { source: '' }], ['blank source', { source: ' \n' }], ['NUL source', { source: 'x\0' }],
  ['oversize UTF8 source', { source: 'é'.repeat(65537) }], ['extension traversal', { extension: '../py' }],
  ['uppercase extension', { extension: 'PY' }], ['relative interpreter', { interpreter: 'python' }],
  ['relative cwd', { cwd: 'work' }], ['unmatched quote', { args: "'unfinished" }],
  ['missing script argument', { interpreter: '/python', args: '' }],
  ['duplicate script argument', { interpreter: '/python', args: '{{script}} {{script}}' }],
  ['embedded script placeholder', { interpreter: '/python', args: 'prefix{{script}}' }],
  ['too many argv', { args: Array(257).fill('x').join(' ') }], ['oversize arg', { args: 'x'.repeat(8193) }],
  ['unknown field', { runRequested: true }],
]) {
  test(`real draft parser rejects ${label} before any writer boundary`, options, t => {
    // Arrange
    const h = harness(t), input = { ...draft, ...changes };
    // Act
    const parse = () => h.writer.parseScriptDraft(input);
    // Assert
    assert.throws(parse); assert.deepEqual(h.opens, []); assert.deepEqual(h.launches, []);
  });
}
test('draft source accepts the exact UTF8 bound and detaches accepted plaintext configuration', options, t => {
  // Arrange
  const h = harness(t), input = { source: 'é'.repeat(65536), extension: 'py', title: 'literal/a.txt' };
  // Act
  const parsed = h.writer.parseScriptDraft(input); input.source = 'changed';
  // Assert
  assert.equal(Buffer.byteLength(parsed.source, 'utf8'), 131072); assert.equal(parsed.title, 'literal/a.txt');
  assert.deepEqual(h.opens, []);
});
