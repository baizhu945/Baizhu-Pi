// Actual Pi parent/child sessions with deterministic provider errors; no network.
// node tests/subagent-failure-recovery.mjs <Pi SDK dir> [subagents package dir]
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [sdkDir, configuredPackage] = process.argv.slice(2);
assert(sdkDir, 'Expected Pi SDK directory');
const pluginDir = configuredPackage ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../extensions/subagents');
const require = createRequire(path.join(sdkDir, 'package.json'));
const dependencies = createRequire(path.join(process.env.PI_SUBAGENTS_TEST_DEPS ?? path.join(process.env.HOME, '.pi/agent/extensions/pi-subagents'), 'index.ts'));
const sdk = await import(pathToFileURL(path.join(sdkDir, 'dist/index.js')));
const { AssistantMessageEventStream } = await import(pathToFileURL(path.join(sdkDir, 'node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js')));
const { getCurrentTools } = await import(pathToFileURL(path.join(sdkDir, 'node_modules/@earendil-works/pi-ai/dist/utils/transcript.js')));
const { createJiti } = await import(pathToFileURL(require.resolve('jiti')));
const jiti = createJiti(import.meta.url, { fsCache: false, moduleCache: false, alias: {
  '@earendil-works/pi-coding-agent': path.join(sdkDir, 'dist/index.js'),
  '@earendil-works/pi-tui': require.resolve('@earendil-works/pi-tui'),
  '@earendil-works/pi-ai': path.join(sdkDir, 'node_modules/@earendil-works/pi-ai/dist/compat.js'),
  '@earendil-works/pi-agent-core': path.join(sdkDir, 'node_modules/@earendil-works/pi-agent-core/dist/index.js'),
  '@sinclair/typebox': dependencies.resolve('@sinclair/typebox'),
  croner: dependencies.resolve('croner'), nanoid: dependencies.resolve('nanoid'),
  typebox: require.resolve('typebox'), 'typebox/value': require.resolve('typebox/value'),
} });
const plugin = (await jiti.import(path.join(pluginDir, 'index.ts'))).default;
const runner = await jiti.import(path.join(pluginDir, 'src/agent-runner.ts'));
const {AgentManager} = await jiti.import(path.join(pluginDir, 'src/agent-manager.ts'));
const {createWorkflowHost} = await jiti.import(path.join(pluginDir, 'src/workflow/host.ts'));
const {createNestedSubagentTools} = await jiti.import(path.join(pluginDir, 'src/nested-tools.ts'));
const { compileJsonSchema } = await jiti.import(path.join(pluginDir, 'src/workflow/json-schema.ts'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const text = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('\n');
const hasRecovery = context => context.messages.some(m => text(m.content).includes('The previous model response failed with an upstream idle timeout.'));
async function until(predicate) {
  const deadline = Date.now() + 6000;
  while (!predicate()) { assert(Date.now() < deadline, 'Timed out waiting for fixture'); await wait(10); }
}
function fixtureUsage(cost) {
  return { input: cost ? 12 : 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: cost ? 12 : 0,
    cost: { input: cost, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } };
}

function respond(stream, model, content, error, cost = 0) {
  const message = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id,
    stopReason: error ? 'error' : content.some(p => p.type === 'toolCall') ? 'toolUse' : 'stop',
    ...(error ? { errorMessage: error } : {}), timestamp: Date.now(),
    usage: fixtureUsage(cost) };
  stream.push(error ? { type: 'error', reason: 'error', error: message } : { type: 'done', reason: message.stopReason, message });
  stream.end();
}

let sequence = 0;
async function setup(t, produce, retry = { enabled: true, maxRetries: 2, baseDelayMs: 1 }, {
  persist = false, parentCost = 0, nested = false, reportUsage = false,
} = {}) {
  const scratch = fs.mkdtempSync(path.join(tmpdir(), 'pi-subagent-recovery-'));
  const agentDir = path.join(scratch, 'agent');
  fs.mkdirSync(path.join(agentDir, 'agents'), { recursive: true });
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR, previousOffline = process.env.PI_OFFLINE, previousCwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = agentDir; process.env.PI_OFFLINE = '1'; process.chdir(scratch);
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ compaction: { enabled: false }, retry }));
  fs.writeFileSync(path.join(agentDir, 'subagents.json'), JSON.stringify({
    schedulingEnabled: false, rememberAgents: false, outputTranscript: false, reportUsage,
  }));
  fs.writeFileSync(path.join(agentDir, 'agents/recovery-fixture.md'), `---\nname: recovery-fixture\ndescription: Recovery fixture\ntools: read, write, edit\nextensions: false\nskills: false\ninherit_context: false\npersist_session: ${persist}\noutput_transcript: false\n---\nComplete the requested fixture.\n`);
  if (nested) fs.writeFileSync(path.join(agentDir, 'agents/nesting-fixture.md'),
    '---\nname: nesting-fixture\ndescription: Nesting fixture\nextensions: false\nskills: false\nallowed_subagents: all\noutput_transcript: false\n---\nDelegate the fixture.\n');
  const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const calls = [], models = [], events = [], failures = [];
  let api, ctx;
  const providerName = `recovery-fixture-${++sequence}`;
  const loader = new sdk.DefaultResourceLoader({ cwd: scratch, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [plugin, pi => {
      api = pi; pi.on('session_start', (_event, context) => { ctx = context; });
      for (const kind of ['subagents:completed', 'subagents:failed']) pi.events.on(kind, data => events.push({ kind, data }));
      pi.registerProvider(providerName, { api: providerName, apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:9',
        streamSimple(model, context) {
          const stream = new AssistantMessageEventStream();
          calls.push(context);
          models.push(model.id);
          queueMicrotask(async () => {
            try { const result = await produce(calls.length, context, scratch); respond(stream, model, result.content ?? [], result.error, result.cost); }
            catch (error) { respond(stream, model, [], String(error)); }
          });
          return stream;
        },
        models: ['fixture', 'alternate'].map(id => ({ id, name: id, reasoning: false, input: ['text'],
          contextWindow: 100000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } })),
      });
    }],
  });
  await loader.reload(); assert.deepEqual(loader.getExtensions().errors, []);
  const sessionManager = persist ? sdk.SessionManager.create(scratch, path.join(scratch, 'parent-sessions')) : sdk.SessionManager.inMemory(scratch);
  const { session } = await sdk.createAgentSession({ cwd: scratch, agentDir, settingsManager, resourceLoader: loader, sessionManager });
  await session.bindExtensions({ mode: 'sdk', onError: error => failures.push(error) });
  await session.setModel(session._modelRuntime.getModel(providerName, 'fixture'));
  session.agent.streamFunction = model => { const stream = new AssistantMessageEventStream(); queueMicrotask(() => respond(stream, model, [{ type: 'text', text: 'parent acknowledged' }], undefined, parentCost)); return stream; };
  const execute = (name, params, toolCallId = 'fixture') => loader.getExtensions().extensions.flatMap(e => [...e.tools.values()]).find(t => t.definition.name === name).definition.execute(toolCallId, params, undefined, undefined, ctx);
  const notifications = (parent = session) => parent.messages.filter(m => m.role === 'custom' && m.customType === 'subagent-notification');
  const manager = () => globalThis[Symbol.for('pi-subagents:manager')];
  let cleanupSession = session;
  const spawn = async (options = {}) => {
    const response = await execute('Agent', { subagent_type: 'recovery-fixture', description: 'Fixture work', prompt: 'Complete the fixture and return the result.', ...options });
    const id = response.details.agentId; assert(id, text(response.content)); return id;
  };
  const settled = async id => { await until(() => ['completed', 'error', 'stopped'].includes(manager().getRecord(id)?.status)); await until(() => notifications().some(m => text(m.content).includes(id))); return manager().getRecord(id); };
  t.after(async () => {
    if (cleanupSession) { await cleanupSession.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); cleanupSession.dispose(); }
    assert.deepEqual(failures, []); process.chdir(previousCwd);
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = previousOffline;
  });
  const reopenParent = async file => {
    await cleanupSession.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    cleanupSession.dispose();
    await loader.reload();
    const opened = await sdk.createAgentSession({ cwd: scratch, agentDir, settingsManager, resourceLoader: loader,
      sessionManager: sdk.SessionManager.open(file), modelRuntime: session.modelRuntime, model: session.model });
    cleanupSession = opened.session;
    await opened.session.bindExtensions({ mode: 'sdk', onError: error => failures.push(error) });
    opened.session.agent.streamFunction = session.agent.streamFunction;
    return opened.session;
  };
  return { session, api, ctx: () => ctx, calls, models, events, notifications, execute, manager, spawn, settled, scratch,
    agentDir, settingsManager, loader, reopenParent, setCleanupSession: value => { cleanupSession = value; } };
}

