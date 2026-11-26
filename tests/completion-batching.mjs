// Real Pi sessions and child sessions; deterministic in-memory provider, no network.
// Usage: node tests/completion-batching.mjs <Pi package dir> [Pi config source dir]
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [packageDir, configuredSource] = process.argv.slice(2);
assert(packageDir, 'Expected Pi package directory');
const sourceDir = configuredSource ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(path.join(packageDir, 'package.json'));
const dependencies = createRequire(path.join(process.env.PI_SUBAGENTS_TEST_DEPS ?? path.join(process.env.HOME, '.pi/agent/extensions/pi-subagents'), 'index.ts'));
const sdk = await import(pathToFileURL(path.join(packageDir, 'dist/index.js')));
const { AssistantMessageEventStream } = await import(pathToFileURL(path.join(packageDir, 'node_modules/@earendil-works/pi-ai/dist/utils/event-stream.js')));
const { getCurrentTools } = await import(pathToFileURL(path.join(packageDir, 'node_modules/@earendil-works/pi-ai/dist/utils/transcript.js')));
const { createJiti } = await import(pathToFileURL(require.resolve('jiti')));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const textOf = content => typeof content === 'string' ? content : (content ?? []).map(part => part.text ?? '').join('\n');
async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    assert(Date.now() < deadline, 'Timed out waiting for fixture state');
    await wait(10);
  }
}
function finish(stream, model, content = [{ type: 'text', text: 'done' }]) {
  const toolUse = content.some(part => part.type === 'toolCall');
  const message = { role: 'assistant', content, api: model.api, provider: model.provider, model: model.id,
    stopReason: toolUse ? 'toolUse' : 'stop', timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  stream.push({ type: 'done', reason: message.stopReason, message });
  stream.end();
}
let sequence = 0;
async function setup(t, plugin, probeExecute, options = {}) {
  const scratch = mkdtempSync(path.join(tmpdir(), 'pi-completion-batching-'));
  const agentDir = path.join(scratch, 'agent');
  mkdirSync(path.join(agentDir, 'agents'), { recursive: true });
  const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  const savedOffline = process.env.PI_OFFLINE;
  const savedCwd = process.cwd();
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_OFFLINE = '1';
  process.chdir(scratch);
  writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({ compaction: { enabled: false }, retry: { enabled: false } }));
  writeFileSync(path.join(agentDir, 'subagents.json'), JSON.stringify({ schedulingEnabled: false, rememberAgents: false,
    outputTranscript: false, defaultJoinMode: options.joinMode ?? 'async', workflowsEnabled: options.workflowsEnabled }));
  writeFileSync(path.join(agentDir, 'agents/completion-fixture.md'), '---\nname: completion-fixture\ndescription: Completion fixture\ntools: none\nextensions: false\nskills: false\ninherit_context: false\npersist_session: false\noutput_transcript: false\n---\nReturn the fixture result.\n');
  const jiti = createJiti(import.meta.url, { moduleCache: false, alias: {
    '@earendil-works/pi-coding-agent': path.join(packageDir, 'dist/index.js'),
    '@earendil-works/pi-tui': require.resolve('@earendil-works/pi-tui'),
    '@earendil-works/pi-ai': path.join(packageDir, 'node_modules/@earendil-works/pi-ai/dist/compat.js'),
    '@earendil-works/pi-agent-core': path.join(packageDir, 'node_modules/@earendil-works/pi-agent-core/dist/index.js'),
    '@sinclair/typebox': dependencies.resolve('@sinclair/typebox'),
    croner: dependencies.resolve('croner'), nanoid: dependencies.resolve('nanoid'),
    'typebox/value': require.resolve('typebox/value'),
    typebox: require.resolve('typebox'),
  } });
  const extensionPath = (plugin === 'background'
    ? [path.join(sourceDir, 'extensions/background-commands/background-commands.ts'), path.join(sourceDir, 'background-commands.ts')]
    : [path.join(sourceDir, 'subagents/index.ts'), path.join(sourceDir, 'pi-subagents/index.ts')])
    .find(existsSync);
  assert(extensionPath, `Could not find ${plugin} extension in ${sourceDir}`);
  const extension = (await jiti.import(extensionPath)).default;
  const { Type } = await import(pathToFileURL(require.resolve('typebox')));
  let api, ctx;
  const children = new Map();
  const providerName = `completion-fixture-${++sequence}`;
  const settingsManager = sdk.SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, steeringMode: 'one-at-a-time' });
  const loader = new sdk.DefaultResourceLoader({ cwd: scratch, agentDir, settingsManager,
    noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    extensionFactories: [extension, pi => {
      api = pi;
      pi.on('session_start', (_event, context) => { ctx = context; });
      pi.registerTool({ name: 'completion_probe', label: 'Completion probe', description: 'Fixture tool', parameters: Type.Object({}),
        async execute(...args) { if (probeExecute) await probeExecute(...args); return { content: [{ type: 'text', text: 'probe done' }] }; } });
      pi.registerProvider(providerName, { api: providerName, apiKey: 'fixture-only', baseUrl: 'http://127.0.0.1:9',
        streamSimple(model, context) {
          const marker = context.messages.map(message => textOf(message.content)).join('\n').match(/CHILD_[A-Z]+/)?.[0];
          assert(marker, 'Child prompt must contain fixture marker');
          const stream = new AssistantMessageEventStream();
          children.set(marker, () => finish(stream, model, [{ type: 'text', text: marker }]));
          return stream;
        },
        models: [{ id: 'fixture', name: 'Fixture', reasoning: false, input: ['text'], contextWindow: 100000, maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
      });
    }],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await sdk.createAgentSession({ cwd: scratch, agentDir, settingsManager, resourceLoader: loader,
    sessionManager: sdk.SessionManager.inMemory(scratch) });
  await session.bindExtensions({ mode: 'sdk', onError: error => { throw new Error(JSON.stringify(error)); } });
  await session.setModel(session._modelRuntime.getModel(providerName, 'fixture'));
  const requests = [];
  const modelTools = [];
  let releaseParent;
  session.agent.streamFunction = (model, context) => {
    requests.push(context.messages);
    modelTools.push((context.tools ?? getCurrentTools(context.messages)).map(tool => tool.name));
    const stream = new AssistantMessageEventStream();
    if (requests.length === 1) releaseParent = content => finish(stream, model, content);
    else queueMicrotask(() => finish(stream, model));
    return stream;
  };
  const execute = (name, params) => {
    const tool = loader.getExtensions().extensions.flatMap(ext => [...ext.tools.values()]).find(tool => tool.definition.name === name);
    assert(tool, `Tool ${name} is registered`);
    return tool.definition.execute('fixture-call', params, undefined, undefined, ctx);
  };
  const notifications = () => session.messages.filter(message => message.role === 'custom' &&
    message.customType === (plugin === 'background' ? 'background-command-result' : 'subagent-notification'));
  async function complete(marker) {
    const registry = globalThis[Symbol.for('pi-subagents:manager')];
    assert(registry);
    const id = registry.spawn(api, ctx, 'completion-fixture', marker, { model: session.model, thinkingLevel: 'off' });
    await until(() => children.has(marker));
    children.get(marker)();
    await until(() => registry.getRecord(id)?.status === 'completed');
    return id;
  }
  // Background status observations are direct fixture calls, never parent tool calls.
  async function completeBackground(marker) {
    const started = await execute('bg_run', { command: `printf '%s\\n' ${marker}`, name: marker });
    const id = started.content[0].text.split(' ')[0];
    const deadline = Date.now() + 5000;
    while (true) {
      const result = await execute('bg_status', { id });
      if (result.content[0].text.startsWith(`${id} exited`)) break;
      assert(Date.now() < deadline, 'Background command did not complete');
      await wait(10);
    }
    return id;
  }
  t.after(async () => {
    await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    session.dispose();
    process.chdir(savedCwd);
    if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
    if (savedOffline === undefined) delete process.env.PI_OFFLINE; else process.env.PI_OFFLINE = savedOffline;
  });
  return { session, loader, requests, modelTools, execute, notifications, api, children, complete: plugin === 'background' ? completeBackground : complete,
    async startParent() { const done = session.prompt('parent fixture'); await until(() => releaseParent); return { done, release: releaseParent }; } };
}

test('background: bg_list reports every running command to the model', { timeout: 20000 }, async t => {
  const h = await setup(t, 'background');
  assert.equal(textOf((await h.execute('bg_list', {})).content), 'No running background jobs');
  const parent = await h.startParent();
  await h.complete('CHILD_FINISHED');
  const running = [];
  for (let index = 0; index < 7; index++) {
    const command = `: bg-list-${index}\nexec sleep 60`;
    const started = await h.execute('bg_run', { command });
    running.push({ id: textOf(started.content).split(' ')[0], command });
  }
  await wait(1100);
  parent.release([{ type: 'toolCall', id: 'list', name: 'bg_list', arguments: {} }]);
  await parent.done;
  assert(h.modelTools[0].includes('bg_list'));
  const response = h.session.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'list');
  assert(response && !response.isError);
  const rows = textOf(response.content).split('\n\n');
  assert.equal(rows.length, running.length);
  for (const [index, { id, command }] of running.entries()) {
    const [header, ...lines] = rows[index].split('\n');
    assert.match(header, new RegExp(`^${id} [1-9]\\d*s$`));
    assert.equal(lines.join('\n'), `command: ${command}`);
  }
});

test('background: bg_status requires an ID and returns output for one job', { timeout: 20000 }, async t => {
  const h = await setup(t, 'background');
  const parent = await h.startParent();
  const id = await h.complete('CHILD_FIRST_TAIL');
  const otherId = await h.complete('CHILD_OTHER_OUTPUT');
  parent.release([
    { type: 'toolCall', id: 'missing', name: 'bg_status', arguments: {} },
    { type: 'toolCall', id: 'empty', name: 'bg_status', arguments: { id: '' } },
    { type: 'toolCall', id: 'unknown', name: 'bg_status', arguments: { id: 'unknown' } },
    { type: 'toolCall', id: 'valid', name: 'bg_status', arguments: { id, maxChars: 4 } },
  ]);
  await parent.done;
  const results = new Map(h.session.messages.filter(message => message.role === 'toolResult')
    .map(message => [message.toolCallId, message]));
  for (const callId of ['missing', 'empty']) {
    const response = results.get(callId);
    assert(response?.isError);
    assert.match(textOf(response.content), /Validation failed for tool "bg_status":[\s\S]*id/);
  }
  const unknown = results.get('unknown');
  assert(unknown?.isError);
  assert.match(textOf(unknown.content), /Unknown background job: unknown/);
  const valid = results.get('valid');
  assert(valid && !valid.isError);
  const output = textOf(valid.content);
  assert(output.startsWith(`${id} exited `));
  assert.match(output, /showing tail\):\nAIL\n$/);
  assert(!output.includes(otherId));

  const jobs = h.session.extensionRunner.getCommand('jobs');
  const notices = [];
  const ctx = { ui: { notify: message => notices.push(message) } };
  await jobs.handler('', ctx);
  assert(notices[0].includes(id) && notices[0].includes(otherId));
  await jobs.handler(id, ctx);
  assert.match(notices[1], /output .*:\nCHILD_FIRST_TAIL\n$/);
});

for (const plugin of ['background', 'subagents']) {
  test(`${plugin}: staggered completions during inference arrive after one tool call`, { timeout: 20000 }, async t => {
    const h = await setup(t, plugin);
    const parent = await h.startParent();
    for (const marker of ['CHILD_ONE', 'CHILD_TWO', 'CHILD_THREE']) { await h.complete(marker); await wait(350); }
    assert.equal(h.notifications().length, 0, 'Results stay outside the steering queue during inference');
    parent.release([{ type: 'toolCall', id: 'probe', name: 'completion_probe', arguments: {} }]);
    await parent.done;
    assert.equal(h.notifications().length, 1);
    for (const marker of ['CHILD_ONE', 'CHILD_TWO', 'CHILD_THREE']) {
      assert.match(textOf(h.notifications()[0].content), new RegExp(marker));
      assert.match(JSON.stringify(h.requests[1]), new RegExp(marker));
    }
    assert.equal(h.requests.length, 2, 'One continuation sees all three results');
    assert.equal(h.session.messages.filter(message => message.role === 'toolResult').length, 1);
  });
  test(`${plugin}: staggered completions during a tool call stay together`, { timeout: 20000 }, async t => {
    let h;
    h = await setup(t, plugin, async () => {
      for (const marker of ['CHILD_ONE', 'CHILD_TWO', 'CHILD_THREE']) { await h.complete(marker); await wait(350); }
    });
    const parent = await h.startParent();
    parent.release([{ type: 'toolCall', id: 'probe', name: 'completion_probe', arguments: {} }]);
    await parent.done;
    assert.equal(h.notifications().length, 1);
    assert.equal(h.requests.length, 2);
    assert.match(textOf(h.notifications()[0].content), /CHILD_ONE[\s\S]*CHILD_TWO[\s\S]*CHILD_THREE/);
  });
  test(`${plugin}: idle completion burst automatically wakes the parent once`, { timeout: 20000 }, async t => {
    const h = await setup(t, plugin);
    h.session.agent.streamFunction = (model, context) => {
      h.requests.push(context.messages);
      const stream = new AssistantMessageEventStream();
      queueMicrotask(() => finish(stream, model));
      return stream;
    };
    for (const marker of ['CHILD_ONE', 'CHILD_TWO', 'CHILD_THREE']) await h.complete(marker);
    await until(() => h.notifications().length === 1 && h.session.isIdle);
    assert.equal(h.requests.length, 1);
    assert.match(textOf(h.notifications()[0].content), /CHILD_ONE[\s\S]*CHILD_TWO[\s\S]*CHILD_THREE/);
  });
  test(`${plugin}: a final answer without tools also flushes pending results`, { timeout: 20000 }, async t => {
    const h = await setup(t, plugin);
    const parent = await h.startParent();
    await h.complete('CHILD_ONE');
    await wait(350);
    parent.release([{ type: 'text', text: 'first answer' }]);
    await parent.done;
    assert.equal(h.notifications().length, 1);
    assert.equal(h.requests.length, 2);
    assert.equal(h.session.messages.filter(message => message.role === 'toolResult').length, 0);
  });
}

test('subagents: grouped and independent results share one delivery', { timeout: 20000 }, async t => {
  const h = await setup(t, 'subagents', undefined, { joinMode: 'group' });
  const parent = await h.startParent();
  const started = await Promise.all(['CHILD_ONE', 'CHILD_TWO'].map(marker => h.execute('Agent', {
    subagent_type: 'completion-fixture', description: marker, prompt: marker, thinking: 'off',
  })));
  await until(() => h.children.size === 2);
  await wait(150); // allow the spawn group to finalize before any child finishes
  for (const marker of ['CHILD_ONE', 'CHILD_TWO']) h.children.get(marker)();
  const registry = globalThis[Symbol.for('pi-subagents:manager')];
  await until(() => started.every(result => registry.getRecord(result.details.agentId)?.status === 'completed'));
  await wait(350);
  await h.complete('CHILD_THREE');
  parent.release([{ type: 'toolCall', id: 'probe', name: 'completion_probe', arguments: {} }]);
  await parent.done;
  assert.equal(h.notifications().length, 1);
  assert.equal(h.requests.length, 2);
  assert.match(textOf(h.notifications()[0].content), /CHILD_ONE[\s\S]*CHILD_TWO[\s\S]*CHILD_THREE/);
  assert.equal(h.notifications()[0].details.others.length, 2);
});

test('subagents: legacy settings cannot restore workflow tools, flags, or menus', { timeout: 20000 }, async t => {
  const h = await setup(t, 'subagents', undefined, { workflowsEnabled: true });
  sdk.initTheme('dark', false);
  const extension = h.loader.getExtensions().extensions.find(extension => extension.commands.has('agents'));
  assert(extension);
  assert(!extension.flags.has('subagents-workflow-file'));
  const renderHistory = extension.entryRenderers.get('subagents:workflow');
  assert(renderHistory);
  const savedResult = renderHistory({ data: { name: 'Historical workflow', status: 'completed',
    startTime: 1000, endTime: 2000, progress: [], agentCount: 0, totalTokens: 0 } },
  {}, { fg: (_color, text) => text, bold: text => text });
  assert.match(savedResult.render(120).join('\n'), /Historical workflow/);
  let menuVisits = 0;
  let settingsRendered = false;
  await extension.commands.get('agents').handler('', {
    cwd: process.cwd(),
    ui: {
      async select(title, options) {
        assert.equal(title, 'Agents');
        assert(!options.some(option => option.startsWith('Workflows')));
        assert(options.some(option => option.startsWith('Agent types')));
        assert(options.includes('Settings'));
        return menuVisits++ === 0 ? 'Settings' : undefined;
      },
      async custom(factory) {
        const settings = factory(undefined, undefined, undefined, () => {});
        const screen = settings.render(120).join('\n');
        assert.match(screen, /Scheduling/);
        assert.doesNotMatch(screen, /Workflows/i);
        settingsRendered = true;
      },
    },
  });
  assert(settingsRendered);
  const parent = await h.startParent();
  parent.release([{ type: 'text', text: 'done' }]);
  await parent.done;
  for (const names of [h.api.getAllTools().map(tool => tool.name), h.modelTools[0]]) {
    assert(!names.includes('SubagentWorkflow'));
    assert(names.includes('Agent'));
    assert(names.includes('steer_subagent'));
  }
});

test('subagents: RPC consumption removes one result from the pending batch', { timeout: 20000 }, async t => {
  const h = await setup(t, 'subagents');
  const parent = await h.startParent();
  const consumed = await h.complete('CHILD_ONE');
  await h.complete('CHILD_TWO');
  const reply = await new Promise(resolve => {
    const unsubscribe = h.api.events.on('subagents:rpc:consume:reply:fixture', result => { unsubscribe(); resolve(result); });
    h.api.events.emit('subagents:rpc:consume', { requestId: 'fixture', agentId: consumed });
  });
  assert.deepEqual(reply, { success: true });
  parent.release([{ type: 'text', text: 'first answer' }]);
  await parent.done;
  assert.equal(h.notifications().length, 1);
  assert.doesNotMatch(textOf(h.notifications()[0].content), /CHILD_ONE/);
  assert.match(textOf(h.notifications()[0].content), /CHILD_TWO/);
});