test('a child asks, receives a steering reply, reports and continues in the same run', { timeout: 20000 }, async t => {
  const question = 'QUESTION_MARKER Which input should I use?';
  const reply = 'PARENT_REPLY_MARKER Use the second input.';
  const report = Array.from({ length: 18 }, (_, i) => `REPORT_LINE_${i} result`).join('\n');
  const call = (id, name, args) => [{ type: 'toolCall', id, name, arguments: args }];
  const toolsFor = context => context.tools ?? getCurrentTools(context.messages);
  const transcript = context => context.messages.map(m => text(m.content)).join('\n');
  const notices = session => session.messages.filter(m => m.role === 'custom' && m.customType === 'subagent-message');
  const spawnedId = () => h.session.messages.find(m => m.role === 'toolResult' && m.toolCallId === 'spawn')?.details?.agentId;
  const h = await setup(t, async (n, context) => {
    const tool = toolsFor(context).find(tool => tool.name === 'send_to_parent');
    assert.deepEqual(Object.keys(tool.parameters.properties), ['message']);
    assert.deepEqual(tool.parameters.required, ['message']);
    if (n === 1) return { content: call('ask', 'send_to_parent', { message: question }) };
    if (n === 2) {
      // Keep the child running while the parent takes its own model/tool turn.
      await until(() => h.session.messages.some(m => m.role === 'toolResult' && m.toolCallId === 'answer'));
      await until(() => !h.session.isStreaming);
      return { content: call('report', 'send_to_parent', { message: report }) };
    }
    assert(transcript(context).includes(reply));
    // A plain status update must also reach the idle model before completion.
    await until(() => parentCalls.some(context => transcript(context).includes(report)));
    assert.equal(h.manager().getRecord(spawnedId()).status, 'running');
    return { content: [{ type: 'text', text: 'FINISHED_AFTER_COMMUNICATING' }] };
  }, { enabled: false }, { persist: true });
  let dispatched = false, answered = false;
  const parentCalls = [];
  h.session.agent.streamFunction = (model, context) => {
    parentCalls.push(context);
    const stream = new AssistantMessageEventStream();
    let content = [{ type: 'text', text: 'Acknowledged.' }];
    if (!dispatched) {
      dispatched = true;
      content = call('spawn', 'Agent', { subagent_type: 'recovery-fixture', name: 'fixture-helper',
        description: 'Communication fixture', prompt: 'Check the inputs.' });
    } else if (!answered && transcript(context).includes(question)) {
      answered = true;
      content = call('answer', 'steer_subagent', { agent_id: notices(h.session)[0].details.id, message: reply });
    }
    queueMicrotask(() => respond(stream, model, content));
    return stream;
  };
  await h.session.prompt('Delegate the fixture.');
  await until(spawnedId);
  const id = spawnedId();
  const record = await h.settled(id);
  assert.equal(record.result, 'FINISHED_AFTER_COMMUNICATING', record.error);
  assert.equal(h.calls.length, 3);
  assert.equal(record.session.messages.filter(m => m.role === 'toolResult' && !m.isError && m.toolName === 'send_to_parent').length, 2);
  assert(parentCalls.every(context => !toolsFor(context).some(tool => tool.name === 'send_to_parent')));
  assert(!h.session.getAllTools().some(tool => tool.name === 'send_to_parent'));
  await until(() => !h.session.isStreaming);
  const headers = [];
  for (const body of [question, report]) {
    const message = parentCalls.at(-1).messages.map(m => text(m.content)).find(content => content.includes(body));
    assert(message, 'The complete child message reaches the main model');
    const header = message.slice(0, message.indexOf(body));
    assert.match(header, /^Message from subagent /);
    headers.push(header);
    for (const field of ['@fixture-helper', 'recovery-fixture', 'Communication fixture', id]) {
      assert(header.includes(field), `Missing sender identity or task in ${header}`);
    }
    assert.match(header, /\b(?:if|when|as needed)\b/i, 'Replying is optional');
    assert.match(header, /\bsteer_subagent\b/);
    assert.match(header, /\bagent_id\b/);
  }
  assert.equal(headers[0], headers[1]);
  const verifyNotices = session => {
    const messages = notices(session);
    assert.equal(messages.length, 2);
    for (const [index, message] of messages.entries()) {
      assert.deepEqual(message.details, { id, description: 'Communication fixture' });
      assert.equal(message.display, true);
      assert(text(message.content).includes(index === 0 ? question : report));
    }
  };
  verifyNotices(h.session);
  verifyNotices(await h.reopenParent(h.session.sessionManager.getSessionFile()));
});

test('already-cancelled spawn never initializes or contacts a provider', { timeout: 15000 }, async t => {
  const h = await setup(t, () => { throw new Error('Unexpected provider request'); });
  await assert.rejects(runner.runAgent(h.ctx(), 'recovery-fixture', 'cancelled', {
    pi: h.api, signal: AbortSignal.abort(new DOMException('Cancelled fixture', 'AbortError')),
  }), {name: 'AbortError'});
  assert.equal(h.calls.length, 0);
});

test('cancellation at session creation cannot start a fresh model request', { timeout: 15000 }, async t => {
  const h = await setup(t, () => { throw new Error('Unexpected provider request'); });
  const controller = new AbortController(); let child;
  try {
    await assert.rejects(runner.runAgent(h.ctx(), 'recovery-fixture', 'cancelled', {
      pi: h.api, signal: controller.signal, onSessionCreated: session => { child = session; controller.abort(); },
    }), {name: 'AbortError'});
    assert.equal(h.calls.length, 0);
  } finally { if (child) { await child.extensionRunner.emit({type: 'session_shutdown', reason: 'quit'}); child.dispose(); } }
});

test('already-cancelled resume keeps the prior result without another provider request', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({content: [{type: 'text', text: 'FIRST_RESULT'}]}));
  const id = await h.spawn(), record = await h.settled(id);
  await assert.rejects(runner.resumeAgent(record.session, 'cancelled', {
    signal: AbortSignal.abort(new DOMException('Cancelled fixture', 'AbortError')),
  }), {name: 'AbortError'});
  assert.equal(h.calls.length, 1); assert.equal(record.result, 'FIRST_RESULT');
});

test('actual Pi runtime replacement stops old children and isolates their late results', { timeout: 15000 }, async t => {
  let release; const gate = new Promise(resolve => { release = resolve; });
  const h = await setup(t, async () => { await gate; return {content: [{type: 'text', text: 'OLD_SESSION_RESULT'}]}; });
  const id = await h.spawn(); await until(() => h.calls.length === 1);
  const oldRecord = h.manager().getRecord(id), oldSessionId = h.session.sessionManager.getSessionId();
  const services = {cwd: h.scratch, agentDir: h.agentDir, settingsManager: h.settingsManager,
    modelRuntime: h.session.modelRuntime, resourceLoader: h.loader, diagnostics: []};
  const runtime = new sdk.AgentSessionRuntime(h.session, services, async options => {
    const loader = new sdk.DefaultResourceLoader({cwd: options.cwd, agentDir: options.agentDir,
      settingsManager: h.settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true,
      noThemes: true, noContextFiles: true, extensionFactories: [plugin]});
    await loader.reload();
    const result = await sdk.createAgentSession({cwd: options.cwd, agentDir: options.agentDir,
      settingsManager: h.settingsManager, resourceLoader: loader, sessionManager: options.sessionManager,
      model: h.session.model, sessionStartEvent: options.sessionStartEvent});
    return {...result, services: {...services, resourceLoader: loader}, diagnostics: []};
  });
  runtime.setRebindSession(session => session.bindExtensions({mode: 'sdk'}));
  try {
    assert.deepEqual(await runtime.newSession(), {cancelled: false});
    h.setCleanupSession(runtime.session);
    assert.notEqual(runtime.session.sessionManager.getSessionId(), oldSessionId);
    assert.equal(oldRecord.status, 'stopped'); assert(oldRecord.abortController.signal.aborted);
    release(); await oldRecord.promise; await wait(150);
    assert(!JSON.stringify(runtime.session.messages).includes('OLD_SESSION_RESULT'));
    assert.equal(globalThis[Symbol.for('pi-subagents:manager')].getRecord(id), undefined);
  } finally { release(); }
});

test('worktree gates run before cleanup without exposing a premature completed status', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({content: [{type: 'text', text: 'VERIFIED_FIXTURE_RESULT'}]}));
  const manager = new AgentManager(); let releaseGate, gateCalls = 0, gateCwd;
  const waitGate = new Promise(resolve => { releaseGate = resolve; });
  const fakePi = {...h.api, exec: async (command, args, options) => {
    if (command === 'sh') { gateCalls++; gateCwd = options.cwd; await waitGate; return {code: 0, killed: false, stdout: 'verified', stderr: ''}; }
    if (command === 'git') {
      if (args[0] === 'worktree' && args[1] === 'add') fs.mkdirSync(args[3], {recursive: true});
      if (args[0] === 'worktree' && args[1] === 'remove') fs.rmdirSync(args[3]);
      const stdout = args.includes('--is-inside-work-tree') ? 'true' : args.includes('--show-toplevel') ? h.scratch
        : args.includes('HEAD') ? 'fixture-base-sha' : args.includes('--show-current') ? 'main' : '';
      return {code: 0, killed: false, stdout, stderr: ''};
    }
    throw new Error(`Unexpected fixture command ${command}`);
  }};
  const host = createWorkflowHost({pi: fakePi, ctx: h.ctx(), manager, workflowId: 'wf-fixture'});
  try {
    const pending = host.spawnAgent({agentId: 'wf-agent-0', index: 0, prompt: 'Complete the fixture.',
      label: 'Gate fixture', agentType: 'general-purpose', isolation: 'worktree', gate: 'verify fixture'});
    await until(() => gateCalls === 1);
    const record = manager.listAgents()[0];
    assert.equal(record.status, 'running'); assert.equal(record.completedAt, undefined);
    assert.equal(gateCwd, record.worktree.path); assert(fs.existsSync(gateCwd));
    releaseGate(); const result = await pending;
    assert.equal(result.ok, true); assert.equal(result.gate.ok, true); assert.equal(gateCalls, 1);
    assert.equal(record.status, 'completed'); assert(!fs.existsSync(gateCwd));
  } finally { releaseGate(); await manager.dispose(); }
});

test('nested branches execute their own agent definition and tool restrictions', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({content: [{type: 'text', text: 'LOCAL_BRANCH_RESULT'}]}));
  fs.mkdirSync(path.join(h.scratch, '.pi/agents'), {recursive: true});
  fs.writeFileSync(path.join(h.scratch, '.pi/agents/recovery-fixture.md'),
    '---\nname: recovery-fixture\ndescription: Branch-local fixture\ntools: none\nextensions: false\nskills: false\npersist_session: false\noutput_transcript: false\n---\nLOCAL_BRANCH_POLICY_TOKEN\n');
  let options;
  const tools = createNestedSubagentTools({manager: {
    getRecord: id => id === 'parent' ? {rootSessionId: 'root-fixture'} : undefined,
    spawn: (_pi, _ctx, _type, _prompt, value) => { options = value; return 'nested-fixture'; },
    awaitStartup: async () => {},
  }, pi: h.api, parentAgentId: 'parent', depth: 1, maxSubagentDepth: 2, allowedSubagents: 'all', configCwd: h.scratch});
  await tools[0].execute('fixture', {prompt: 'Execute branch task.', description: 'Branch fixture', subagent_type: 'recovery-fixture'}, undefined, undefined, h.ctx());
  assert(options.agentConfig); assert.deepEqual(options.agentConfig.builtinToolNames, []);
  const result = await runner.runAgent(h.ctx(), 'recovery-fixture', 'Execute branch task.', {pi: h.api, agentConfig: options.agentConfig});
  try {
    assert.deepEqual(result.session.getActiveToolNames(), []);
    assert(JSON.stringify(h.calls[0]).includes('LOCAL_BRANCH_POLICY_TOKEN'));
    assert.equal(result.responseText, 'LOCAL_BRANCH_RESULT');
  } finally { await result.session.extensionRunner.emit({type: 'session_shutdown', reason: 'quit'}); result.session.dispose(); }
});

test('idle timeout recovery reaches the existing retry and returns a real chunked file result', { timeout: 15000 }, async t => {
  const h = await setup(t, (n, context, scratch) => {
    if (n === 1) return { content: [{ type: 'text', text: 'Preparing report.' }], error: 'Upstream idle timeout exceeded' };
    if (n === 2) { assert(hasRecovery(context)); return { content: [{ type: 'toolCall', id: 'write-part', name: 'write', arguments: { path: path.join(scratch, 'report.txt'), content: 'FIRST_CHUNK\n' } }] }; }
    if (n === 3) return { content: [{ type: 'toolCall', id: 'append-part', name: 'edit', arguments: { path: path.join(scratch, 'report.txt'), oldText: 'FIRST_CHUNK\n', newText: 'FIRST_CHUNK\nSECOND_CHUNK\n' } }] };
    return { content: [{ type: 'text', text: 'FINAL_REPORT_RESULT' }] };
  });
  const id = await h.spawn(), record = await h.settled(id);
  assert.equal(record.status, 'completed'); assert.equal(record.result, 'FINAL_REPORT_RESULT');
  assert.equal(fs.readFileSync(path.join(h.scratch, 'report.txt'), 'utf8'), 'FIRST_CHUNK\nSECOND_CHUNK\n');
  assert.match(text(h.notifications()[0].content), /<task_result>[\s\S]*FINAL_REPORT_RESULT/);
  assert(!text(h.notifications()[0].content).includes('<task_error>'));
});

test('persistent idle timeouts obey the retry budget and report error plus partial output', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({ content: [{ type: 'text', text: 'Preparing report.' }], error: 'Upstream idle timeout exceeded' }));
  const id = await h.spawn(), record = await h.settled(id);
  assert.equal(record.status, 'error'); assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].messages.filter(m => text(m.content).includes('The previous model response failed')).length, 1);
  const result = text(h.notifications()[0].content);
  assert.match(result, /<task_error>\nUpstream idle timeout exceeded\n<\/task_error>/);
  assert.match(result, /<partial_output>\nPreparing report.\n<\/partial_output>/);
  assert(!result.includes('<task_result>'));
  assert.equal(h.events.filter(e => e.kind === 'subagents:failed').length, 1);
});

test('concurrent children recover independently and all results reach the parent', { timeout: 15000 }, async t => {
  const attempts = new Map();
  const h = await setup(t, (_n, context) => {
    const marker = context.messages.map(m => text(m.content)).join('\n').match(/FIXTURE_[ABC]/)?.[0];
    assert(marker); const attempt = (attempts.get(marker) ?? 0) + 1; attempts.set(marker, attempt);
    if (attempt === 1) return { error: 'Upstream idle timeout exceeded' };
    assert(hasRecovery(context));
    return { content: [{ type: 'text', text: `RESULT_${marker}` }] };
  });
  const responses = await Promise.all(['A', 'B', 'C'].map(label => h.execute('Agent', {
    subagent_type: 'recovery-fixture', description: `Concurrent ${label}`, prompt: `Complete FIXTURE_${label}.`,
  })));
  await Promise.all(responses.map(response => h.settled(response.details.agentId)));
  const payload = h.notifications().map(m => text(m.content)).join('\n');
  for (const label of ['A', 'B', 'C']) { assert.match(payload, new RegExp(`RESULT_FIXTURE_${label}`)); assert.equal(attempts.get(`FIXTURE_${label}`), 2); }
  assert.equal(h.events.filter(e => e.kind === 'subagents:completed').length, 3);
  assert.equal(h.events.filter(e => e.kind === 'subagents:failed').length, 0);
});

test('disabled retries do not gain an implicit extra request', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({ error: 'Upstream idle timeout exceeded' }), { enabled: false });
  assert.equal((await h.settled(await h.spawn())).status, 'error'); assert.equal(h.calls.length, 1);
});

test('authentication errors keep their real reason without timeout recovery', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({ content: [{ type: 'text', text: 'Partial work' }], error: '401 Invalid API key' }));
  await h.settled(await h.spawn()); assert.equal(h.calls.length, 1); assert(!hasRecovery(h.calls[0]));
  assert.match(text(h.notifications()[0].content), /<task_error>\n401 Invalid API key/);
});

test('other transient provider errors use normal retries without output-strategy steering', { timeout: 15000 }, async t => {
  const h = await setup(t, n => n === 1 ? { error: '503 Service unavailable' } : { content: [{ type: 'text', text: 'RECOVERED_NORMAL_RETRY' }] });
  assert.equal((await h.settled(await h.spawn())).status, 'completed'); assert.equal(h.calls.length, 2);
  assert(!hasRecovery(h.calls[1]));
});

test('resuming a failed child gets recovery guidance and returns only the new result', { timeout: 15000 }, async t => {
  const h = await setup(t, n => n === 1 ? { error: '401 Invalid API key' } : n === 2 ? { error: 'Upstream idle timeout exceeded' } : { content: [{ type: 'text', text: 'RESUME_RESULT' }] });
  const id = await h.spawn(); assert.equal((await h.settled(id)).status, 'error');
  await h.execute('Agent', { subagent_type: 'recovery-fixture', resume: id, description: 'Resume fixture', prompt: 'Continue the fixture.' });
  await until(() => h.manager().getRecord(id)?.status === 'completed');
  await until(() => h.notifications().length === 2);
  assert(hasRecovery(h.calls[2])); assert.equal(h.manager().getRecord(id).result, 'RESUME_RESULT');
  assert.match(text(h.notifications()[1].content), /<task_result>[\s\S]*RESUME_RESULT/);
});

test('steer_subagent delivers a message to a running child', { timeout: 15000 }, async t => {
  let release;
  const firstResponse = new Promise(resolve => { release = resolve; });
  const h = await setup(t, async (number, _context, scratch) => {
    if (number === 1) {
      await firstResponse;
      return { content: [{ type: 'toolCall', id: 'read-fixture', name: 'read',
        arguments: { path: path.join(scratch, 'fixture.txt') } }] };
    }
    return { content: [{ type: 'text', text: 'STEERING_RECEIVED' }] };
  });
  fs.writeFileSync(path.join(h.scratch, 'fixture.txt'), 'Fixture for the running child.');
  const message = 'Use the additional fixture instruction.';
  const id = await h.spawn();
  try {
    await until(() => h.calls.length === 1);
    const result = await h.execute('steer_subagent', { agent_id: id, message });
    assert.match(text(result.content), /Steering message sent/);
  } finally {
    release();
  }
  assert.equal((await h.settled(id)).result, 'STEERING_RECEIVED');
  assert(h.calls[1].messages.some(entry => entry.role === 'user' && text(entry.content).includes(message)));
});

test('concurrent steers continue a completed in-memory child once and deliver both messages', { timeout: 15000 }, async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const h = await setup(t, async n => {
    if (n === 1) return { content: [{ type: 'text', text: 'ORIGINAL_ANSWER' }] };
    if (n === 2) {
      await gate;
      return { content: [{ type: 'toolCall', id: 'read-on-resume', name: 'read', arguments: { path: 'fixture.txt' } }] };
    }
    return { content: [{ type: 'text', text: 'ANSWER_AFTER_BOTH_MESSAGES' }] };
  }, { enabled: false });
  fs.writeFileSync(path.join(h.scratch, 'fixture.txt'), 'Read during the resumed turn.');
  const id = await h.spawn({ name: 'fixture-helper', prompt: 'ORIGINAL_REQUEST' });
  const original = await h.settled(id);
  const originalSession = original.session;
  const followups = ['Check the additional input.', 'Also check the second input.'];
  try {
    const results = await Promise.all(followups.map((message, i) => h.execute('steer_subagent', {
      agent_id: i === 0 ? 'fixture-helper' : id, message,
    }, `follow-up-${i}`)));
    for (const result of results) assert(text(result.content).includes(id), text(result.content));
    assert.equal(h.manager().getRecord(id).status, 'running', 'Follow-up returns while the child is still working');
  } finally { release(); }
  await until(() => h.notifications().some(m => text(m.content).includes('ANSWER_AFTER_BOTH_MESSAGES')));
  assert.equal(h.manager().getRecord(id).session, originalSession);
  assert.deepEqual(h.notifications().map(m => m.details.id), [id, id]);
  const history = h.calls.at(-1).messages;
  assert(history.some(m => m.role === 'assistant' && text(m.content) === 'ORIGINAL_ANSWER'));
  assert.deepEqual(history.filter(m => m.role === 'user').map(m => text(m.content)), ['ORIGINAL_REQUEST', ...followups]);
});

async function withCleanupTimer(t, setupFixture) {
  let cleanup;
  const setInterval = globalThis.setInterval;
  const interval = t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    if (ms === 60_000) cleanup ??= callback;
    return setInterval(callback, ms, ...args);
  });
  try {
    const h = await setupFixture();
    assert(cleanup);
    return { ...h, evict(id) {
      h.manager().getRecord(id).completedAt = Date.now() - 11 * 60_000;
      cleanup();
      assert.equal(h.manager().getRecord(id), undefined);
    } };
  } finally {
    interval.mock.restore();
  }
}

for (const holdFollowup of [true, false]) {
  test(`steer before completion delivery preserves both results with a ${holdFollowup ? 'held' : 'fast'} follow-up`, { timeout: 15000 }, async t => {
    const first = 'ORIGINAL_COMPLETION', second = 'FOLLOWUP_COMPLETION';
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const h = await setup(t, async n => {
      if (n === 2 && holdFollowup) await gate;
      return { content: [{ type: 'text', text: n === 1 ? first : second }] };
    }, { enabled: false });
    const id = await h.spawn();
    await h.manager().waitForAll();
    assert.equal(h.manager().getRecord(id).result, first);
    assert.equal(h.notifications().length, 0, 'Steer while the first completion is still awaiting delivery');
    try {
      await h.execute('steer_subagent', { agent_id: id, message: 'Continue immediately.' });
      if (holdFollowup) {
        await until(() => h.notifications().length > 0);
        assert.match(text(h.notifications()[0].content), /<task_result>\s*ORIGINAL_COMPLETION\s*<\/task_result>/);
      }
    } finally { release(); }
    await h.manager().waitForAll();
    await until(() => h.notifications().some(m => text(m.content).includes(second)));
    const results = h.notifications().flatMap(m => Array.from(text(m.content).matchAll(/<task_result>([\s\S]*?)<\/task_result>/g), match => match[1].trim()));
    assert.deepEqual(results, [first, second]);
    const rows = h.notifications().flatMap(m => [m.details, ...(m.details.others ?? [])]);
    assert.deepEqual(rows.map(row => [row.id, row.status]), [[id, 'completed'], [id, 'completed']]);
  });
}

test('steer_subagent rejects an evicted child without saved history', { timeout: 15000 }, async t => {
  const h = await withCleanupTimer(t, () => setup(t, () => ({ content: [{ type: 'text', text: 'EPHEMERAL_ANSWER' }] })));
  const id = await h.spawn();
  await h.settled(id);
  h.evict(id);
  const denied = await h.execute('steer_subagent', { agent_id: id, message: 'Do not start over.' });
  assert.match(text(denied.content), /not found|no saved|no .*history|cannot|unavailable/i);
  assert.equal(h.manager().getRecord(id), undefined);
  assert.equal(h.calls.length, 1);
});

test('steer_subagent reopens the same saved child after eviction and parent restart', { timeout: 15000 }, async t => {
  const h = await withCleanupTimer(t, () => setup(t, n => ({
    content: [{ type: 'text', text: `SAVED_STEER_ANSWER_${n}` }],
  }), { enabled: false }, { persist: true }));
  const id = await h.spawn({ name: 'saved-helper', model: 'alternate' });
  const original = await h.settled(id);
  const file = original.sessionFile;
  const sessionId = original.session.sessionManager.getSessionId();
  const parentFile = h.session.sessionManager.getSessionFile();
  h.evict(id);
  let parent = h.session;
  for (const n of [2, 3]) {
    if (n === 3) parent = await h.reopenParent(parentFile);
    assert.equal(h.manager().getRecord(id), undefined);
    const message = `Continue with saved step ${n}.`;
    const result = await h.execute('steer_subagent', { agent_id: n === 2 ? 'saved-helper' : id, message });
    assert(text(result.content).includes(id), text(result.content));
    await until(() => h.notifications(parent).some(m => text(m.content).includes(`SAVED_STEER_ANSWER_${n}`)));
    const record = h.manager().getRecord(id);
    assert.equal(record.sessionFile, file);
    assert.equal(record.session.sessionManager.getSessionId(), sessionId);
    assert.equal(h.models.at(-1), 'alternate');
    assert.equal(h.notifications(parent).at(-1).details.id, id);
    const history = h.calls.at(-1).messages;
    assert(history.some(m => m.role === 'assistant' && text(m.content) === `SAVED_STEER_ANSWER_${n - 1}`));
    assert.equal(text(history.findLast(m => m.role === 'user').content), message);
  }
});

test('Agent.resume continues the same saved child after the cleanup timer evicts it', { timeout: 15000 }, async t => {
  const h = await withCleanupTimer(t, () =>
    setup(t, n => ({ content: [{ type: 'text', text: `RESULT_${n}` }] }), undefined, { persist: true }));
  const id = await h.spawn({ name: 'fixture-audit', model: 'alternate', isolated: true });
  const original = await h.settled(id);
  const file = original.sessionFile;
  assert(fs.existsSync(file));
  for (let n = 2; n <= 3; n++) {
    h.evict(id);
    const response = await h.execute('Agent', {
      subagent_type: 'unknown-fixture', resume: id, description: 'Continue fixture',
      ...(n === 3 && { model: 'invalid-override' }), prompt: `Continue with step ${n}.`,
    }, `resume-${n}`);
    assert.equal(response.details?.agentId, id, text(response.content));
    await until(() => h.notifications().length === n);
    const resumed = h.manager().getRecord(id);
    assert.equal(resumed.sessionFile, file);
    assert.equal(resumed.type, 'recovery-fixture');
    assert.equal(resumed.alias, 'fixture-audit');
    assert.equal(resumed.isolated, true);
    assert.equal(h.models[n - 1], 'alternate');
    assert.equal(resumed.result, `RESULT_${n}`);
    assert.equal(resumed.toolCallId, `resume-${n}`);
    assert.equal(h.notifications().at(-1).details.id, id);
    assert(h.calls[n - 1].messages.some(m => text(m.content) === `RESULT_${n - 1}`));
  }
});

test('parent cost includes background and nested requests while the child is still running', { timeout: 15000 }, async t => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const h = await setup(t, async (n, context) => {
    if (n === 1) return { cost: 0.125, content: [{ type: 'toolCall', id: 'delegate-cost', name: 'Agent',
      arguments: { subagent_type: 'recovery-fixture', description: 'Nested cost fixture', prompt: 'Run the nested fixture.' } }] };
    if (context.messages.some(m => m.role === 'user' && text(m.content) === 'Run the nested fixture.')) {
      await gate;
      return { cost: 0.25, content: [{ type: 'text', text: 'NESTED_COST_RESULT' }] };
    }
    return { cost: 0.5, content: [{ type: 'text', text: 'COST_RESULT' }] };
  }, undefined, { nested: true, parentCost: 1 });
  await h.session.prompt('Start the parent session.');
  const contextBefore = h.session.getContextUsage();
  const id = await h.spawn({ subagent_type: 'nesting-fixture' });
  await until(() => h.calls.length === 3);
  assert(h.session.getSessionStats().cost >= 1.125);
  assert(!h.session.sessionManager.getEntries().some(e => e.type === 'usage' && e.usage.cost.total === 0.25));
  assert.equal(h.session.getContextUsage().contextWindow, contextBefore.contextWindow);
  release();
  await h.settled(id);
  await until(() => h.session.sessionManager.getEntries().some(e => e.type === 'usage' && e.usage.cost.total === 0.25));
  const entries = h.session.sessionManager.getEntries().filter(e => e.type === 'usage' && e.kind === 'subagent');
  assert.equal(entries[0].usage.cost.total, 0.125);
  assert(entries.every(e => e.usage.input === 0));
  assert.equal(new Set(entries.map(e => e.note)).size, 2);
  const ownMessages = h.session.sessionManager.getEntries()
    .filter(e => e.type === 'message' && e.message.role === 'assistant').map(e => e.message);
  assert.equal(h.session.getSessionStats().tokens.input, ownMessages.reduce((sum, m) => sum + m.usage.input, 0));
  assert.equal(h.session.getSessionStats().cost, ownMessages.reduce((sum, m) => sum + m.usage.cost.total, 0)
    + entries.reduce((sum, e) => sum + e.usage.cost.total, 0));
});

test('saved child cost survives eviction, resume and reopening without counting it twice', { timeout: 15000 }, async t => {
  const h = await withCleanupTimer(t, () => setup(t, n => ({
    cost: n === 1 ? 0.125 : 0.25, content: [{ type: 'text', text: `SAVED_COST_${n}` }],
  }), undefined, { persist: true, reportUsage: true }));
  const id = await h.spawn();
  await h.settled(id);
  assert.equal(h.session.getSessionStats().cost, 0.125);
  h.evict(id);
  const file = h.session.sessionManager.getSessionFile();
  const parent = await h.reopenParent(file);
  assert.equal(parent.getSessionStats().cost, 0.125);
  await h.execute('Agent', { resume: id, subagent_type: 'recovery-fixture', description: 'Resume cost fixture', prompt: 'Continue.' });
  await until(() => h.notifications(parent).some(m => text(m.content).includes('SAVED_COST_2')));
  assert.equal(parent.getSessionStats().cost, 0.375);
  const restarted = await h.reopenParent(file);
  assert.equal(restarted.getSessionStats().cost, 0.375);
  assert.equal(restarted.getSessionStats().tokens.input, 24);
});

test('opening an old session restores child cost and credits amounts already carried by tool results', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({ cost: 0.5, content: [{ type: 'text', text: 'HISTORICAL_COST' }] }),
    undefined, { persist: true, parentCost: 1 });
  await h.session.prompt('Start the parent session.');
  await h.settled(await h.spawn());
  const manager = h.session.sessionManager;
  manager.appendMessage({ role: 'toolResult', toolName: 'Agent', toolCallId: 'legacy-cost', isError: false,
    content: [{ type: 'text', text: 'Old tool result' }], timestamp: Date.now(), usage: fixtureUsage(0.125) });
  const file = manager.getSessionFile();
  const previous = sdk.parseSessionEntries(fs.readFileSync(file, 'utf8'));
  const recorded = previous.find(e => e.type === 'usage' && e.kind === 'subagent');
  fs.writeFileSync(file, previous.filter(e => e !== recorded).map(entry => JSON.stringify(
    entry.parentId === recorded.id ? { ...entry, parentId: recorded.parentId } : entry,
  )).join('\n') + '\n');
  const first = await h.reopenParent(file);
  const recovered = first.sessionManager.getEntries().filter(e => e.type === 'usage' && e.kind === 'subagent');
  assert.deepEqual(recovered.map(e => e.usage.cost.total), [0.375]);
  const total = first.getSessionStats().cost;
  const second = await h.reopenParent(file);
  assert.equal(second.getSessionStats().cost, total);
  assert.equal(second.sessionManager.getEntries().filter(e => e.type === 'usage' && e.kind === 'subagent').length, 1);
});

test('a saved worktree child resumes from its previous branch in a new checkout', { timeout: 15000 }, async t => {
  const h = await withCleanupTimer(t, () => setup(t, (n, context) => {
    if (n === 1) return { content: [{ type: 'toolCall', id: 'worktree-write', name: 'write',
      arguments: { path: 'worktree-result.txt', content: 'saved worktree result' } }] };
    if (n === 3 || n === 5) return { content: [{ type: 'toolCall', id: `worktree-read-${n}`, name: 'read',
      arguments: { path: 'worktree-result.txt' } }] };
    return { content: [{ type: 'text', text: n === 2 ? 'WORKTREE_FIRST_RESULT'
      : text(context.messages.findLast(message => message.role === 'toolResult').content) }] };
  }, undefined, { persist: true }));
  const git = (...args) => execFileSync('git', args, { cwd: h.scratch, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('commit', '-qm', 'Base', '--allow-empty');
  const id = await h.spawn({ isolation: 'worktree' });
  const first = await h.settled(id);
  assert(first.worktreeResult.branch);
  assert(!fs.existsSync(first.worktree.path));
  h.evict(id);
  const result = await h.execute('Agent', { resume: id, subagent_type: 'recovery-fixture',
    description: 'Resume worktree', prompt: 'Read the saved file.' });
  assert.equal(result.details?.agentId, id, text(result.content));
  await until(() => h.notifications().length === 2);
  const resumed = h.manager().getRecord(id);
  assert.match(resumed.result, /saved worktree result/);
  assert.equal(resumed.sessionFile, first.sessionFile);
  assert.notEqual(resumed.worktree.path, first.worktree.path);
  assert(!fs.existsSync(path.join(h.scratch, 'worktree-result.txt')));
  assert(!fs.existsSync(resumed.worktree.path));
  const sessionId = resumed.session.sessionManager.getSessionId();
  const steer = await h.execute('steer_subagent', { agent_id: id, message: 'Read the saved file again.' });
  assert(text(steer.content).includes(id), text(steer.content));
  await until(() => h.notifications().length === 3);
  const steered = h.manager().getRecord(id);
  assert.equal(steered.session.sessionManager.getSessionId(), sessionId);
  assert.equal(steered.sessionFile, first.sessionFile);
  assert.equal(steered.status, 'completed', steered.error);
  assert.equal(steered.result, 'saved worktree result');
  assert(!fs.existsSync(path.join(h.scratch, 'worktree-result.txt')));
  assert(!fs.existsSync(steered.worktree.path));
});

for (const legacy of [false, true]) {
  test(`Agent.resume reopens a ${legacy ? 'legacy' : 'current'} child in the original parent session`, { timeout: 15000 }, async t => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    t.after(release);
    const h = await setup(t, async n => {
      if (n > 1) await gate;
      return { content: [{ type: 'text', text: `PARENT_REOPEN_${n}` }] };
    }, undefined, { persist: true });
    const id = await h.spawn({ model: 'alternate' });
    const original = await h.settled(id);
    const childFile = original.sessionFile;
    const parentFile = h.session.sessionManager.getSessionFile();
    const parentId = h.session.sessionManager.getSessionId();
    if (legacy) {
      const legacyLog = fs.readFileSync(parentFile, 'utf8').trimEnd().split('\n').map(line => {
        const entry = JSON.parse(line);
        if (entry.customType === 'subagents:record') {
          delete entry.data.resume;
          delete entry.data.handle;
          delete entry.data.alias;
        }
        return JSON.stringify(entry);
      });
      fs.writeFileSync(parentFile, legacyLog.join('\n') + '\n');
    }
    const other = sdk.SessionManager.create(h.scratch, path.dirname(parentFile));
    other.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'Unrelated parent' }],
      api: 'fixture', provider: 'fixture', model: 'fixture', stopReason: 'stop', timestamp: Date.now(),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } } });
    // A copied/forked parent log may carry the original completion record.
    const completion = h.session.sessionManager.getBranch().find(e => e.customType === 'subagents:record');
    other.appendCustomEntry('subagents:record', legacy ? { ...completion.data, resume: undefined } : completion.data);
    const params = { resume: id, subagent_type: 'recovery-fixture', description: 'Resume fixture', prompt: 'Continue after restart.' };
    await h.reopenParent(other.getSessionFile());
    const foreignSteer = await h.execute('steer_subagent', { agent_id: id, message: 'Continue in the wrong parent.' });
    await h.manager().waitForAll();
    const rejected = h.manager().getRecord(id);
    assert.match(rejected?.error ?? text(foreignSteer.content), /does not belong|not found|no saved|cannot find|could not find/i);
    assert(!rejected?.session);
    assert.equal(h.calls.length, 1);
    await h.reopenParent(other.getSessionFile());
    const denied = await h.execute('Agent', params);
    if (denied.details?.agentId) {
      await h.manager().waitForAll();
      assert.match(h.manager().getRecord(id).error, /does not belong/);
    } else {
      assert.match(text(denied.content), /no saved child session/);
    }
    assert.equal(h.calls.length, 1);

    const parent = await h.reopenParent(parentFile);
    assert.equal(parent.sessionManager.getSessionId(), parentId);
    assert.equal(h.manager().getRecord(id), undefined);
    const attempts = await Promise.all([h.execute('Agent', params), h.execute('Agent', params)]);
    assert.equal(attempts.filter(result => result.details?.agentId === id).length, 1);
    assert(attempts.some(result => /still (queued|running)/.test(text(result.content))));
    await until(() => h.calls.length === 2);
    release();
    await until(() => h.notifications(parent).some(m => text(m.content).includes('PARENT_REOPEN_2')));
    assert.equal(h.manager().getRecord(id).sessionFile, childFile);
    assert.equal(h.models[1], 'alternate');
    assert(h.calls[1].messages.some(m => text(m.content) === 'PARENT_REOPEN_1'));
  });
}

test('stopping during retry backoff cancels recovery without another model call', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({ error: 'Upstream idle timeout exceeded' }), { enabled: true, maxRetries: 2, baseDelayMs: 5000 });
  const id = await h.spawn(); await until(() => h.manager().getRecord(id)?.session?.isRetrying);
  const requestId = 'stop-fixture';
  const stopped = new Promise(resolve => { const off = h.api.events.on(`subagents:rpc:stop:reply:${requestId}`, reply => { off(); resolve(reply); }); });
  h.api.events.emit('subagents:rpc:stop', { requestId, agentId: id }); assert.deepEqual(await stopped, { success: true });
  assert.equal((await h.settled(id)).status, 'stopped'); assert.equal(h.calls.length, 1);
});

test('structured-output provider failures do not trigger an unrelated schema retry', { timeout: 15000 }, async t => {
  const h = await setup(t, () => ({ error: '401 Invalid API key' }), { enabled: false });
  const schema = compileJsonSchema({ type: 'object', properties: { result: { type: 'string' } }, required: ['result'] }); assert(schema.ok);
  const result = await runner.runAgent(h.ctx(), 'recovery-fixture', 'Return the fixture.', { pi: h.api, structuredOutput: schema.compiled });
  assert.equal(result.failure, '401 Invalid API key'); assert(!result.structuredRetried); assert.equal(h.calls.length, 1);
  await result.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); result.session.dispose();
});

test('structured-output shape errors still receive the intended single retry', { timeout: 15000 }, async t => {
  const h = await setup(t, n => n === 1 ? { content: [{ type: 'text', text: 'prose instead of schema' }] }
    : n === 2 ? { content: [{ type: 'toolCall', id: 'structured-result', name: 'StructuredOutput', arguments: { result: 'SCHEMA_RESULT' } }] }
    : { content: [{ type: 'text', text: 'structured result submitted' }] }, { enabled: false });
  const schema = compileJsonSchema({ type: 'object', properties: { result: { type: 'string' } }, required: ['result'] }); assert(schema.ok);
  const result = await runner.runAgent(h.ctx(), 'recovery-fixture', 'Return the fixture.', { pi: h.api, structuredOutput: schema.compiled });
  assert.equal(result.failure, undefined); assert.equal(result.structuredRetried, true);
  assert.deepEqual(JSON.parse(result.structuredJson), { result: 'SCHEMA_RESULT' });
  await result.session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }); result.session.dispose();
});
