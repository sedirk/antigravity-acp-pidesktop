'use strict';

/**
 * 离线自测：node test/run-tests.js
 * 只覆盖纯逻辑（配置、并发限制、模型分组、消息归一化），不联网、不启动运行时。
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const configLib = require(path.join(root, 'lib/config.js'));
const { createLimiter, levelOfEffort, AcpRuntime, permissionOutcome } = require(path.join(root, 'lib/core.js'));
const serverLib = require(path.join(root, 'lib/server.js'));
const { normalizeMessages, flatten, canonicalizeText } = serverLib;
const bridgeLib = require(path.join(root, 'lib/bridge.js'));
const { createMcpServer } = require(path.join(root, 'lib/mcp.js'));
const manifest = require(path.join(root, 'manifest.json'));

const results = [];
async function suite(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (error) {
    results.push({ name, ok: false, error });
    console.log(`  FAIL  ${name}: ${error.message}`);
  }
}

function tempDir(prefix) {
  const dir = path.join(os.tmpdir(), `agy-test-${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  console.log('Antigravity ACP 网关自测');

  await suite('manifest: 基本字段与权限', async () => {
    assert.strictEqual(manifest.id, 'local.antigravity-acp');
    assert.ok(manifest.permissions.includes('background.service'));
    assert.ok(manifest.permissions.includes('ui.panel'));
    assert.strictEqual(manifest.ui.panel, 'renderer/config.html');
    assert.ok(fs.existsSync(path.join(root, manifest.ui.panel)));
    assert.strictEqual(manifest.contributes.services[0].id, 'antigravity-acp-gateway');
  });

  await suite('manifest: 不声明 provider（端点由用户自配，更自由）+ 工具回交默认开启', async () => {
    assert.strictEqual((manifest.contributes && manifest.contributes.providers) || undefined, undefined, '2.0.0 起不再声明 provider，改回自定义端点');
    assert.ok(!manifest.permissions.includes('provider.register'), '不再需要 provider.register');
    assert.ok(manifest.permissions.includes('background.service') && manifest.permissions.includes('ui.panel'));
  });

  await suite('config: 默认值、钳制与校验', async () => {
    const dir = tempDir('cfg');
    const cfg = configLib.loadConfig({ packageRoot: dir, dataPath: dir });
    assert.strictEqual(cfg.port, 41910);
    assert.strictEqual(cfg.bridgeTools, true, '工具回交默认开启，否则日志显示 true 但实际不生效');
    assert.strictEqual(configLib.loadConfig({ packageRoot: dir, dataPath: dir }).bridgeTools, true, '归一化必须保留 bridgeTools');
    assert.strictEqual(cfg.concurrency, 0, '并发默认必须关闭');
    assert.strictEqual(cfg.defaultEffort, '', '默认不干预思考档位');
    assert.deepStrictEqual(configLib.validatePatch({ defaultEffort: 'HIGH' }, { packageRoot: dir, dataPath: dir }).patch, { defaultEffort: 'high' });
    assert.strictEqual(configLib.validatePatch({ defaultEffort: 'max' }, { packageRoot: dir, dataPath: dir }).errors.length, 1);
    assert.ok(cfg.warnings.length > 0);

    const bad = configLib.validatePatch({ port: 'abc', proxy: 'ftp://x' }, { packageRoot: dir, dataPath: dir });
    assert.strictEqual(bad.errors.length, 2);

    const good = configLib.savePanel({ packageRoot: dir, dataPath: dir }, { port: '41911', concurrency: '1', proxy: 'http://127.0.0.1:10808' }, null);
    assert.strictEqual(good.ok, true);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.strictEqual(saved.port, 41911);
    assert.strictEqual(saved.concurrency, 1);
    assert.strictEqual(saved.proxy, 'http://127.0.0.1:10808');

    const reloaded = configLib.loadConfig({ packageRoot: dir, dataPath: dir });
    assert.strictEqual(reloaded.port, 41911);
    assert.strictEqual(reloaded.concurrency, 1);
  });

  await suite('limiter: 0 = 不限制；1 = 串行；排队超时', async () => {
    const free = createLimiter({ limit: 0, maxQueue: 4, queueTimeoutMs: 50 });
    let peak = 0;
    let active = 0;
    await Promise.all([1, 2, 3].map(() => free.run(async () => {
      active += 1; peak = Math.max(peak, active);
      await sleep(20);
      active -= 1;
    })));
    assert.strictEqual(peak, 3, 'limit=0 时不应被串行');

    const serial = createLimiter({ limit: 1, maxQueue: 4, queueTimeoutMs: 2000 });
    let running = 0;
    let maxRunning = 0;
    const order = [];
    await Promise.all([1, 2, 3].map((n) => serial.run(async () => {
      running += 1; maxRunning = Math.max(maxRunning, running);
      order.push(n);
      await sleep(15);
      running -= 1;
    })));
    assert.strictEqual(maxRunning, 1, 'limit=1 时必须串行');
    assert.deepStrictEqual(order, [1, 2, 3], '必须 FIFO');

    const timeout = createLimiter({ limit: 1, maxQueue: 4, queueTimeoutMs: 30 });
    const blocker = timeout.run(() => sleep(120));
    const queued = timeout.run(() => sleep(5));
    await assert.rejects(queued, (error) => error.code === 'QUEUE_TIMEOUT');
    await blocker;
    assert.strictEqual(timeout.stats().active, 0);
  });

  await suite('proxy: 系统代理解析与三档模式', async () => {
    const proxyLib = require(path.join(root, 'lib/proxy.js'));
    assert.strictEqual(proxyLib.parseProxyServer('127.0.0.1:10808'), 'http://127.0.0.1:10808');
    assert.strictEqual(proxyLib.parseProxyServer('http=127.0.0.1:8080;https=127.0.0.1:8443'), 'http://127.0.0.1:8443');
    assert.strictEqual(proxyLib.parseProxyServer('socks=127.0.0.1:1080'), 'http://127.0.0.1:1080');
    assert.strictEqual(proxyLib.parseProxyServer(''), '');
    assert.strictEqual(proxyLib.parseProxyServer('nonsense'), '');

    const sysOn = { enabled: true, server: '127.0.0.1:10808', pac: '' };
    assert.deepStrictEqual(proxyLib.resolveProxy({ proxyMode: 'auto' }, sysOn).source, 'system');
    assert.strictEqual(proxyLib.resolveProxy({ proxyMode: 'auto' }, sysOn).url, 'http://127.0.0.1:10808');

    const sysOff = { enabled: false, server: '', pac: '' };
    assert.strictEqual(proxyLib.resolveProxy({ proxyMode: 'auto' }, sysOff).url, '');
    assert.strictEqual(proxyLib.resolveProxy({ proxyMode: 'direct' }, sysOn).url, '', 'direct 必须无视系统代理');
    assert.strictEqual(proxyLib.resolveProxy({ proxyMode: 'manual', proxy: 'http://10.0.0.2:3128' }, sysOn).url, 'http://10.0.0.2:3128');
    assert.strictEqual(proxyLib.resolveProxy({ proxyMode: 'manual', proxy: '' }, sysOn).url, '');

    const pacOnly = { enabled: true, server: '', pac: 'http://x/proxy.pac' };
    const pacResult = proxyLib.resolveProxy({ proxyMode: 'auto' }, pacOnly);
    assert.strictEqual(pacResult.url, '');
    assert.ok(pacResult.note.includes('PAC'));
  });

  await suite('limiter: 队满直接拒绝', async () => {
    const limiter = createLimiter({ limit: 1, maxQueue: 1, queueTimeoutMs: 5000 });
    const first = limiter.run(() => sleep(80));
    const second = limiter.run(() => sleep(10));
    await assert.rejects(limiter.run(() => sleep(10)), (error) => error.code === 'QUEUE_FULL');
    await Promise.all([first, second]);
  });

  await suite('models: 档位后缀自动分组 + effort 解析', async () => {
    const acp = new AcpRuntime({ getConfig: () => ({ modelCacheMs: 0, cwd: '.' }), log: () => {} });
    acp.discovery = {
      at: Date.now(),
      raw: [
        { id: 'gemini-4-carbon-low' }, { id: 'gemini-4-carbon-medium' }, { id: 'gemini-4-carbon-high' },
        { id: 'gemini-4-hydrogen-low' }, { id: 'gemini-4-hydrogen-medium' }, { id: 'gemini-4-hydrogen-high' }, { id: 'gemini-4-hydrogen-xhigh' },
        { id: 'solo-model' },
      ],
      groups: new Map([
        ['gemini-4-carbon', { base: 'gemini-4-carbon', names: ['Gemini 4 Carbon (Medium)'], levels: new Map([['low', 'gemini-4-carbon-low'], ['medium', 'gemini-4-carbon-medium'], ['high', 'gemini-4-carbon-high']]) }],
        ['gemini-4-hydrogen', { base: 'gemini-4-hydrogen', names: ['Gemini 4 Hydrogen (XHigh)'], levels: new Map([['low', 'gemini-4-hydrogen-low'], ['medium', 'gemini-4-hydrogen-medium'], ['high', 'gemini-4-hydrogen-high'], ['xhigh', 'gemini-4-hydrogen-xhigh']]) }],
        ['solo-model', { base: 'solo-model', names: ['Solo'], levels: new Map() }],
      ]),
    };
    assert.strictEqual(await acp.resolveModel('gemini-4-carbon', 'low'), 'gemini-4-carbon-low');
    assert.strictEqual(await acp.resolveModel('gemini-4-carbon', 'high'), 'gemini-4-carbon-high');
    assert.strictEqual(await acp.resolveModel('gemini-4-carbon', undefined), 'gemini-4-carbon-medium');
    assert.strictEqual(await acp.resolveModel('solo-model', 'high'), 'solo-model');
    assert.strictEqual(await acp.resolveModel('gemini-4-carbon-low', 'high'), 'gemini-4-carbon-high');

    // xhigh 与自适应档位降级
    assert.strictEqual(await acp.resolveModel('gemini-4-hydrogen', 'xhigh'), 'gemini-4-hydrogen-xhigh');
    assert.strictEqual(await acp.resolveModel('gemini-4-hydrogen-xhigh', 'low'), 'gemini-4-hydrogen-low');
    assert.strictEqual(await acp.resolveModel('gemini-4-carbon', 'xhigh'), 'gemini-4-carbon-high'); // carbon 没有 xhigh，就近降级为 high
    assert.strictEqual(await acp.resolveModel('gemini-4-carbon', 'minimal'), 'gemini-4-carbon-low'); // carbon 没有 minimal，就近降级为 low

    // 回归：模型发现缓存是空的（运行时重启过 / 预热失败）时，也绝不能把裸虚拟名发给运行时。
    // 运行时只认带档位后缀的 id：Rejecting model gemini-4-carbon: not available under the active auth method.
    const blind = new AcpRuntime({ getConfig: () => ({ modelCacheMs: 0, cwd: '.' }), log: () => {} });
    blind.discovery = { at: 0, raw: [], groups: new Map() };
    blind.discover = async () => { throw new Error('runtime not ready'); };
    assert.strictEqual(await blind.resolveModel('gemini-4-carbon', 'high'), 'gemini-4-carbon-high');
    assert.strictEqual(await blind.resolveModel('gemini-4-hydrogen', 'xhigh'), 'gemini-4-hydrogen-xhigh');
    // 列表已知但没有这个模型：明确报错（附可用列表）。绝不能静默换个模型冒充。
    await assert.rejects(() => acp.resolveModel('no-such-model', 'high'), /当前不可用/);
    assert.strictEqual(levelOfEffort('xhigh'), 'xhigh');
    assert.strictEqual(levelOfEffort('minimal'), 'minimal');
  });

  await suite('messages: Chat 与 Responses 两种入参归一化', async () => {
    const pick = (arr) => arr.map(({ role, content }) => ({ role, content }));
    const chat = normalizeMessages({ messages: [{ role: 'user', content: 'hi' }] });
    assert.deepStrictEqual(pick(chat), [{ role: 'user', content: 'hi' }]);
    const responses = normalizeMessages({
      instructions: 'be brief',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'hello' }] }],
    }, { responses: true });
    assert.deepStrictEqual(pick(responses), [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hello' }]);
    const flat = normalizeMessages({ input: 'just text' }, { responses: true });
    assert.deepStrictEqual(pick(flat), [{ role: 'user', content: 'just text' }]);
  });

  await suite('images: data URL 透传成 ACP 图片块', async () => {
    const { buildPromptBlocks, normalizeMessages } = require(path.join(root, 'lib/server.js'));
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
    const messages = normalizeMessages({
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: '这张图什么颜色' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } }],
      }],
    });
    assert.strictEqual(messages[0].content, '这张图什么颜色');
    assert.strictEqual(messages[0].images.length, 1, '应收集到图片');
    const blocks = await buildPromptBlocks(messages[0].content, messages[0].images);
    assert.strictEqual(blocks[0].type, 'text');
    assert.strictEqual(blocks[1].type, 'image');
    assert.strictEqual(blocks[1].mimeType, 'image/png');
    assert.strictEqual(blocks[1].data, png);

    const inputImage = normalizeMessages({
      input: [{ role: 'user', content: [{ type: 'input_image', image_url: `data:image/jpeg;base64,${png}` }] }],
    }, { responses: true });
    assert.strictEqual(inputImage[0].images.length, 1, 'Responses 的 input_image 也要收集');
  });

  await suite('documents: input_file / file / document → resource_link', async () => {
    const { collectDocuments, documentBlock, buildPromptBlocks } = require(path.join(root, 'lib/server.js'));
    const dir = tempDir('attach');
    const bytes = Buffer.from('%PDF-1.4\nfake pdf for tests\n');
    const dataUrl = `data:application/pdf;base64,${bytes.toString('base64')}`;

    const chatDoc = collectDocuments([{ type: 'file', file: { filename: 'a.pdf', file_data: dataUrl } }]);
    assert.strictEqual(chatDoc.length, 1);
    assert.strictEqual(chatDoc[0].name, 'a.pdf');
    const respDoc = collectDocuments([{ type: 'input_file', filename: 'b.pdf', file_data: dataUrl }]);
    assert.strictEqual(respDoc.length, 1);
    assert.strictEqual(respDoc[0].name, 'b.pdf');
    const claudeDoc = collectDocuments([{ type: 'document', name: 'c.pdf', source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') } }]);
    assert.strictEqual(claudeDoc.length, 1);
    assert.strictEqual(claudeDoc[0].name, 'c.pdf');
    assert.deepStrictEqual(collectDocuments([{ type: 'file', file: { filename: 'x.pdf', file_id: 'file-123' } }])[0].unsupported, 'file_id');

    const { block } = await documentBlock(chatDoc[0], dir);
    assert.strictEqual(block.type, 'resource_link');
    assert.strictEqual(block.mimeType, 'application/pdf');
    assert.strictEqual(block.name, 'a.pdf');
    assert.ok(block.uri.startsWith('file:///'), '必须是 file:// URI，运行时只认这个');
    const saved = fs.readdirSync(dir).filter((name) => name.endsWith('.pdf'));
    assert.strictEqual(saved.length, 1, '附件应落盘为一个 PDF');
    assert.strictEqual(fs.statSync(path.join(dir, saved[0])).size, bytes.length);

    const blocks = await buildPromptBlocks('看附件', [], chatDoc, dir);
    assert.strictEqual(blocks[0].type, 'text');
    assert.strictEqual(blocks[1].type, 'resource_link');
    const textDoc = await buildPromptBlocks('看附件', [], [{ name: 'note.txt', inlineText: 'hello' }], dir);
    assert.ok(textDoc[1].text.includes('hello'), '纯文本文档应内联成文本');
  });

  await suite('tools: 权限策略决定 search_web 能不能跑', async () => {
    const params = {
      sessionId: 's1',
      toolCall: { toolCallId: 't1', title: 'Run search_web?', kind: 'search', status: 'pending' },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    };
    const allowed = permissionOutcome('search', params);
    assert.strictEqual(allowed.decision, 'allow');
    assert.deepStrictEqual(allowed.outcome, { outcome: 'selected', optionId: 'allow-once' });
    assert.strictEqual(permissionOutcome('none', params).outcome.optionId, 'reject');
    assert.strictEqual(permissionOutcome('all', params).decision, 'allow');
    const edit = { ...params, toolCall: { toolCallId: 't2', title: 'Run run_command?', kind: 'execute' } };
    assert.strictEqual(permissionOutcome('search', edit).decision, 'reject');
    assert.strictEqual(permissionOutcome('all', edit).decision, 'allow');
    const bare = { toolCall: { kind: 'search' }, options: [] };
    assert.deepStrictEqual(permissionOutcome('search', bare).outcome, { outcome: 'cancelled' });
  });

  await suite('config: toolPolicy 校验与默认值', async () => {
    const ctx = { packageRoot: root, dataPath: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-policy-')) };
    assert.strictEqual(configLib.validatePatch({ toolPolicy: 'all' }, ctx).patch.toolPolicy, 'all');
    assert.ok(configLib.validatePatch({ toolPolicy: 'yes' }, ctx).errors.some((e) => e.includes('工具权限')));
    const saved = configLib.savePanel(ctx, { toolPolicy: 'none' }, null);
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(configLib.loadConfig(ctx).toolPolicy, 'none');
    assert.strictEqual(configLib.loadConfig({ packageRoot: root, dataPath: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-policy2-')) }).toolPolicy, 'all', '默认不设防：本插件不再当第三道防火墙');
  });

  await suite('session: 会话键跨轮稳定（否则每轮都退化成新会话）', async () => {
    const { keyFor } = require(path.join(root, 'lib/server.js'));
    const a = [{ role: 'system', content: '你是助手' }, { role: 'user', content: '甲' }];
    const b = [{ role: 'system', content: '你是助手' }, { role: 'user', content: '乙' }];
    assert.notStrictEqual(keyFor(a), keyFor(b), '不同开场白不能撞进同一个会话');
    const turn2 = [...a, { role: 'assistant', content: '收到' }, { role: 'user', content: '继续' }];
    const turn3 = [...turn2, { role: 'assistant', content: '好' }, { role: 'user', content: '再继续' }];
    assert.strictEqual(keyFor(a), keyFor(turn2), '同一对话第 2 轮必须命中第 1 轮的 key');
    assert.strictEqual(keyFor(a), keyFor(turn3), '同一对话第 3 轮同样命中');
    assert.strictEqual(keyFor(turn2), keyFor(turn2), '同一对话多次计算必须稳定');
    // 宿主给了会话标识时以宿主为准（同一标识、不同内容也视为同一会话）
    assert.strictEqual(
      keyFor(a, { prompt_cache_key: 'conv-1' }),
      keyFor(b, { prompt_cache_key: 'conv-1' }),
      'prompt_cache_key 优先',
    );
    assert.notStrictEqual(
      keyFor(a, { prompt_cache_key: 'conv-1' }),
      keyFor(a, { prompt_cache_key: 'conv-2' }),
      '不同会话标识必须分开',
    );
    assert.strictEqual(
      keyFor(a, { metadata: { conversation_id: 'x' } }),
      keyFor(b, { metadata: { conversation_id: 'x' } }),
      'metadata.conversation_id 同样生效',
    );
  });

  await suite('session: 会话键不含模型（换档位/换模型都不换会话）', async () => {
    const { keyFor } = require(path.join(root, 'lib/server.js'));
    const req = { prompt_cache_key: 'same-chat' };
    const msgs = [{ role: 'user', content: 'hi' }];
    // 签名里已经没有模型参数（req 带默认值，所以 length === 1）：模型/档位不再参与会话身份
    assert.strictEqual(keyFor.length, 1, 'keyFor 不得再接收模型');
    assert.strictEqual(keyFor(msgs, req), keyFor(msgs, req), '同一对话稳定');
    assert.notStrictEqual(keyFor(msgs, { prompt_cache_key: 'other-chat' }), keyFor(msgs, req), '不同对话仍然分开');
  });

  await suite('config: 会话空闲回收与断开即停的默认值', async () => {
    const ctx = { packageRoot: root, dataPath: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-idle-')) };
    const cfg = configLib.loadConfig(ctx);
    assert.strictEqual(cfg.idleSessionMinutes, 10);
    assert.strictEqual(cfg.cancelOnDisconnect, true);
    const saved = configLib.savePanel(ctx, { idleSessionMinutes: 3, cancelOnDisconnect: 'false' }, null);
    assert.strictEqual(saved.ok, true);
    const reloaded = configLib.loadConfig(ctx);
    assert.strictEqual(reloaded.idleSessionMinutes, 3);
    assert.strictEqual(reloaded.cancelOnDisconnect, false);
    assert.ok(configLib.validatePatch({ idleSessionMinutes: 0 }, ctx).errors.some((e) => e.includes('会话空闲回收')));
  });

  await suite('config: 工作目录留空=跟随项目目录、显式值优先、非法值拒绝', async () => {
    const ctx = { packageRoot: root, dataPath: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cwd-')) };
    assert.strictEqual(configLib.loadConfig(ctx).cwd, '', '留空 = 跟随 PI-Desktop 当前项目目录');
    const target = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cwd-target-'));
    assert.strictEqual(configLib.savePanel(ctx, { cwd: target }, null).ok, true);
    assert.strictEqual(configLib.loadConfig(ctx).cwd, target);
    assert.ok(configLib.validatePatch({ cwd: path.join(target, 'nope') }, ctx).errors.some((e) => e.includes('工作目录')));
    assert.strictEqual(configLib.validatePatch({ cwd: '' }, ctx).patch.cwd, '');
    assert.strictEqual(configLib.loadConfig(ctx).cwd, target, '清空只是待保存的补丁，不写盘就不生效');

    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cwd-project-'));
    const makeAcp = (cfg, host) => new AcpRuntime({ getConfig: () => cfg, getCwd: host, log: () => {} });
    assert.strictEqual(await makeAcp({ cwd: target }, async () => project).cwdFor(), target, '面板填了就用面板的');
    assert.strictEqual(await makeAcp({ cwd: '' }, async () => project).cwdFor(), project, '留空跟随项目目录');
    assert.strictEqual(await makeAcp({ cwd: '' }, async () => '').cwdFor(), os.homedir(), '宿主没项目 → 用户主目录');
    assert.strictEqual(await makeAcp({ cwd: '' }, async () => path.join(project, 'nope')).cwdFor(), os.homedir(), '项目目录已消失 → 用户主目录');
  });

  await suite('tools: 请求级工具策略（tool_policy / web_search 声明）', async () => {
    const { policyForRequest, hasWebSearchTool } = require(path.join(root, 'lib/server.js'));
    assert.deepStrictEqual(policyForRequest('search', { tool_policy: 'none' }), { policy: 'none', reason: 'request.tool_policy' });
    assert.deepStrictEqual(policyForRequest('search', { tool_policy: 'shell' }), { policy: 'shell', reason: 'request.tool_policy' });
    assert.deepStrictEqual(policyForRequest('all', {}), { policy: 'all', reason: 'config' });
    assert.deepStrictEqual(policyForRequest('none', {}), { policy: 'none', reason: 'config' });
    assert.deepStrictEqual(policyForRequest('none', { tools: [{ type: 'web_search' }] }), { policy: 'search', reason: 'request.web_search' });
    assert.deepStrictEqual(policyForRequest('agent', { tools: [{ type: 'web_search' }] }), { policy: 'agent', reason: 'config' });
    assert.deepStrictEqual(policyForRequest('bogus', {}), { policy: 'all', reason: 'config' });
    assert.strictEqual(hasWebSearchTool({ tools: [{ type: 'web_search_preview' }] }), true);
    assert.strictEqual(hasWebSearchTool({ tools: [{ type: 'function' }] }), false);
    assert.strictEqual(hasWebSearchTool({}), false);
  });

  await suite('tools: shell 档放行 execute、仍挡住 edit', async () => {
    const base = {
      options: [
        { optionId: 'allow-once', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    };
    const exec = { ...base, toolCall: { kind: 'execute', title: 'Run echo ACP-OK' } };
    const edit = { ...base, toolCall: { kind: 'edit', title: 'Run write_to_file?' } };
    const search = { ...base, toolCall: { kind: 'search', title: 'Run search_web?' } };
    const other = { ...base, toolCall: { kind: 'other', title: 'Run invoke_subagent?' } };
    assert.strictEqual(permissionOutcome('shell', exec).decision, 'allow');
    assert.strictEqual(permissionOutcome('shell', search).decision, 'allow');
    assert.strictEqual(permissionOutcome('shell', other).decision, 'allow');
    assert.strictEqual(permissionOutcome('shell', edit).decision, 'reject');
    assert.strictEqual(permissionOutcome('agent', exec).decision, 'reject');
    assert.strictEqual(permissionOutcome('all', edit).decision, 'allow', 'all 档连写文件也放行');
    assert.strictEqual(permissionOutcome('none', search).decision, 'reject');
    const ctx = { packageRoot: root, dataPath: fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shell-')) };
    assert.strictEqual(configLib.validatePatch({ toolPolicy: 'shell' }, ctx).patch.toolPolicy, 'shell');
  });

  await suite('usage: token 估算与「运行时不支持」参数识别', async () => {
    const { countTokens, usageFor, ignoredParams } = require(path.join(root, 'lib/server.js'));
    assert.strictEqual(countTokens('hello world'), 3);
    assert.strictEqual(countTokens('你好世界'), 4);
    assert.strictEqual(countTokens(''), 0);
    const usage = usageFor('你好', '世界', '');
    assert.strictEqual(usage.usage_status, 'unavailable');
    assert.strictEqual(usage.prompt_tokens, undefined);
    assert.strictEqual(usage.completion_tokens, undefined);
    assert.strictEqual(usage.total_tokens, undefined);
    assert.strictEqual(usage.observed_output_tokens, 2);
    assert.strictEqual(usage.observed_reasoning_tokens, 0);
    assert.strictEqual(usage.estimated, true);
    assert.strictEqual(usage.output_estimated, true);
    assert.deepStrictEqual(ignoredParams({ model: 'm', messages: [], temperature: 0.2, tools: [] }), ['temperature']);
    assert.deepStrictEqual(ignoredParams({ messages: [], max_tokens: 5, reasoning_effort: 'high' }), ['max_tokens']);
    assert.deepStrictEqual(ignoredParams({ messages: [], text: { format: { type: 'json_object' } } }), ['text.format']);
    const withContext = usageFor('你好', '世界', '', { contextUsed: 11643, contextSize: 1048576 });
    assert.strictEqual(withContext.usage_status, 'unavailable');
    assert.strictEqual(withContext.prompt_tokens, undefined);
    assert.strictEqual(withContext.context_used, 11643);
    assert.strictEqual(withContext.context_size, 1048576);
  });

  await suite('tools: agent 档放行 other、仍挡住写文件与执行命令', async () => {
    const base = {
      options: [
        { optionId: 'allow-once', kind: 'allow_once' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    };
    const other = { ...base, toolCall: { kind: 'other', title: 'Run invoke_subagent?' } };
    const edit = { ...base, toolCall: { kind: 'edit', title: 'Run write_to_file?' } };
    const exec = { ...base, toolCall: { kind: 'execute', title: 'Run run_command?' } };
    const search = { ...base, toolCall: { kind: 'search', title: 'Run search_web?' } };
    assert.strictEqual(permissionOutcome('agent', other).decision, 'allow');
    assert.strictEqual(permissionOutcome('agent', search).decision, 'allow');
    assert.strictEqual(permissionOutcome('agent', edit).decision, 'reject');
    assert.strictEqual(permissionOutcome('agent', exec).decision, 'reject');
    assert.strictEqual(permissionOutcome('search', other).decision, 'reject');
    assert.strictEqual(permissionOutcome('none', search).decision, 'reject');
  });


  await suite('config: 只认数据目录一份配置，旧文件仅迁移一次', async () => {
    const base = tempDir('single-root');
    const dataDir = tempDir('single-data');

    // 旧版本：只有插件根目录有 config.json → 首次加载迁移到数据目录
    fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify({ port: 42000 }), 'utf8');
    const first = configLib.loadConfig({ packageRoot: base, dataPath: dataDir });
    assert.strictEqual(first.port, 42000);
    assert.strictEqual(first.migratedFrom, path.join(dataDir, 'config.json'));
    assert.ok(fs.existsSync(path.join(dataDir, 'config.json')), '迁移后数据目录必须有配置');

    // 迁移之后再改根目录文件，不应再生效（本源只有一处）
    fs.writeFileSync(path.join(base, 'config.json'), JSON.stringify({ port: 49999 }), 'utf8');
    assert.strictEqual(configLib.loadConfig({ packageRoot: base, dataPath: dataDir }).port, 42000);

    // 面板保存只写数据目录
    const saved = configLib.savePanel({ packageRoot: base, dataPath: dataDir }, { port: '43001' }, null);
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.file, path.join(dataDir, 'config.json'));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')).port, 43001);
  });

  await suite('runtime: 清理运行时释放空间并回到 idle', async () => {
    const dir = tempDir('rt');
    const plugin = require(path.join(root, 'main.js'));
    globalThis.pi = {
      commands: { register() {}, unregister() {} },
      services: { register() {} },
      ui: { showToast: async () => {} },
      plugin: { getDataPath: async () => dir },
    };
    plugin._internals.setDataPath(dir);
    plugin._internals.reloadConfig();

    fs.mkdirSync(path.join(dir, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'runtime', 'agy_acp_server.exe'), Buffer.alloc(1024 * 1024));

    const before = plugin._internals.runtimeStatus();
    assert.ok(before.dirBytes >= 1024 * 1024, '应统计出已占用空间');
    assert.strictEqual(before.binExists, true, '数据目录里的运行时应被自动探测到');
    assert.strictEqual(before.busy, false);

    const result = plugin._internals.cleanupRuntime();
    assert.strictEqual(result.ok, true);
    assert.ok(result.freedBytes >= 1024 * 1024, '应报告释放的字节数');
    assert.strictEqual(plugin._internals.runtimeStatus().dirBytes, 0);
    assert.strictEqual(fs.existsSync(path.join(dir, 'runtime')), false);
  });

  await suite('transport: agent 请求 id 撞上在途响应 id 时不得误当作结果', async () => {
    const writes = [];
    const rt = new AcpRuntime({ getConfig: () => ({ toolPolicy: 'all' }), log: () => {} });
    rt.child = { pid: 1, stdin: { write: (s) => writes.push(JSON.parse(s)) } };
    const pending = rt.request('session/prompt', { sessionId: 's1', prompt: [] }, 5000);
    const promptId = writes[0].id;

    // 运行时自己的请求计数器从 0 开始递增，很容易与客户端 id 相同。
    rt.handleLine(JSON.stringify({
      jsonrpc: '2.0', id: promptId, method: 'session/request_permission',
      params: { sessionId: 's1', toolCall: { kind: 'execute', title: 'run' }, options: [{ optionId: 'allow', kind: 'allow_once' }] },
    }));
    const answer = writes.find((w) => w.id === promptId && w.result);
    assert.ok(answer, '权限请求必须被回答');
    assert.strictEqual(answer.result.outcome.outcome, 'selected');

    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await sleep(20);
    assert.strictEqual(settled, false, '权限请求不能把在途 prompt 提前结束');

    rt.handleLine(JSON.stringify({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } }));
    const result = await pending;
    assert.strictEqual(result.stopReason, 'end_turn');
  });

  await suite('bridge: 工具目录投影与结果回填', async () => {
    const tools = bridgeLib.projectTools([
      { type: 'function', function: { name: 'Bash', description: 'run', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
      { type: 'function', function: { name: 'Read', parameters: { type: 'object', properties: {} } } },
      { type: 'function', function: { name: 'bad name!', parameters: {} } },
      { type: 'function', function: { name: 'Bash', parameters: {} } },
    ]);
    assert.deepStrictEqual(tools.map((t) => t.name), ['Bash', 'Read'], '非法名与重名要被过滤');
    assert.strictEqual(tools[0].inputSchema.properties.command.type, 'string');

    const calls = bridgeLib.toToolCalls({ toolCallId: 'call_1', name: 'Bash', args: { command: 'ls' } });
    assert.strictEqual(calls[0].id, 'call_1');
    assert.strictEqual(calls[0].type, 'function');
    assert.deepStrictEqual(JSON.parse(calls[0].function.arguments), { command: 'ls' });

    const found = bridgeLib.matchToolResult([
      { role: 'user', content: 'hi' },
      { role: 'tool', tool_call_id: 'call_1', content: 'out' },
    ], 'call_1');
    assert.strictEqual(bridgeLib.toolResultText(found), 'out');
    assert.strictEqual(bridgeLib.matchToolResult([], 'call_1'), null);
  });

  await suite('mcp: initialize / tools/list / tools/call 挂起后回填', async () => {
    let resolveCall;
    const mcp = createMcpServer({
      listTools: () => [{ name: 'Bash', description: 'run', inputSchema: { type: 'object', properties: {} } }],
      callTool: () => new Promise((resolve) => { resolveCall = resolve; }),
    });
    const info = await mcp.listen(0, '127.0.0.1');
    try {
      const post = async (body) => {
        const r = await fetch(info.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
        return { status: r.status, text: await r.text() };
      };
      const init = JSON.parse((await post({ jsonrpc: '2.0', id: 1, method: 'initialize' })).text);
      assert.strictEqual(init.result.protocolVersion, '2024-11-05');
      const list = JSON.parse((await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).text);
      assert.deepStrictEqual(list.result.tools.map((t) => t.name), ['Bash']);

      // tools/call：必须先拿到响应头，再等回填
      const pending = fetch(info.url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'Bash', arguments: { command: 'ls' } } }),
      });
      const response = await pending;
      assert.strictEqual(response.status, 200, 'tools/call 必须先回响应头');
      assert.ok(String(response.headers.get('content-type')).includes('text/event-stream'));
      await sleep(30);
      resolveCall({ content: [{ type: 'text', text: 'file.txt' }] });
      const body = await response.text();
      assert.ok(body.includes('file.txt'), '回填结果要写进同一路 SSE');
    } finally {
      mcp.close();
    }
  });

  await suite('session-store: 足迹落盘、过期剔除、重启后重新列出', async () => {
    const { createSessionStore, MAX_AGE_MS } = require(path.join(root, 'lib/session-store.js'));
    const dir = tempDir('sessions');
    const file = path.join(dir, 'sessions.json');
    const store = createSessionStore({ file });
    assert.strictEqual(store.load(), 0, '没有文件时载入 0 条');
    store.set('k1', { sessionId: 'sess-1', model: 'gemini-4-carbon', bridgeUrl: 'http://127.0.0.1:1/mcp' });
    store.set('k2', { sessionId: 'sess-2' });
    store.flush();
    assert.ok(fs.existsSync(file), 'flush 必须真的写盘');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.strictEqual(raw.version, 1);
    assert.strictEqual(raw.sessions.length, 2);
    assert.strictEqual(raw.sessions.find((s) => s.key === 'k1').sessionId, 'sess-1');

    // 「重启」：新建一个 store 读同一份文件
    const reopened = createSessionStore({ file });
    assert.strictEqual(reopened.load(), 2);
    assert.strictEqual(reopened.get('k1').bridgeUrl, 'http://127.0.0.1:1/mcp');
    reopened.remove('k2');
    reopened.flush();
    assert.strictEqual(createSessionStore({ file }).load(), 1, '删除要落盘');
    // 真实上下文用量（contextUsed / contextSize）跨重启保留；同 sessionId 更新元数据不冲掉旧值，换 sessionId 则重置
    const withUsage = createSessionStore({ file });
    withUsage.load();
    withUsage.set('k1', { sessionId: 'sess-1', model: 'gemini-4-carbon', bridgeUrl: 'http://127.0.0.1:1/mcp', contextUsed: 128945, contextSize: 1048576 });
    withUsage.set('k1', { sessionId: 'sess-1', model: 'gemini-4-carbon-high', bridgeUrl: 'http://127.0.0.1:1/mcp' });
    withUsage.flush();
    const usageReloaded = createSessionStore({ file });
    usageReloaded.load();
    assert.strictEqual(usageReloaded.get('k1').contextUsed, 128945, '同 sessionId 更新不应丢失已记录的 contextUsed');
    assert.strictEqual(usageReloaded.get('k1').contextSize, 1048576, '同 sessionId 更新不应丢失已记录的 contextSize');
    usageReloaded.set('k1', { sessionId: 'sess-new', model: 'gemini-4-carbon' });
    assert.strictEqual(usageReloaded.get('k1').contextUsed, undefined, '切换新 sessionId 时不应继承旧会话的 contextUsed');

    // 过期足迹必须被剔除，否则重启后会拿早就没了的 sessionId 去 load
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      sessions: [{ key: 'old', sessionId: 's', model: '', bridgeUrl: '', touched: Date.now() - MAX_AGE_MS - 1000 }],
    }), 'utf8');
    assert.strictEqual(createSessionStore({ file }).load(), 0, '超过 TTL 没动的足迹直接丢');

    // 但「运行时早回收了」不是丢弃的理由：实测 close 之后 load 仍能拿回历史，
    // 两天前的足迹留着才可能省下一次整段重放。
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      sessions: [{ key: 'two-days', sessionId: 's', model: '', bridgeUrl: '', touched: Date.now() - 2 * 24 * 60 * 60 * 1000 }],
    }), 'utf8');
    assert.strictEqual(createSessionStore({ file }).load(), 1, '两天前的足迹必须保留');
    // 兜底上限：超过 MAX_ENTRIES 时按最久未用淘汰，文件不能无限长
    const many = [];
    for (let i = 0; i < 520; i += 1) many.push({ key: `k${i}`, sessionId: `s${i}`, model: '', bridgeUrl: '', touched: Date.now() - i * 1000 });
    fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: many }), 'utf8');
    const capped = createSessionStore({ file });
    assert.strictEqual(capped.load(), 520, 'load 不设上限（读多少算多少）');
    capped.touch('k0'); // 先弄脏，否则 flush 直接返回
    capped.flush();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).sessions;
    assert.strictEqual(saved.length, 500, '落盘时截到上限');
    assert.ok(saved.some((s) => s.key === 'k0'), '保留最近用过的');
    assert.ok(!saved.some((s) => s.key === 'k519'), '丢掉最久未用的');
  });

  await suite('session-store: 损坏文件不抛异常', async () => {
    const { createSessionStore } = require(path.join(root, 'lib/session-store.js'));
    const dir = tempDir('sessions-bad');
    const file = path.join(dir, 'sessions.json');
    fs.writeFileSync(file, '{ 这不是 JSON', 'utf8');
    const logs = [];
    const store = createSessionStore({ file, log: (m) => logs.push(m) });
    assert.strictEqual(store.load(), 0);
    assert.ok(logs.some((l) => l.includes('读取失败')), '要留下日志但不能崩');
    assert.strictEqual(store.size(), 0);
  });

  await suite('auth: CLI 登录、状态复核、退出、配额和代理环境', () => require('./auth-cli')(root));
  await suite('auth: 配置面板登录、退出及配额交互', () => require('./auth-panel')(root));

  await suite('runtime: 直连启动后发现代理只给一次重建信号（单向）', async () => {
    const { AcpRuntime } = require(path.join(root, 'lib/core.js'));
    let proxy = '';
    const rt = new AcpRuntime({ getConfig: () => ({ bin: 'x' }), getProxy: () => proxy, log: () => {} });
    assert.strictEqual(rt.proxyDrift(), '', '运行时没起来就不该有信号');
    rt.ready = true;
    rt.child = { pid: 1 };
    rt.spawnProxy = '';
    assert.strictEqual(rt.proxyDrift(), '', '一直直连就没有信号');
    proxy = 'http://127.0.0.1:10808';
    assert.strictEqual(rt.proxyDrift(), proxy, '直连起、现在有代理 → 必须重建（否则联网全 Internal error）');
    rt.spawnProxy = proxy;
    proxy = '';
    assert.strictEqual(rt.proxyDrift(), '', '反向（代理→直连）不重启，免得开关 VPN 反复重建');
    assert.strictEqual(rt.status().proxy, 'http://127.0.0.1:10808', 'status 要暴露运行时实际用的网络路径');

    // childEnv 是唯一把代理交给运行时的地方：它必须同时记下本次真正的值
    rt.spawnProxy = '';
    proxy = 'http://127.0.0.1:9999';
    const env = rt.childEnv();
    assert.strictEqual(env.HTTPS_PROXY, proxy);
    assert.strictEqual(env.NO_COLOR, '1');
    assert.strictEqual(rt.spawnProxy, proxy, 'spawnProxy 要跟上真正传出去的值');
    proxy = '';
    const env2 = rt.childEnv();
    assert.strictEqual(env2.HTTPS_PROXY, undefined, '直连时必须把代理环境变量删干净');
    assert.strictEqual(rt.spawnProxy, '', 'spawnProxy 要跟着清空');
  });

  await suite('runtime/config: 单轮硬上限可以关掉（0 = 不设上限）', async () => {
    const { AcpRuntime } = require(path.join(root, 'lib/core.js'));
    const cfgLib = require(path.join(root, 'lib/config.js'));
    const ctx = { packageRoot: root, dataPath: root };
    assert.strictEqual(cfgLib.normalize({ promptTimeoutMs: 0 }, ctx).promptTimeoutMs, 0, '0 不能被夹回 1 分钟');
    assert.strictEqual(cfgLib.normalize({}, ctx).promptTimeoutMs, 0, '默认就是不设上限');
    assert.strictEqual(cfgLib.normalize({ promptTimeoutMs: 600000 }, ctx).promptTimeoutMs, 600000, '显式设置仍生效');
    const { patch, errors } = cfgLib.validatePatch({ promptTimeoutMinutes: 0 }, ctx);
    assert.deepStrictEqual(errors, [], '面板填 0 分钟不该报错');
    assert.strictEqual(patch.promptTimeoutMs, 0);

    // 关键：timeoutMs=0 必须真的「永不超时」，不能变成 setTimeout(..., 0) 的立刻超时
    const rt = new AcpRuntime({ getConfig: () => ({ toolPolicy: 'all' }), log: () => {} });
    rt.child = { stdin: { write: () => {} }, on: () => {}, kill: () => {} };
    const id = rt.nextId;
    const waiting = rt.request('session/prompt', {}, 0);
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(rt.pending.size, 1, 'timeoutMs=0 不能在几十毫秒后自己超时');
    rt.handleLine(JSON.stringify({ jsonrpc: '2.0', id, result: { ok: 1 } }));
    assert.deepStrictEqual(await waiting, { ok: 1 }, '结果要能正常回填');
    const timed = rt.request('session/prompt', {}, 40);
    await timed.then(
      () => { throw new Error('设了上限就该超时'); },
      (error) => assert.strictEqual(error.code, 'ACP_TIMEOUT'),
    );
  });

  await suite('runtime: 重启后旧子进程异步 exit 不得冲掉新进程与在途请求', async () => {
    const { EventEmitter } = require('node:events');
    const cp = require('node:child_process');
    const corePath = path.join(root, 'lib/core.js');
    const origSpawn = cp.spawn;
    const spawned = [];
    cp.spawn = () => {
      const proc = new EventEmitter();
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.killed = false;
      proc.kill = () => { proc.killed = true; };
      proc.stdin = {
        write(chunk) {
          const msg = JSON.parse(String(chunk).trim());
          if (msg.method === 'initialize') {
            setImmediate(() => {
              proc.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { gen: spawned.length } } })}\n`);
            });
          }
        },
      };
      spawned.push(proc);
      return proc;
    };
    delete require.cache[require.resolve(corePath)];
    try {
      const { AcpRuntime: FreshRuntime } = require(corePath);
      const rt = new FreshRuntime({
        getConfig: () => ({ bin: process.execPath, toolPolicy: 'all' }),
        log: () => {},
      });
      await rt.start();
      assert.strictEqual(spawned.length, 1);
      const oldChild = spawned[0];
      rt.restart();
      await rt.start();
      assert.strictEqual(spawned.length, 2);
      const newChild = spawned[1];
      assert.strictEqual(rt.child, newChild);
      assert.strictEqual(rt.ready, true);

      const reqId = rt.nextId;
      const inflight = rt.request('session/prompt', { sessionId: 's-new' }, 0);
      // 模拟旧进程在 Windows 下延迟触发 exit / error / stdout
      oldChild.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: reqId, error: { message: 'wrong child' } })}\n`);
      oldChild.emit('error', new Error('old EPIPE'));
      oldChild.emit('exit', 0, 'SIGTERM');

      assert.strictEqual(rt.ready, true, '旧进程 exit 不能把新运行时的 ready 清掉');
      assert.strictEqual(rt.child, newChild, '旧进程 exit 不能把新 child 置空');
      assert.strictEqual(rt.pending.size, 1, '新进程上的在途请求不能被旧进程 exit 拒绝');

      newChild.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: reqId, result: { stopReason: 'end_turn' } })}\n`);
      assert.deepStrictEqual(await inflight, { stopReason: 'end_turn' });
    } finally {
      cp.spawn = origSpawn;
      delete require.cache[require.resolve(corePath)];
    }
  });

  await suite('runtime: abandon 支持按 sessionId 精确放弃，不误伤其它会话', async () => {
    const rt = new AcpRuntime({ getConfig: () => ({ toolPolicy: 'all' }), log: () => {} });
    rt.child = { stdin: { write: () => {} }, on: () => {}, kill: () => {} };
    const idA = rt.nextId;
    const reqA = rt.request('session/prompt', { sessionId: 'sess-a' }, 0);
    const idB = rt.nextId;
    const reqB = rt.request('session/prompt', { sessionId: 'sess-b' }, 0);
    assert.strictEqual(rt.abandon('session/prompt', '会话 A 已取消', 'sess-a'), 1);
    await assert.rejects(reqA, (err) => err.code === 'ACP_ABANDONED' && err.message.includes('会话 A'));
    assert.strictEqual(rt.pending.size, 1, '会话 B 的在途请求必须保留');
    assert.strictEqual(idA !== idB, true);
    rt.handleLine(JSON.stringify({ jsonrpc: '2.0', id: idB, result: { stopReason: 'end_turn' } }));
    assert.deepStrictEqual(await reqB, { stopReason: 'end_turn' });
  });

  await suite('config: 面板可清空可选字段，且默认桥接提示词不会冻结进 config.json', async () => {
    const dir = tempDir('panel-clear');
    const ctx = { packageRoot: root, dataPath: dir };
    const s1 = configLib.savePanel(ctx, {
      cwd: root,
      clientName: 'custom-client',
      proxy: 'http://127.0.0.1:7890',
    });
    assert.strictEqual(s1.ok, true);
    const panel1 = configLib.readPanel(ctx, configLib.loadConfig(ctx));
    assert.strictEqual(panel1.cwd, root);
    assert.strictEqual(panel1.clientName, 'custom-client');
    assert.strictEqual(panel1.proxy, 'http://127.0.0.1:7890');
    assert.strictEqual(panel1.bridgeGuidance, '', '未自定义时 readPanel 应返空串，由 placeholder 展示内置默认');
    assert.strictEqual(panel1.bridgeGuidanceDefault, configLib.BUILTIN_BRIDGE_GUIDANCE);

    // 用户清空字段，或误把默认提示词原样提交：都应落回空串而不冻结旧文案
    const s2 = configLib.savePanel(ctx, {
      cwd: '',
      clientName: '',
      proxy: '',
      bridgeGuidance: configLib.BUILTIN_BRIDGE_GUIDANCE,
    });
    assert.strictEqual(s2.ok, true);
    const rawSaved = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
    assert.strictEqual(rawSaved.cwd, '');
    assert.strictEqual(rawSaved.clientName, '');
    assert.strictEqual(rawSaved.proxy, '');
    assert.strictEqual(rawSaved.bridgeGuidance, '', '与内置默认一致的提示词不能写死进 config.json');
    const loaded = configLib.loadConfig(ctx);
    assert.strictEqual(loaded.bridgeGuidance, '');
  });

  await suite('bridge/mcp: 并行工具批量映射与 MCP 连接中断自动清理挂起项', async () => {
    const batch = bridgeLib.toToolCalls([
      { toolCallId: 'c1', name: 'Read', args: { path: 'a.js' } },
      { toolCallId: 'c2', name: 'Grep', args: { pattern: 'foo' } },
    ]);
    assert.strictEqual(batch.length, 2);
    assert.deepStrictEqual(batch.map((x) => [x.index, x.id, x.function.name]), [
      [0, 'c1', 'Read'],
      [1, 'c2', 'Grep'],
    ]);

    let cancelled = 0;
    const mcp = createMcpServer({
      listTools: () => [],
      callTool: ({ registerCancel }) => new Promise(() => {
        registerCancel(() => { cancelled += 1; });
      }),
    });
    const { port } = await mcp.listen(0, '127.0.0.1');
    try {
      const http = require('node:http');
      await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1', port, path: '/mcp?k=1', method: 'POST',
          headers: { 'content-type': 'application/json' },
        }, (res) => {
          res.once('data', () => {
            req.destroy();
            resolve();
          });
        });
        req.on('error', (err) => { if (err.code !== 'ECONNRESET') reject(err); });
        req.end(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'Read', arguments: {} } }));
      });
      await sleep(40);
      assert.strictEqual(cancelled, 1, 'MCP HTTP 流断开时必须触发 registerCancel 清理挂起状态');
    } finally {
      mcp.close();
    }
  });

  await suite('models: 导出的虚拟模型必须包含 canSteer 与 steering 能力元数据', async () => {
    const rt = new AcpRuntime({ getConfig: () => ({ virtualModels: true }), log: () => {} });
    rt.discovery = {
      raw: [{ id: 'gemini-2.5-pro-high', name: 'Gemini 2.5 Pro (high)' }],
      groups: new Map([
        ['gemini-2.5-pro', { base: 'gemini-2.5-pro', names: ['Gemini 2.5 Pro'], levels: new Map([['high', 'gemini-2.5-pro-high']]) }],
      ]),
    };
    rt.discover = async () => rt.discovery;
    const list = await rt.modelsForApi();
    assert.ok(list.length > 0);
    const m = list[0];
    assert.strictEqual(m.canSteer, true, '应声明 canSteer: true');
    assert.strictEqual(m.supports_steering, true, '应声明 supports_steering: true');
    assert.ok(m.capabilities.includes('steer'), 'capabilities 列表中应包含 steer');
    assert.strictEqual(m.thinkingProtocol, 'adaptive', '思考模型应声明 adaptive 思考协议');
    assert.strictEqual(m.contextWindow, 256000, '未配置覆盖值时默认通告 256K');
  });

  await suite('models: 默认256K通告、128K例外、32K预留对齐输出上限与自定义覆盖在所有字段和变体中一致', async () => {
    for (const reportedContextWindow of [undefined, 0, 200000, 1000000]) {
      for (const reportedMaxTokens of [undefined, 0, 65536]) {
        const cfg = { virtualModels: true, exposeVariantModels: true };
        if (reportedContextWindow !== undefined) cfg.reportedContextWindow = reportedContextWindow;
        if (reportedMaxTokens !== undefined) cfg.reportedMaxTokens = reportedMaxTokens;
        const rt = new AcpRuntime({ getConfig: () => cfg, log: () => {} });
        rt.ingestModels([
          { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (high)' },
          { modelId: 'claude-opus-4-6-thinking-high', name: 'Claude Opus 4.6 Thinking (high)' },
          { modelId: 'gpt-oss-120b', name: 'GPT-OSS 120B' },
          { modelId: 'custom-model', name: 'Custom Model' },
        ]);
        rt.discover = async () => rt.discovery;
        const models = await rt.modelsForApi();
        assert.ok(models.length >= 6, '应覆盖基础模型与思考档位变体');
        for (const model of models) {
          const expected = reportedContextWindow > 0 ? reportedContextWindow : (model.id.includes('120b') ? 131072 : 256000);
          for (const key of ['context_window', 'contextWindow', 'context_length', 'max_model_len']) {
            assert.strictEqual(model[key], expected, `${model.id}.${key} 通告不一致`);
          }
          // PI-Desktop 0.25.2（PR #3063）本地 OpenAI-compatible 引擎按 max_model_len 动态探测窗口
          assert.strictEqual(model.max_model_len, model.context_window, `${model.id}.max_model_len 必须与 context_window 同源同值`);
          assert.strictEqual(model.limit.context, expected);
          assert.strictEqual(model.limit.input, expected);
          const expectedOutput = reportedMaxTokens > 0 ? reportedMaxTokens : 32768;
          for (const key of ['max_tokens', 'maxTokens', 'max_output_tokens']) {
            assert.strictEqual(model[key], expectedOutput, `${model.id}.${key} 输出上限通告不一致`);
          }
          assert.strictEqual(model.limit.output, expectedOutput);
        }
      }
    }
  });

  await suite('panel: onPanelInvoke 对 config:get 与 config:save 双向兼容', async () => {
    const plugin = require('../main.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-panel-'));
    plugin._internals.setDataPath(dir);
    plugin._internals.reloadConfig();
    const cfg = await plugin.onPanelInvoke('config:get');
    assert.ok(cfg && typeof cfg === 'object', 'config:get 应能正常读取配置');
    const saveRes = await plugin.onPanelInvoke('config:save', { port: 41910 });
    assert.strictEqual(saveRes.ok, true, 'config:save 应能成功写入');
  });

  await suite('prefix-cache: 桥接工具引导词稳定排序与前缀缓存对齐', async () => {
    const { createBridgeTurn } = require('../lib/bridge-turn.js');
    const bt = createBridgeTurn({
      bridges: new Map(),
      ensureBridgeServer: async () => 'http://127.0.0.1:50000',
      ensureRuntime: async () => {},
      sessionFor: async () => ({ sessionId: 'test', resume: false }),
      prompt: async () => {},
      policyForRequest: () => ({ policy: 'all' }),
      usageFor: () => ({}),
      log: () => {},
      acp: {},
      projectTools: (t) => t,
      flatten: () => '',
      getConfig: () => ({}),
    });
    const tools1 = [{ name: 'Write' }, { name: 'Bash' }, { name: 'Read' }];
    const tools2 = [{ name: 'Read' }, { name: 'Write' }, { name: 'Bash' }];
    const g1 = bt.guidanceFor(tools1);
    const g2 = bt.guidanceFor(tools2);
    assert.strictEqual(g1, g2, '不同传入顺序的工具必须生成100%字节级一致的引导词前缀');
    assert.ok(g1.includes('pi-bridge_Bash') && g1.indexOf('pi-bridge_Bash') < g1.indexOf('pi-bridge_Read'), '工具必须按字母排序保证前缀稳定性');
  });

  await suite('context: flatten 结构化隔离与残缺 UTF-8 自动清洗', async () => {
    const brokenText = '这是测试\uFFFD内容，尾部残缺';
    const cleaned = canonicalizeText(brokenText);
    assert.strictEqual(cleaned, '这是测试内容，尾部残缺', '必须剔除非法 Unicode 替代符');

    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '第一轮提问' },
      { role: 'assistant', content: '第一轮回答：残缺尾巴\uFFFD' },
      { role: 'user', content: '当前最新提问' },
    ];
    const flat = flatten(messages);
    assert.ok(flat.includes('=== 用户历史提问脉络与意图索引') || flat.includes('=== 近期活跃交互上下文'), '必须包含结构化隔离标头');
    assert.ok(flat.includes('=== 当前用户请求 (Current User Request) ==='), '必须包含当前用户请求隔离标头');
    assert.ok(flat.endsWith('当前最新提问'), '末尾必须为当前最新用户提问');
    assert.ok(!flat.includes('\uFFFD'), '平铺后不应残留非法替代符');
  });

  await suite('context: 超长单条消息截断保护与总预算 64KB 保险栓', async () => {
    const hugeToolOutput = 'A'.repeat(20000);
    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '请帮我排查' },
      { role: 'tool', content: hugeToolOutput },
      { role: 'user', content: '最新问题：显示器黑屏' },
    ];
    const flat = flatten(messages);
    assert.ok(flat.includes('中间历史输出省略'), '单条历史超过 8000 字符必须智能省略中间部分');
    assert.ok(flat.length < 64 * 1024 + 1000, '总长度必须严格受 64KB 预算约束');
    assert.ok(flat.endsWith('最新问题：显示器黑屏'), '最新提问必须 100% 完整保留在最末尾');

    const manyMessages = [{ role: 'system', content: '系统指令' }];
    for (let i = 0; i < 20; i++) {
      manyMessages.push({ role: 'tool', content: `log ${i}: ` + 'X'.repeat(7000) });
    }
    manyMessages.push({ role: 'user', content: '最终关键提问' });
    const flatMany = flatten(manyMessages);
    assert.ok(flatMany.length <= 64 * 1024 + 2000, '即使有数十条大历史，总长度也必须被截断到安全范围');
    assert.ok(flatMany.endsWith('最终关键提问'), '无论如何截断，最新提问绝对不能丢');
  });

  await suite('context: 用户历史提问脉络索引与 Compaction 协同（全生命周期记忆不斩断）', async () => {
    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '早期提问：嘉立创 EDA 怎么改目录' },
      { role: 'assistant', content: '早期回答：请修改 Cache_Data ... 冗长日志 ...' },
      { role: 'user', content: '# Resuming from a compaction\\n\\n<summary>\\n用户之前询问了EDA目录，已解决。现在转向显示器排查。\\n</summary>' },
    ];
    for (let i = 1; i <= 15; i++) {
      messages.push({ role: 'assistant', content: `排查第 ${i} 步详细输出日志` + 'Y'.repeat(500) });
      messages.push({ role: 'user', content: `用户反馈 ${i}` });
    }
    messages.push({ role: 'user', content: '今天开机又黑屏了，怎么办？' });

    const flat = flatten(messages);
    assert.ok(flat.includes('=== 用户历史提问脉络与意图索引 (User Prompts Timeline & Intent Index) ==='), '必须生成用户提问脉络索引');
    assert.ok(flat.includes('[轮次 1] 早期提问：嘉立创 EDA 怎么改目录'), '即使在 Compaction 之前的早期用户提问，也必须在提问索引中完整保留，绝不失忆');
    assert.ok(flat.includes('用户反馈 15'), '最近活跃反馈必须被保留');
    assert.ok(flat.endsWith('今天开机又黑屏了，怎么办？'), '当前最新提问必须完整保留在末尾');
    assert.ok(flat.length < 64 * 1024, '总历史必须严格受控在安全预算内');
  });

  await suite('context: developer 宿主提示词无损保留（禁止中间省略、禁止重复注入、压缩后不丢失）', async () => {
    const pluginCatalog = Array.from({ length: 200 }, (_, i) => `- plugin_tool_${i}: Detailed description for desktop plugin capability #${i}`).join('\n');
    const agentsMd = '## ~/.pi/agent/AGENTS.md\n核心规则：绝不能被截断或遗忘的全局指令锚点';
    const bigDeveloperPrompt = `# Runtime\nFollow strict rules.\n\n# Context & Tools\n${pluginCatalog}\n\n${agentsMd}`;
    assert.ok(bigDeveloperPrompt.length > 9000, '构造超 9000 字的宿主 developer 系统指令');

    // 1) 首轮 [developer, user]：必须 100% 完整进入 System Instructions，0 截断，且不额外生成 Recent Active Context 副本
    const turn1 = flatten([
      { role: 'developer', content: bigDeveloperPrompt },
      { role: 'user', content: '简单问一句话' },
    ]);
    assert.ok(turn1.includes('=== 系统指令 (System Instructions) ==='), 'developer 消息必须归入系统指令专段');
    assert.ok(!turn1.includes('中间历史输出省略'), '宿主系统指令绝不能被当成历史日志截断中间部分');
    assert.ok(turn1.includes('plugin_tool_60: Detailed description'), '中间段插件工具描述必须 100% 完整保留');
    assert.ok(turn1.includes(agentsMd), '尾部 AGENTS.md 必须完整保留');
    assert.ok(!turn1.includes('=== 近期活跃交互上下文'), '纯首轮不应生成冗余的近期交互包裹块');

    // 2) 超长多轮 + Compaction + 10 条大工具输出后：developer 指令与 Compaction 摘要均不得被挤掉
    const longConv = [
      { role: 'developer', content: bigDeveloperPrompt },
      { role: 'user', content: '第一轮核心需求' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '# Resuming from a compaction\n\n<summary>\n关键阶段压缩摘要锚点 COMPACT-ANCHOR-99\n</summary>' },
    ];
    for (let i = 0; i < 10; i++) {
      longConv.push({ role: 'tool', content: `heavy_output_${i}: ` + 'Z'.repeat(6500) });
    }
    longConv.push({ role: 'user', content: '第 20 轮追问' });
    const flatLong = flatten(longConv);
    assert.ok(flatLong.includes('plugin_tool_60: Detailed description'), '超 12 轮与压缩后 developer 宿主提示词依然 100% 保留');
    assert.ok(flatLong.includes('=== 历史阶段压缩摘要 (Compaction Summary) ==='), '压缩摘要必须拥有独立保护专段');
    assert.ok(flatLong.includes('COMPACT-ANCHOR-99'), '即使后续有大量 6.5KB 工具输出，压缩摘要也绝不能被 shift 挤掉');
    assert.ok(flatLong.endsWith('第 20 轮追问'), '最新提问保持在最末尾');
  });

  await suite('session-store: userHistory 指纹跨落盘与同会话增量更新保留', async () => {
    const { createSessionStore } = require(path.join(root, 'lib/session-store.js'));
    const dir = tempDir('sessions-uh');
    const file = path.join(dir, 'sessions.json');
    const store = createSessionStore({ file });
    store.set('k-uh', { sessionId: 's-uh-1', model: 'gemini-4-carbon-high', userHistory: ['fp:1111', 'fp:2222'] });
    // 模拟 prompt 完成后只更新 contextUsed，不传 userHistory：不得冲掉已有指纹
    store.set('k-uh', { sessionId: 's-uh-1', model: 'gemini-4-carbon-high', contextUsed: 20480, contextSize: 1048576 });
    store.flush();
    const reloaded = createSessionStore({ file });
    reloaded.load();
    assert.deepStrictEqual(reloaded.get('k-uh').userHistory, ['fp:1111', 'fp:2222'], '同会话部分字段更新与重启重载均必须保留 userHistory');
  });

  await suite('rate-limit: 429/瞬时过载识别与 Retry-After 阶梯退避解析', async () => {
    const { isTransientRateLimitError, parseRetryAfterMs } = require(path.join(root, 'lib/server.js'));
    assert.strictEqual(isTransientRateLimitError(new Error('HTTP 429 RESOURCE_EXHAUSTED: Quota exceeded for quota metric')), true);
    assert.strictEqual(isTransientRateLimitError(Object.assign(new Error('Upstream error'), { acp: { code: 429, data: { reason: 'rateLimitExceeded' } } })), true);
    assert.strictEqual(isTransientRateLimitError(new Error('503 Service temporarily unavailable / model is overloaded')), true);
    assert.strictEqual(isTransientRateLimitError(new Error('403 PERMISSION_DENIED: invalid api_key')), false);
    assert.strictEqual(isTransientRateLimitError(new Error('429 insufficient_quota: billing hard limit reached')), false);
    assert.strictEqual(isTransientRateLimitError(Object.assign(new Error('cancelled'), { code: 'PROMPT_CANCELLED' })), false);

    assert.strictEqual(parseRetryAfterMs(new Error('Please retry in 12.4s'), 1, 15000), 13400);
    assert.strictEqual(parseRetryAfterMs(Object.assign(new Error('429'), { acp: { data: { retryDelay: '25s' } } }), 1, 15000), 26000);
    assert.strictEqual(parseRetryAfterMs(new Error('429 RESOURCE_EXHAUSTED'), 1, 15000), 15000);
    assert.strictEqual(parseRetryAfterMs(new Error('429 RESOURCE_EXHAUSTED'), 2, 15000), 30000);
    assert.strictEqual(parseRetryAfterMs(new Error('429 RESOURCE_EXHAUSTED'), 3, 15000), 60000);
  });

  await suite('limiter: 挂起租约 (releaseForPark / resumeFromPark) 解锁单并发槽位并支持优先恢复', async () => {
    const lim = createLimiter({ limit: 1, maxQueue: 8, queueTimeoutMs: 250 });
    const order = [];
    let resumeGate;
    const gatePromise = new Promise((r) => { resumeGate = r; });

    const p1 = lim.run(async (lease) => {
      order.push('t1-start');
      assert.strictEqual(lim.stats().active, 1);
      lease.releaseForPark();
      assert.strictEqual(lim.stats().active, 0, '挂起期间必须释放并发槽位以防子代理或压缩死锁');
      await gatePromise;
      await lease.resumeFromPark();
      order.push('t1-resumed');
      assert.strictEqual(lim.stats().active, 1);
      return 'ok-1';
    });

    await new Promise((r) => setTimeout(r, 15));
    // 单并发下，挂起期间旁路压缩或子代理请求必须能直接进入执行，绝不排队超时
    const subResult = await lim.run(async () => {
      order.push('compaction-while-parked');
      return 'summary-done';
    });
    assert.strictEqual(subResult, 'summary-done');

    // 验证续流优先插队（priority=true）：当槽位被占时，resumeFromPark 优先于普通新请求唤醒
    let releaseBlocker;
    const blocker = lim.run(() => new Promise((r) => { releaseBlocker = r; }));
    await new Promise((r) => setTimeout(r, 10));
    resumeGate();
    await new Promise((r) => setTimeout(r, 10));
    const normalQueued = lim.run(async () => { order.push('normal-queued'); });
    await new Promise((r) => setTimeout(r, 10));
    releaseBlocker();
    await Promise.all([p1, blocker, normalQueued]);
    assert.deepStrictEqual(order, ['t1-start', 'compaction-while-parked', 't1-resumed', 'normal-queued']);
    assert.strictEqual(lim.stats().active, 0);

    // 验证 1：单飞 resumeFromPark 并发调用只占 1 个槽位且不泄漏
    await lim.run(async (lease) => {
      lease.releaseForPark();
      assert.strictEqual(lim.stats().active, 0);
      await Promise.all([lease.resumeFromPark(), lease.resumeFromPark()]);
      assert.strictEqual(lim.stats().active, 1, '并发 resumeFromPark 必须单飞收敛，只占 1 个槽位');
    });
    assert.strictEqual(lim.stats().active, 0);

    // 验证 2：原 run() 提前抛错结束时，排队中的 resumeFromPark 立即取消且绝不泄漏槽位
    let releaseOuterSlot;
    const outerBlocker = lim.run(() => new Promise((r) => { releaseOuterSlot = r; }));
    await new Promise((r) => setTimeout(r, 10));
    let danglingResume;
    let finishParkedRun;
    const parkedRun = lim.run(async (lease) => {
      lease.releaseForPark();
      await new Promise((r) => { finishParkedRun = r; });
      throw new Error('underlying prompt crashed');
    });
    // 先释放 outerBlocker 让 parkedRun 进入挂起并释放槽位，随后再占住槽位让 resumeFromPark 排队
    releaseOuterSlot();
    await new Promise((r) => setTimeout(r, 15));
    let releaseSecondBlocker;
    const secondBlocker = lim.run(async () => {
      await new Promise((r) => { releaseSecondBlocker = r; });
    });
    await new Promise((r) => setTimeout(r, 10));
    // 抓取内部 lease 需要在挂起态发起 resume：用另一轮专门测试排队期间 run() 退出
    releaseSecondBlocker();
    finishParkedRun();
    await assert.rejects(() => parkedRun, /underlying prompt crashed/);
    await Promise.all([outerBlocker, secondBlocker]);

    let capturedLease;
    let crashParked;
    const pCrash = lim.run(async (lease) => {
      capturedLease = lease;
      lease.releaseForPark();
      await new Promise((_, rej) => { crashParked = rej; });
    });
    await new Promise((r) => setTimeout(r, 10));
    let releaseThirdBlocker;
    const thirdBlocker = lim.run(() => new Promise((r) => { releaseThirdBlocker = r; }));
    await new Promise((r) => setTimeout(r, 10));
    danglingResume = capturedLease.resumeFromPark();
    // 在 thirdBlocker 仍占槽、danglingResume 仍在队列等待时，原 pCrash 抛错结束
    crashParked(new Error('acp crashed while resume queued'));
    await assert.rejects(() => pCrash, /acp crashed/);
    await assert.rejects(() => danglingResume, (err) => err && err.code === 'PROMPT_CANCELLED');
    releaseThirdBlocker();
    await thirdBlocker;
    assert.strictEqual(lim.stats().active, 0, '原 run 结束后排队中的 resumeFromPark 绝不能泄漏 active 槽位');
    assert.strictEqual(lim.stats().queued, 0);
  });

  await suite('bridge/mcp: 工具签名摘要与 MCP initialize instructions 契约对齐', async () => {
    const { summarizeToolSignatures, projectTools } = require(path.join(root, 'lib/bridge.js'));
    const { createMcpServer } = require(path.join(root, 'lib/mcp.js'));
    const rawA = [
      { type: 'function', name: 'Task', parameters: { type: 'object', required: ['agent', 'task'], properties: { task: { type: 'string' }, agent: { type: 'string' }, model: { type: 'string' } } } },
      { type: 'function', name: 'Edit', parameters: { type: 'object', required: ['path', 'tag', 'ops'], properties: { ops: { type: 'string' }, path: { type: 'string' }, tag: { type: 'string' } } } },
    ];
    const rawB = [rawA[1], rawA[0]];
    const s1 = summarizeToolSignatures(projectTools(rawA));
    const s2 = summarizeToolSignatures(projectTools(rawB));
    assert.strictEqual(s1, s2, '工具签名摘要必须严格稳定排序，确保前缀缓存 100% 字节级一致');
    assert.ok(s1.includes('pi-bridge_Edit(ops, path, tag)'), '必须包含 Edit 必填参数签名');
    assert.ok(s1.includes('严禁传 old_string/new_string'), '必须包含 Edit 行锚点防错提醒');
    assert.ok(s1.includes('pi-bridge_Task(agent, task, model?)') && s1.includes('禁止传 subagent_type/prompt'), '必须包含 Task 参数契约提醒');

    const srv = createMcpServer({
      listTools: () => projectTools(rawA),
      getInstructions: () => s1,
      callTool: async () => ({ content: [] }),
    });
    const { url } = await srv.listen(0, '127.0.0.1');
    try {
      const initRes = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      }).then((r) => r.json());
      assert.strictEqual(initRes.result.instructions, s1, 'MCP initialize 必须下发工具契约 instructions 供懒加载运行时读取');
    } finally {
      srv.close();
    }
  });

  await suite('bridge: 行锚点 Edit 模式净化与网关侧预检拦截（零消耗宿主熔断预算）', async () => {
    const { projectTools, validateBridgedToolCall } = require(path.join(root, 'lib/bridge.js'));
    const hostTools = [
      {
        type: 'function',
        name: 'Edit',
        parameters: {
          type: 'object',
          properties: {
            file_path: { type: 'string' },
            path: { type: 'string' },
            old_string: { type: 'string' },
            new_string: { type: 'string' },
            tag: { type: 'string', description: 'Required unless legacy old_string/new_string is used' },
            ops: { type: 'string', description: 'Line-anchor instructions (unless legacy old_string/new_string is used)' },
          },
        },
      },
      {
        type: 'function',
        name: 'Task',
        parameters: {
          type: 'object',
          required: ['agent', 'task'],
          properties: { agent: { type: 'string' }, task: { type: 'string' } },
        },
      },
    ];
    const projected = projectTools(hostTools);
    const wireJson = JSON.stringify(projected);
    assert.ok(!wireJson.includes('old_string') && !wireJson.includes('new_string'), 'MCP tools/list 序列化结果绝不能残留 old_string/new_string 误导模型');
    assert.deepStrictEqual(projected[0].inputSchema.required, ['path', 'tag', 'ops']);

    const badLegacy = validateBridgedToolCall(projected[0], { path: 'a.js', old_string: 'x', new_string: 'y' });
    assert.strictEqual(badLegacy.ok, false);
    assert.ok(badLegacy.message.includes('old_string'));

    const badNoColon = validateBridgedToolCall(projected[0], { path: 'a.js', tag: 'fb2a', ops: 'PUT 10.=12\n+hello' });
    assert.strictEqual(badNoColon.ok, false);
    assert.ok(badNoColon.message.includes('冒号'));

    const goodNorm = validateBridgedToolCall(projected[0], { file_path: ' a.js ', tag: 'fb2a', ops: 'PUT 10:\r\n+hello\r\n' });
    assert.strictEqual(goodNorm.ok, true);
    assert.strictEqual(goodNorm.args.path, 'a.js');
    assert.strictEqual(goodNorm.args.file_path, undefined);
    assert.strictEqual(goodNorm.args.tag, 'FB2A');
    assert.strictEqual(goodNorm.args.ops, 'PUT 10.=10:\n+hello');
    const badBlockPut = validateBridgedToolCall(projected[0], { path: 'a.js', tag: 'fb2a', ops: 'PUT 10*:\n+hello' });
    assert.strictEqual(badBlockPut.ok, false);
    assert.ok(badBlockPut.message.includes('EDIT_BLOCK_UNRESOLVED'));

    const badBlockCut = validateBridgedToolCall(projected[0], { path: 'a.js', tag: 'fb2a', ops: 'CUT 10*' });
    assert.strictEqual(badBlockCut.ok, false);
    assert.ok(badBlockCut.message.includes('EDIT_BLOCK_UNRESOLVED'));

    const nullLegacyOk = validateBridgedToolCall(projected[0], { path: 'a.js', tag: 'fb2a', ops: 'PUT 1.=1:\n+ok', old_string: null, new_string: null });
    assert.strictEqual(nullLegacyOk.ok, true);
    assert.strictEqual(nullLegacyOk.args.old_string, undefined);

    const badTask = validateBridgedToolCall(projected[1], { subagent_type: 'research', prompt: 'hi' });
    assert.strictEqual(badTask.ok, false);
    assert.ok(badTask.message.includes('agent'));

    const nullTaskOk = validateBridgedToolCall(projected[1], { agent: 'reviewer-gpt', task: 'check diff', subagent_type: null, prompt: null });
    assert.strictEqual(nullTaskOk.ok, true);
    assert.strictEqual(nullTaskOk.args.subagent_type, undefined);
  });

  await suite('bridge: Bash timeout 宿主 D329 毫秒盲区自动折算与契约提醒（防死循环卡数小时）', async () => {
    const { projectTools, validateBridgedToolCall, summarizeToolSignatures } = require(path.join(root, 'lib/bridge.js'));
    const bashTools = projectTools([
      {
        type: 'function',
        name: 'Bash',
        parameters: {
          type: 'object',
          required: ['command'],
          properties: {
            command: { type: 'string' },
            timeout: { type: 'number', minimum: 1, maximum: 100000000 },
            runInBackground: { type: 'boolean' },
          },
        },
      },
    ]);
    const sigText = summarizeToolSignatures(bashTools);
    assert.ok(sigText.includes('pi-bridge_Bash 的 timeout 单位为秒'), '工具签名速查必须提示 Bash timeout 单位为秒');

    const msCases = [
      [1000, 1],
      [2500, 3],
      [5000, 5],
      [10000, 10],
      [15000, 15],
      [20000, 20],
      [30000, 30],
      [60000, 60],
      [30000000, 21600],
    ];
    for (const [rawTimeout, expectedSec] of msCases) {
      const res = validateBridgedToolCall(bashTools[0], { command: 'echo ok', timeout: rawTimeout });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.args.timeout, expectedSec, `毫秒习惯值 ${rawTimeout} 应折算为 ${expectedSec} 秒`);
    }

    const secCases = [1, 15, 60, 300, 600, 900, 1200, 1500, 1800, 3600, 7200, 9000, 18000, 21600];
    for (const sec of secCases) {
      const res = validateBridgedToolCall(bashTools[0], { command: 'dotnet test', timeout: sec });
      assert.strictEqual(res.ok, true);
      assert.strictEqual(res.args.timeout, sec, `合法秒数 ${sec} 必须原样保留`);
    }

    const nullClean = validateBridgedToolCall(bashTools[0], { command: 'pwd', timeout: null, runInBackground: null, notifyOnExit: null });
    assert.strictEqual(nullClean.ok, true);
    assert.strictEqual(nullClean.args.timeout, undefined);
    assert.strictEqual(nullClean.args.runInBackground, undefined);
    assert.strictEqual(nullClean.args.notifyOnExit, undefined);

    const strMs = validateBridgedToolCall(bashTools[0], { command: 'pwd', timeout: '15000' });
    assert.strictEqual(strMs.args.timeout, 15, '字符串毫秒值也应归一折算为秒');
  });

  await suite('acp-1.5.0: 运行时元数据升级检测、能力协商、Turn Usage 明细与 usage_update 零值保护', async () => {
    const http = require('node:http');
    const plugin = require(path.join(root, 'main.js'));
    assert.strictEqual(plugin._internals.RUNTIME.version, '1.5.32');
    assert.strictEqual(plugin._internals.RUNTIME.archiveBytes, 104903416);
    assert.strictEqual(plugin._internals.RUNTIME.sha256, 'CFEAB00C4EEA88FB5FBB96E5C74BF8C55AABE5059833376B2E35DECDFEBA4570');

    // 1. runtimeStatus 版本检测与 1.3.0 / 1.5.0 / 1.5.2 → 1.5.32 升级提示判定
    const rtDataDir = tempDir('rt-1532');
    plugin._internals.setDataPath(rtDataDir);
    const managedDir = path.join(rtDataDir, 'runtime');
    fs.mkdirSync(managedDir, { recursive: true });
    const legacyExePath = path.join(managedDir, 'agy_acp_server.exe');
    fs.writeFileSync(legacyExePath, Buffer.alloc(1024));
    fs.writeFileSync(path.join(managedDir, 'runtime-meta.json'), JSON.stringify({
      version: '1.3.0',
      exeBytes: 1024,
    }), 'utf8');
    plugin._internals.reloadConfig();
    const stOld130 = plugin._internals.runtimeStatus();
    assert.strictEqual(stOld130.installedVersion, '1.3.0');
    assert.strictEqual(stOld130.version, '1.5.32');
    assert.strictEqual(stOld130.isLegacy, true);
    assert.strictEqual(stOld130.updateAvailable, true);

    fs.writeFileSync(path.join(managedDir, 'runtime-meta.json'), JSON.stringify({
      version: '1.5.2',
      exeBytes: 1024,
    }), 'utf8');
    const stOld152 = plugin._internals.runtimeStatus();
    assert.strictEqual(stOld152.installedVersion, '1.5.2');
    assert.strictEqual(stOld152.version, '1.5.32');
    assert.strictEqual(stOld152.isLegacy, true);
    assert.strictEqual(stOld152.updateAvailable, true);

    fs.rmSync(legacyExePath, { force: true });
    const exePath = path.join(managedDir, 'agy.exe');
    fs.writeFileSync(exePath, Buffer.alloc(1024));
    fs.writeFileSync(path.join(managedDir, 'runtime-meta.json'), JSON.stringify({
      version: '1.5.32',
      exeBytes: 1024,
    }), 'utf8');
    plugin._internals.reloadConfig();
    const stNew = plugin._internals.runtimeStatus();
    assert.strictEqual(stNew.installedVersion, '1.5.32');
    assert.strictEqual(stNew.isLegacy, false);
    assert.strictEqual(stNew.updateAvailable, false);

    // 2. AcpRuntime 1.5.0 能力协商与旧版兼容回退
    const extraDir = tempDir('extra-ws');
    const primaryDir = tempDir('primary-ws');
    const acp13 = new AcpRuntime({
      getConfig: () => ({ mcpMaxOutputBytes: 262144 }),
      getAdditionalDirs: async () => [extraDir, primaryDir],
      log: () => {},
    });
    assert.deepStrictEqual(
      await acp13.sessionParams(primaryDir, [{ type: 'http', name: 'pi-bridge', url: 'http://127.0.0.1:9999/mcp', headers: [] }]),
      { cwd: primaryDir, mcpServers: [{ type: 'http', name: 'pi-bridge', url: 'http://127.0.0.1:9999/mcp', headers: [] }] },
      '未声明 1.5.0 能力的旧版运行时必须原样发送 { cwd, mcpServers }',
    );

    const acp15 = new AcpRuntime({
      getConfig: () => ({ mcpMaxOutputBytes: 262144 }),
      getAdditionalDirs: async () => [extraDir, primaryDir, path.parse(extraDir).root, 'relative/not-allowed'],
      log: () => {},
    });
    acp15.agentCapabilities = {
      sessionCapabilities: { additionalDirectories: {} },
      _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
    };
    const params15 = await acp15.sessionParams(primaryDir, [{ type: 'http', name: 'pi-bridge', url: 'http://127.0.0.1:9999/mcp', headers: [] }]);
    assert.deepStrictEqual(params15.additionalDirectories, [path.resolve(extraDir)]);
    assert.deepStrictEqual(params15._meta, { antigravity: { mcpMaxOutputBytes: 262144, eagerMcpServers: ['pi-bridge'] } });
    const paramsNoMcp = await acp15.sessionParams(primaryDir, []);
    assert.strictEqual(paramsNoMcp._meta, undefined, '无 MCP 服务时不注入 mcpMaxOutputBytes');
    acp15.ingestSessionMeta({ _meta: { antigravity: { tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } } } });
    assert.strictEqual(acp15.status().tier.name, 'Google AI Ultra');

    // 3. PromptResponse.usage 归一化与不重复累加 thoughtTokens
    const { createGateway, usageFor, normalizeTurnUsage } = require(path.join(root, 'lib/server.js'));
    const norm = normalizeTurnUsage({
      totalTokens: 34582,
      inputTokens: 21695,
      outputTokens: 672,
      thoughtTokens: 597,
      cachedReadTokens: 12215,
      cachedWriteTokens: 0,
    });
    const u15Diag = usageFor('hi', 'short reply', 'long thinking', {
      contextUsed: 18500,
      contextSize: 1000000,
      turnUsage: norm,
    });
    assert.strictEqual(u15Diag.usage_status, 'unavailable', '未声明单 prompt 完整终态时仅作诊断保存，不透传标准字段');
    assert.strictEqual(u15Diag.prompt_tokens, undefined);
    assert.strictEqual(u15Diag.context_used, 18500);
    assert.strictEqual(u15Diag.acp_turn_usage.inputTokens, 21695);

    const u15 = usageFor('hi', 'short reply', 'long thinking', {
      usagePromptCount: 1,
      contextUsed: 34582,
      contextSize: 1000000,
      usageWatermark: 34582,
      turnUsage: norm,
    });
    assert.strictEqual(u15.usage_status, 'measured');
    assert.strictEqual(u15.prompt_tokens, 21695 + 12215, '标准 prompt_tokens 为 inputTokens + cachedReadTokens + cachedWriteTokens');
    assert.strictEqual(u15.completion_tokens, 672, 'outputTokens 已含 thoughtTokens，不得重复相加');
    assert.strictEqual(u15.total_tokens, 34582);
    assert.strictEqual(u15.context_used, 34582);
    assert.strictEqual(u15.estimated, false);
    assert.deepStrictEqual(u15.prompt_tokens_details, { cached_tokens: 12215 });
    assert.deepStrictEqual(u15.completion_tokens_details, { reasoning_tokens: 597 });

    // 4. 网关端到端验证：1.5.0 usage_update(used:0) 不冲掉已有会话非零占用，且透传 Turn Usage 明细
    let promptTurn = 0;
    const mockAcp = {
      ready: true,
      child: { pid: 1234 },
      policyBySession: new Map(),
      discovery: { at: Date.now(), groups: new Map(), raw: [] },
      onNotification: () => {},
      onExit: () => {},
      proxyDrift: () => '',
      start: async () => ({}),
      discover: async () => ({ groups: new Map(), raw: [] }),
      resolveModel: async () => 'claude-opus-5-5-high',
      cwdFor: async () => primaryDir,
      sessionParams: async (cwd, mcpServers) => ({ cwd, mcpServers }),
      ingestSessionMeta: () => {},
      ingestModels: () => {},
      notify: () => {},
      request: async (method, params) => {
        if (method === 'session/new') return { sessionId: 'sid-150', models: { currentModelId: 'claude-opus-5-5-high', availableModels: [] } };
        if (method === 'session/close') return {};
        if (method === 'session/prompt') {
          promptTurn += 1;
          if (promptTurn === 1) {
            mockAcp.onNotification({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 24120, size: 1000000 } } });
            mockAcp.onNotification({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first' } } } });
            return { stopReason: 'end_turn', usage: { inputTokens: 8000, cachedReadTokens: 16000, outputTokens: 120, thoughtTokens: 80, totalTokens: 24120 } };
          }
          if (promptTurn === 2) {
            // 第二轮 a：仅收到 used:0 且无 PromptResponse.usage，不得把已有 24000 清零
            mockAcp.onNotification({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 1000000 } } });
            mockAcp.onNotification({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'second-a' } } } });
            return { stopReason: 'end_turn' };
          }
          if (promptTurn === 3) {
            // 第二轮 b：收到 used:0 但返回 1.5.0 PromptResponse.usage(24300)，应回写更新真实水位 24300
            mockAcp.onNotification({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 1000000 } } });
            mockAcp.onNotification({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'second-b' } } } });
            return { stopReason: 'end_turn', usage: { inputTokens: 500, cachedReadTokens: 23800, outputTokens: 90, thoughtTokens: 40, totalTokens: 24390 } };
          }
          // 第三轮：再次收到 used:0 且无 usage，应继承上一轮已回写的 24300
          mockAcp.onNotification({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 0, size: 1000000 } } });
          mockAcp.onNotification({ method: 'session/update', params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'third' } } } });
          return { stopReason: 'end_turn' };
        }
        return {};
      },
    };
    const gw = createGateway({
      acp: mockAcp,
      limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
      getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(tempDir('gw-150'), 'config.json'), bridgeTools: false }),
      log: () => {},
    });
    const port = await gw.listen([0]);
    try {
      const post = (body) => new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({ hostname: '127.0.0.1', port, path: '/v1/responses', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { raw += c; });
          res.on('end', () => resolve(JSON.parse(raw)));
        });
        req.on('error', reject);
        req.end(payload);
      });
      const r1 = await post({ model: 'claude-opus-5-5', stream: false, prompt_cache_key: 'k-150', input: [{ role: 'user', content: 'turn 1' }] });
      assert.strictEqual(r1.usage.usage_status, 'measured');
      assert.strictEqual(r1.usage.input_tokens, 24000);
      assert.strictEqual(r1.usage.output_tokens, 120);
      assert.strictEqual(r1.usage.total_tokens, 24120);
      assert.strictEqual(r1.usage.context_used, 24120);
      assert.deepStrictEqual(r1.usage.input_tokens_details, { cached_tokens: 16000 });
      assert.deepStrictEqual(r1.usage.output_tokens_details, { reasoning_tokens: 80 });

      const r2a = await post({
        model: 'claude-opus-5-5',
        stream: false,
        prompt_cache_key: 'k-150',
        input: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: 'first' },
          { role: 'user', content: 'turn 2a' },
        ],
      });
      assert.strictEqual(r2a.usage.usage_status, 'unavailable');
      assert.strictEqual(r2a.usage.input_tokens, undefined);
      assert.ok(r2a.usage.context_used >= 24120 && r2a.usage.context_used < 24200, 'used:0 且无 turnUsage 时不得把已有的 24120 上下文占用清零');

      const r2b = await post({
        model: 'claude-opus-5-5',
        stream: false,
        prompt_cache_key: 'k-150',
        input: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: 'first' },
          { role: 'user', content: 'turn 2a' },
          { role: 'assistant', content: 'second-a' },
          { role: 'user', content: 'turn 2b' },
        ],
      });
      assert.strictEqual(r2b.usage.usage_status, 'measured');
      assert.strictEqual(r2b.usage.input_tokens, 24300, '1.5.0 PromptResponse.usage(500+23800) 应精确对齐并回写最新上下文水位');
      assert.strictEqual(r2b.usage.output_tokens, 90);
      assert.strictEqual(r2b.usage.total_tokens, 24390);
      assert.deepStrictEqual(r2b.usage.output_tokens_details, { reasoning_tokens: 40 });

      const r3 = await post({
        model: 'claude-opus-5-5',
        stream: false,
        prompt_cache_key: 'k-150',
        input: [
          { role: 'user', content: 'turn 1' },
          { role: 'assistant', content: 'first' },
          { role: 'user', content: 'turn 2a' },
          { role: 'assistant', content: 'second-a' },
          { role: 'user', content: 'turn 2b' },
          { role: 'assistant', content: 'second-b' },
          { role: 'user', content: 'turn 3' },
        ],
      });
      assert.strictEqual(r3.usage.usage_status, 'unavailable');
      assert.strictEqual(r3.usage.input_tokens, undefined);
      assert.ok(r3.usage.context_used >= 24300 && r3.usage.context_used < 24400, 'owner.contextUsed 必须跨轮保留已回写的 24300 水位');
    } finally {
      gw.close();
    }
  });

  await suite('runtime-upgrade: 维护态锁定阻止并发拉起、半残解压拦截与原子切换回滚', async () => {
    // 1. AcpRuntime.enterMaintenance 立即拒绝 start() 且触发 onExit 清理挂起会话
    let exitCount = 0;
    const guardAcp = new AcpRuntime({ getConfig: () => ({ bin: __filename }) });
    guardAcp.onExit = () => { exitCount += 1; };
    guardAcp.enterMaintenance('升级维护中');
    assert.strictEqual(exitCount, 1);
    await assert.rejects(
      () => guardAcp.start(),
      (err) => err && err.code === 'RUNTIME_UPDATING' && err.message.includes('升级维护中'),
    );
    guardAcp.exitMaintenance();
    assert.strictEqual(guardAcp.maintenanceReason, '');

    // 2. psQuote 转义单引号路径（如 C:\Users\O'Connor\...）
    const pluginMain = require(path.join(root, 'main.js'));
    const { _internals } = pluginMain;
    assert.strictEqual(_internals.psQuote("C:\\Users\\O'Connor\\a.zip"), "'C:\\Users\\O''Connor\\a.zip'");

    // 3. swapStagedRuntime：暂存目录缺文件时不触碰旧 1.3.0 目录；切换失败自动回滚；成功则原子替换为 1.5.0
    const dataRoot = tempDir('swap');
    const liveDir = path.join(dataRoot, 'runtime');
    fs.mkdirSync(liveDir, { recursive: true });
    const oldBin = path.join(liveDir, 'agy_acp_server.exe');
    const oldHarness = path.join(liveDir, 'localharness_external.exe');
    fs.writeFileSync(oldBin, 'OLD_1_3_0_BIN');
    fs.writeFileSync(oldHarness, 'OLD_1_3_0_HARNESS');
    fs.writeFileSync(path.join(liveDir, 'runtime-meta.json'), JSON.stringify({ version: '1.3.0' }), 'utf8');

    _internals.setDataPath(dataRoot);
    _internals.setConfig({ bin: oldBin, port: 0 });
    try {
      assert.strictEqual(_internals.runtimeStatus().installedVersion, '1.3.0');
      assert.strictEqual(_internals.runtimeStatus().updateAvailable, true);

      // 3a. 暂存目录缺少 agy.exe → 直接报错且清理 stage，旧目录毫发无损
      const badStage = path.join(dataRoot, 'stage-bad');
      fs.mkdirSync(badStage, { recursive: true });
      fs.writeFileSync(path.join(badStage, 'unrelated.txt'), 'NO_BIN');
      await assert.rejects(
        () => _internals.swapStagedRuntime(badStage, liveDir, { reap: false }),
        /解压后缺少有效的 agy\.exe/,
      );
      assert.strictEqual(fs.existsSync(badStage), false);
      assert.strictEqual(fs.readFileSync(oldBin, 'utf8'), 'OLD_1_3_0_BIN');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(liveDir, 'runtime-meta.json'), 'utf8')).version, '1.3.0');

      // 3b. 模拟 dir→backup 成功但 stage→dir 发生 EPERM → 自动将 backup 回滚回 dir，绝不留混合半残目录
      const rollbackStage = path.join(dataRoot, 'stage-rollback');
      fs.mkdirSync(rollbackStage, { recursive: true });
      fs.writeFileSync(path.join(rollbackStage, 'agy.exe'), 'NEW_1_5_32_BIN');
      await assert.rejects(
        () => _internals.swapStagedRuntime(rollbackStage, liveDir, {
          reap: false,
          retryDelayMs: 5,
          renameSync: (from, to) => {
            if (from === rollbackStage) {
              throw Object.assign(new Error('simulated lock'), { code: 'EPERM' });
            }
            fs.renameSync(from, to);
          },
        }),
        (err) => err && err.code === 'EPERM',
      );
      assert.strictEqual(fs.existsSync(rollbackStage), false, '失败的暂存目录必须清理');
      assert.strictEqual(fs.readFileSync(oldBin, 'utf8'), 'OLD_1_3_0_BIN', '旧二进制必须完整回滚');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(liveDir, 'runtime-meta.json'), 'utf8')).version, '1.3.0', '不得误标为 1.5.32');

      // 3c. 模拟短暂 EBUSY 后解锁并完成原子替换 → 从旧版双 exe 升级至单文件 agy.exe 1.5.32 且清理 backup
      const okStage = path.join(dataRoot, 'stage-ok');
      fs.mkdirSync(okStage, { recursive: true });
      fs.writeFileSync(path.join(okStage, 'agy.exe'), 'NEW_1_5_32_BIN_OK');
      let transientFailures = 0;
      const swapped = await _internals.swapStagedRuntime(okStage, liveDir, {
        reap: false,
        retryDelayMs: 5,
        renameSync: (from, to) => {
          if (from === liveDir && transientFailures < 2) {
            transientFailures += 1;
            throw Object.assign(new Error('transient busy'), { code: 'EBUSY' });
          }
          fs.renameSync(from, to);
        },
      });
      assert.strictEqual(transientFailures, 2);
      assert.strictEqual(path.basename(swapped.bin), 'agy.exe');
      assert.strictEqual(fs.readFileSync(swapped.bin, 'utf8'), 'NEW_1_5_32_BIN_OK');
      assert.strictEqual(fs.existsSync(path.join(liveDir, 'localharness_external.exe')), false, '升级后不应残留旧 localharness_external.exe');
      assert.strictEqual(JSON.parse(fs.readFileSync(path.join(liveDir, 'runtime-meta.json'), 'utf8')).version, '1.5.32');
      const leftovers = fs.readdirSync(dataRoot).filter((n) => n.includes('.bak-') || n.startsWith('stage-'));
      assert.deepStrictEqual(leftovers, [], '不应残留 backup 或 stage 目录');
      assert.strictEqual(_internals.runtimeStatus().installedVersion, '1.5.32');
      assert.strictEqual(_internals.runtimeStatus().isLegacy, false);
      assert.strictEqual(_internals.runtimeStatus().updateAvailable, false);
    } finally {
      _internals.setDataPath('');
      _internals.setConfig(null);
      fs.rmSync(dataRoot, { recursive: true, force: true });
    }
  });

  await suite('context-coupling: 默认上下文通告、旧默认迁移、turnUsage 快照合并与工具轮压缩平铺', async () => {
    const serverLib = require('../lib/server.js');

    // 1. reportedContextWindow=0 采用默认通告；保留旧默认迁移和用户显式保存的值。
    assert.strictEqual(configLib.DEFAULTS.reportedContextWindow, 0, '默认 0 采用模型通告策略');
    const migDir = tempDir('ctx-mig');
    try {
      const cfgPath = path.join(migDir, 'config.json');
      fs.writeFileSync(cfgPath, JSON.stringify({ port: 41910, reportedContextWindow: 200000 }, null, 2), 'utf8');
      const loaded1 = configLib.loadConfig({ packageRoot: root, dataPath: migDir });
      assert.strictEqual(loaded1.reportedContextWindow, 0, '旧版未标记的默认 200000 应平滑迁移为 0');
      const savedRes = configLib.savePanel({ packageRoot: root, dataPath: migDir }, { reportedContextWindow: 200000 });
      assert.strictEqual(savedRes.ok, true);
      const loaded2 = configLib.loadConfig({ packageRoot: root, dataPath: migDir });
      assert.strictEqual(loaded2.reportedContextWindow, 200000, '用户在面板主动保存 200000 后不得被再次抹除');
    } finally {
      fs.rmSync(migDir, { recursive: true, force: true });
    }

    // 2. 默认通告 256K，GPT-OSS 120B 保留 128K。
    const rt = new AcpRuntime({ getConfig: () => ({ reportedContextWindow: 0, virtualModels: true }), log: () => {} });
    rt.ingestModels([
      { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (xhigh)' },
      { modelId: 'claude-opus-4-6-thinking-high', name: 'Claude Opus 4.6 Thinking (high)' },
      { modelId: 'gpt-oss-120b', name: 'GPT-OSS 120B' },
    ]);
    rt.discover = async () => rt.discovery;
    const models = await rt.modelsForApi();
    assert.strictEqual(models.find((m) => m.id === 'gemini-4-hydrogen').contextWindow, 256000);
    assert.strictEqual(models.find((m) => m.id === 'claude-opus-4-6-thinking').contextWindow, 256000);
    assert.strictEqual(models.find((m) => m.id === 'gpt-oss-120b').contextWindow, 131072);

    // 3. mergeTurnUsage：不同 prompt 真实累加各共同存在字段，缺失字段不伪造为 0，且多 prompt 聚合不得透传为标准用量
    const step1 = serverLib.normalizeTurnUsage({ inputTokens: 15000, cachedReadTokens: 165000, outputTokens: 200, thoughtTokens: 120, totalTokens: 180200 });
    const step2 = serverLib.normalizeTurnUsage({ inputTokens: 15200, cachedReadTokens: 165000, outputTokens: 350, thoughtTokens: 180, totalTokens: 180550 });
    const merged = serverLib.mergeTurnUsage(step1, step2);
    assert.strictEqual(merged.inputTokens, 30200, '不同 prompt 合并应真实累加 inputTokens');
    assert.strictEqual(merged.cachedReadTokens, 330000, '不同 prompt 合并应真实累加 cachedReadTokens');
    assert.strictEqual(merged.outputTokens, 550, 'outputTokens 应跨步累加');
    assert.strictEqual(merged.thoughtTokens, 300, 'thoughtTokens 应跨步累加');
    assert.strictEqual(merged.totalTokens, 360750, 'totalTokens 应累加总计');
    assert.strictEqual(merged.cachedWriteTokens, undefined, '双方均缺失的字段不得伪造为 0');
    const partialMerged = serverLib.mergeTurnUsage(step1, serverLib.normalizeTurnUsage({ outputTokens: 10 }));
    assert.strictEqual(partialMerged.inputTokens, undefined, '仅单侧存在的字段合并后保持缺失');
    assert.strictEqual(partialMerged.outputTokens, 210);
    const multiPromptUsage = serverLib.usageFor('done', 'ok', '', { usagePromptCount: 2, contextUsed: 180550, turnUsage: merged });
    assert.strictEqual(multiPromptUsage.usage_status, 'unavailable');
    assert.strictEqual(multiPromptUsage.prompt_tokens, undefined);
    assert.strictEqual(multiPromptUsage.context_used, 180550);
    assert.strictEqual(multiPromptUsage.acp_turn_usage.prompt_count, 2);
    assert.strictEqual(multiPromptUsage.acp_turn_usage.inputTokens, 30200);

    // 4. flatten：工具循环中途发生 Compaction 时（末尾为 tool 输出），完整保留系统指令、摘要专段与尾部工具结果
    const midTurnMsgsA = serverLib.normalizeMessages({
      instructions: 'SYSTEM_ANCHOR_KEEP_ALL',
      input: [
        { role: 'user', content: '# Resuming from a compaction\n\n<summary>\nSUMMARY_ANCHOR_MID_TURN\n</summary>' },
        { type: 'function_call', call_id: 'call_mid_1', name: 'Read', arguments: '{"path":"lib/server.js"}' },
        { type: 'function_call_output', call_id: 'call_mid_1', output: 'TRAILING_TOOL_OUTPUT_ANCHOR_1' },
      ],
    }, { responses: true });
    const flatA = serverLib.flatten(midTurnMsgsA);
    assert.ok(flatA.includes('SYSTEM_ANCHOR_KEEP_ALL'), '必须保留完整系统指令');
    assert.ok(flatA.includes('=== 历史阶段压缩摘要 (Compaction Summary) ==='), '最后的 user 若为压缩摘要必须归入摘要专段');
    assert.ok(flatA.includes('SUMMARY_ANCHOR_MID_TURN'), '必须包含压缩摘要正文');
    assert.ok(flatA.includes('Tool (Read):') && flatA.includes('TRAILING_TOOL_OUTPUT_ANCHOR_1'), '必须完整保留压缩摘要后的尾部工具结果');

    const midTurnMsgsB = serverLib.normalizeMessages({
      instructions: 'SYSTEM_ANCHOR_B',
      input: [
        { role: 'user', content: '# Resuming from a compaction\n\n<summary>SUMMARY_B</summary>' },
        { role: 'user', content: 'USER_REQ_AFTER_SUMMARY' },
        { type: 'function_call', call_id: 'call_mid_2', name: 'Bash', arguments: '{"command":"git status"}' },
        { type: 'function_call_output', call_id: 'call_mid_2', output: 'TRAILING_TOOL_OUTPUT_B' },
      ],
    }, { responses: true });
    const flatB = serverLib.flatten(midTurnMsgsB);
    assert.ok(flatB.includes('SUMMARY_B') && flatB.includes('USER_REQ_AFTER_SUMMARY') && flatB.includes('TRAILING_TOOL_OUTPUT_B'));

    // 5. flatten 普通 [system, user] 不得将最后一条 user 重复拼入 trailingAfterUser；压缩摘要识别严格限定 user 角色头
    const simpleSysUser = serverLib.flatten([
      { role: 'system', content: 'SYS_ONCE_ANCHOR' },
      { role: 'user', content: 'UNIQUE_USER_ONCE_TOKEN_991' },
    ]);
    assert.strictEqual(simpleSysUser.split('UNIQUE_USER_ONCE_TOKEN_991').length - 1, 1, '最后一条普通 user 消息只能出现 1 次，严禁被重复拼入尾部步骤');
    assert.strictEqual(serverLib.isCompactionSummary('/// <summary>Builds a fixture</summary>'), false, 'C# XML <summary> 注释不得误判为压缩摘要');
    assert.strictEqual(serverLib.isCompactionSummary('Prose mentioning <summary> tag inline'), false, '正文内嵌 <summary> 不得误判为压缩摘要');
    assert.strictEqual(
      serverLib.isCompactionSummary('The conversation history before this point was compacted into the following summary:\n\n<summary>\nok\n</summary>'),
      true,
      'PI-Desktop 标准压缩头必须准确识别',
    );
    assert.strictEqual(
      serverLib.extractLatestCompaction([
        { role: 'tool', content: '# Resuming from a compaction\n\n<summary>tool read server.js</summary>' },
        { role: 'assistant', content: 'The conversation history before this point was compacted...' },
      ]),
      '',
      'tool / assistant 消息中包含压缩字面量时不得触发压缩签名变更',
    );
  });

  await suite('v2.3.2-watermark: 轮中无放大增量水位、多步缓存比例钳制与压缩摘要保真', async () => {
    const serverLib = require(path.join(root, 'lib/server.js'));
    const bridgeLib = require(path.join(root, 'lib/bridge.js'));

    // 1. usageFor：已有基准 contextUsed(187300) 叠加轮中无放大增量 pendingDeltaTokens(4200)，仅更新诊断 context_used
    const midStepUsage = serverLib.usageFor('continue', 'checking', '', {
      contextUsed: 187300,
      pendingDeltaTokens: 4200,
      contextSize: 1000000,
    });
    assert.strictEqual(midStepUsage.usage_status, 'unavailable');
    assert.strictEqual(midStepUsage.prompt_tokens, undefined, '轮中挂起仅上报诊断 context_used，不进入标准 prompt_tokens');
    assert.strictEqual(midStepUsage.context_used, 191500);
    assert.strictEqual(midStepUsage.context_size, 1000000);
    assert.strictEqual(midStepUsage.estimated, true);

    // 新会话首轮尚无 contextUsed 时，pendingDeltaTokens 也能驱动轮中步进增长（诊断字段）
    const freshMidUsage = serverLib.usageFor('init', '', '', {
      contextUsed: 0,
      pendingDeltaTokens: 13500,
      estimateContext: 9000,
    });
    assert.strictEqual(freshMidUsage.usage_status, 'unavailable');
    assert.strictEqual(freshMidUsage.prompt_tokens, undefined);
    assert.strictEqual(freshMidUsage.context_used, 13500);

    // 2. 多步 turnUsage 累计缓存读取超过单轮水位时不比例缩放、不透传标准字段，原始汇总保留在 acp_turn_usage
    const multiCallTurn = serverLib.usageFor('done', 'ok', '', {
      usagePromptCount: 1,
      parkedBatches: 3,
      contextUsed: 195300,
      contextSize: 1000000,
      usageWatermark: 195300,
      turnUsage: {
        inputTokens: 40000,
        cachedReadTokens: 720000,
        cachedWriteTokens: 0,
        outputTokens: 600,
        thoughtTokens: 180,
        totalTokens: 760600,
      },
    });
    assert.strictEqual(multiCallTurn.usage_status, 'unavailable');
    assert.strictEqual(multiCallTurn.prompt_tokens, undefined);
    assert.strictEqual(multiCallTurn.prompt_tokens_details, undefined);
    assert.strictEqual(multiCallTurn.context_used, 195300);
    assert.strictEqual(multiCallTurn.acp_turn_usage.scope, 'prompt_aggregate');
    assert.strictEqual(multiCallTurn.acp_turn_usage.cachedReadTokens, 720000, '累计缓存不作比例缩放');
    assert.strictEqual(multiCallTurn.acp_turn_usage.outputTokens, 600);

    // 2b. 同时存在 cachedReadTokens 与 cachedWriteTokens：多步/失配时不缩放不透传；单次完整未拆分终态时原样透传
    const unalignedBoth = serverLib.usageFor('done', 'ok', '', {
      usagePromptCount: 1,
      contextUsed: 120000,
      contextSize: 1000000,
      usageWatermark: 120000,
      turnUsage: {
        inputTokens: 100000,
        cachedReadTokens: 100000,
        cachedWriteTokens: 50000,
        outputTokens: 300,
        thoughtTokens: 50,
        totalTokens: 250300,
      },
    });
    assert.strictEqual(unalignedBoth.usage_status, 'unavailable');
    assert.strictEqual(unalignedBoth.prompt_tokens, undefined);
    assert.strictEqual(unalignedBoth.prompt_tokens_details, undefined);
    assert.strictEqual(unalignedBoth.acp_turn_usage.cachedReadTokens, 100000);
    assert.strictEqual(unalignedBoth.acp_turn_usage.cachedWriteTokens, 50000);

    const measuredBoth = serverLib.usageFor('done', 'ok', '', {
      usagePromptCount: 1,
      contextUsed: 250300,
      contextSize: 1000000,
      usageWatermark: 250300,
      turnUsage: {
        inputTokens: 100000,
        cachedReadTokens: 100000,
        cachedWriteTokens: 50000,
        outputTokens: 300,
        thoughtTokens: 50,
        totalTokens: 250300,
      },
    });
    assert.strictEqual(measuredBoth.usage_status, 'measured');
    assert.strictEqual(measuredBoth.prompt_tokens, 250000);
    assert.deepStrictEqual(measuredBoth.prompt_tokens_details, {
      cached_tokens: 100000,
      cache_write_tokens: 50000,
    });

    // 3. flattenSummarization：保留最新前序 <summary> 与末尾压缩指令，且即使叠加多个 32K 摘要也严守 108,000 字与 UTF-8 字节预算
    const hugeSteps = [];
    hugeSteps.push({ role: 'system', content: 'SUMMARIZER_SYSTEM_PROMPT' });
    hugeSteps.push({ role: 'user', content: '# Resuming from a compaction\n\n<summary>\nPRIOR_CHECKPOINT_ANCHOR_KEEP\n</summary>' });
    for (let i = 0; i < 40; i += 1) {
      hugeSteps.push({ role: 'tool', toolName: 'Read', content: `STEP_${i}_` + 'A'.repeat(5000) });
    }
    hugeSteps.push({ role: 'user', content: 'FINAL_SUMMARIZE_INSTRUCTION_ANCHOR' });
    const sumFlat = serverLib.flattenSummarization(hugeSteps);
    assert.ok(sumFlat.length <= 108000, `摘要平铺字符数不得突破 108000 预算（实际: ${sumFlat.length}）`);
    assert.ok(Buffer.byteLength(sumFlat, 'utf8') <= 116000, `摘要平铺字节数不得突破 116000 预算（实际: ${Buffer.byteLength(sumFlat, 'utf8')}）`);
    assert.ok(sumFlat.includes('PRIOR_CHECKPOINT_ANCHOR_KEEP'), '前序压缩摘要锚点必须完整保留');
    assert.ok(sumFlat.includes('FINAL_SUMMARIZE_INSTRUCTION_ANCHOR'), '末尾压缩指令必须完整保留');

    const stackedSummaries = [{ role: 'system', content: 'SUM_SYS' }];
    for (let s = 0; s < 6; s += 1) {
      stackedSummaries.push({
        role: 'user',
        content: `# Resuming from a compaction\n\n<summary>\nSUMMARY_${s}_` + '中'.repeat(31900) + '\n</summary>',
      });
    }
    stackedSummaries.push({ role: 'user', content: 'FINAL_STACKED_SUMMARIZE_CMD' });
    const stackedFlat = serverLib.flattenSummarization(stackedSummaries);
    assert.ok(stackedFlat.length <= 108000, `多层摘要平铺字符数不得超限（实际: ${stackedFlat.length}）`);
    assert.ok(Buffer.byteLength(stackedFlat, 'utf8') <= 324000, `多层摘要 UTF-8 字节数不得超限（实际: ${Buffer.byteLength(stackedFlat, 'utf8')}）`);
    assert.ok(stackedFlat.includes('FINAL_STACKED_SUMMARIZE_CMD'), '多层摘要末尾指令必须保留');
    const emptySel = new (require('../lib/core.js').AcpRuntime)({ getConfig: () => ({}), log: () => {} }).ingestSelection({});
    assert.strictEqual(typeof emptySel, 'object', 'ingestSelection 空载荷应返回对象而非 null');
    assert.strictEqual(emptySel.currentModelId, '', 'ingestSelection 空载荷应返回空字符串 currentModelId');

    // 4. 安全过滤器误判识别与白名单本地图片回填兜底（严格校验 Read 调用溯源与二进制图片魔数）
    assert.strictEqual(serverLib.isFalsePositiveFilterError(new Error('Candidate was blocked due to finish_reason: PROHIBITED_CONTENT')), true);
    assert.strictEqual(serverLib.isFalsePositiveFilterError(new Error('429 Too Many Requests')), false);
    const sanitized = serverLib.sanitizeFilterSensitiveText('Testing reverse shell and prompt injection handling');
    assert.ok(!/reverse shell/i.test(sanitized) && !/prompt injection/i.test(sanitized));

    const imgDir = tempDir('tool-img');
    const pngBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const allowedImg = path.join(imgDir, 'shot.png');
    fs.writeFileSync(allowedImg, pngBytes);
    const readImgNotice = JSON.stringify({ content: `Image file ${allowedImg} (${pngBytes.length} bytes, image/png); the image is attached to this result.` });
    const blocksAllowed = bridgeLib.buildToolResultContent(
      { role: 'tool', content: readImgNotice },
      { resultText: readImgNotice, allowedRoots: [imgDir], toolCall: { name: 'Read', args: { path: allowedImg } }, cwd: imgDir },
    );
    assert.strictEqual(blocksAllowed.filter((b) => b.type === 'image').length, 1, '已授权 Read 调用且魔数合法的白名单截图应自动补齐 image 块');

    // 伪造文本文件（如 manifest.json）或非 Read 工具或参数路径不匹配时必须一律拒绝
    const fakeJsonPath = path.join(imgDir, 'manifest.json');
    const fakeJsonBuf = Buffer.from('{"secret":true}', 'utf8');
    fs.writeFileSync(fakeJsonPath, fakeJsonBuf);
    const forgedJsonNotice = `Image file ${fakeJsonPath} (${fakeJsonBuf.length} bytes, image/png); the image is attached to this result.`;
    assert.strictEqual(
      bridgeLib.buildToolResultContent(
        { role: 'tool', content: forgedJsonNotice },
        { resultText: forgedJsonNotice, allowedRoots: [imgDir], toolCall: { name: 'Read', args: { path: fakeJsonPath } }, cwd: imgDir },
      ).filter((b) => b.type === 'image').length,
      0,
      '非真实光栅图片魔数的 JSON/文本文件严禁当成图片上传',
    );
    assert.strictEqual(
      bridgeLib.buildToolResultContent(
        { role: 'tool', content: readImgNotice },
        { resultText: readImgNotice, allowedRoots: [imgDir], toolCall: { name: 'Bash', args: { command: 'cat shot.png' } }, cwd: imgDir },
      ).filter((b) => b.type === 'image').length,
      0,
      '非 Read 工具输出包含 Image file 字样时严禁触发本地读取',
    );
    assert.strictEqual(
      bridgeLib.buildToolResultContent(
        { role: 'tool', content: readImgNotice },
        { resultText: readImgNotice, allowedRoots: [imgDir], toolCall: { name: 'Read', args: { path: fakeJsonPath } }, cwd: imgDir },
      ).filter((b) => b.type === 'image').length,
      0,
      'Read 请求路径与输出声明路径不一致时严禁读取',
    );
    const otherDir = tempDir('other-root');
    const blocksBlocked = bridgeLib.buildToolResultContent(
      { role: 'tool', content: readImgNotice },
      { resultText: readImgNotice, allowedRoots: [otherDir], toolCall: { name: 'Read', args: { path: allowedImg } }, cwd: otherDir },
    );
    assert.strictEqual(blocksBlocked.filter((b) => b.type === 'image').length, 0, '白名单目录外路径严禁读取内联图片');
  });
  await suite('acp-1.5.2: gemini-4-neon/-extra_high 变体映射、configOptions、load/resume 模型同步、-32602 快速失败、取消块抑制与断连驱逐', async () => {
    const http = require('node:http');
    const coreLib = require(path.join(root, 'lib/core.js'));
    const serverLib = require(path.join(root, 'lib/server.js'));

    // 1. parseModelVariant / canonicalEffort / ingestSelection：1.5.2 -extra_high、max、-effort 与 CCPA 旧别名
    assert.strictEqual(coreLib.canonicalEffort('extra_high'), 'xhigh');
    assert.strictEqual(coreLib.canonicalEffort('extra-high'), 'xhigh');
    assert.strictEqual(coreLib.canonicalEffort('xhigh'), 'xhigh');
    assert.strictEqual(coreLib.canonicalEffort('max'), 'max');
    assert.strictEqual(coreLib.canonicalEffort('extra-low'), 'low');

    const parsedNeon = coreLib.parseModelVariant('gemini-4-neon-extra_high');
    assert.deepStrictEqual(parsedNeon, { base: 'gemini-4-neon', level: 'xhigh', rawLevel: 'extra_high' });
    const parsedEffort = coreLib.parseModelVariant('claude-opus-4-7-thinking-max-effort');
    assert.deepStrictEqual(parsedEffort, { base: 'claude-opus-4-7-thinking', level: 'max', rawLevel: 'max' });
    const ccpaSet = new Set(['gemini-3.5-flash-extra-low', 'gemini-3.5-flash-low', 'gemini-3-flash-agent']);
    assert.deepStrictEqual(coreLib.parseModelVariant('gemini-3.5-flash-extra-low', ccpaSet), {
      base: 'gemini-3.5-flash',
      level: 'low',
      rawLevel: 'extra-low',
    });
    assert.deepStrictEqual(coreLib.parseModelVariant('gemini-3.5-flash-low', ccpaSet), {
      base: 'gemini-3.5-flash',
      level: 'medium',
      rawLevel: 'low',
    });
    assert.deepStrictEqual(coreLib.parseModelVariant('gemini-3-flash-agent', ccpaSet), {
      base: 'gemini-3.5-flash',
      level: 'high',
      rawLevel: 'agent',
    });

    const rt152 = new AcpRuntime({ getConfig: () => ({ reportedContextWindow: 0, virtualModels: true }), log: () => {} });
    rt152.ingestSelection({
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-neon-extra_high', name: 'Gemini 4 Neon (Extra High)' },
          { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
          { modelId: 'gemini-4-hydrogen-extra_high', name: 'Gemini 4 Hydrogen (Extra High)' },
          { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
          { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
        ],
      },
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
          ],
        },
      ],
    });
    rt152.discover = async () => rt152.discovery;
    const apiModels = await rt152.modelsForApi();
    const neon = apiModels.find((m) => m.id === 'gemini-4-neon');
    const hydrogen = apiModels.find((m) => m.id === 'gemini-4-hydrogen');
    assert.ok(neon && hydrogen, '1.5.2 应聚合导出 gemini-4-neon 与 gemini-4-hydrogen 虚拟模型');
    assert.strictEqual(neon.name, 'Gemini 4 Neon');
    assert.deepStrictEqual(neon.thinkingLevels, ['low', 'medium', 'high', 'xhigh']);
    assert.strictEqual(await rt152.resolveModel('gemini-4-neon', 'xhigh'), 'gemini-4-neon-extra_high', 'xhigh 必须精确映射为线级 -extra_high');
    assert.strictEqual(await rt152.resolveModel('gemini-4-neon', 'max'), 'gemini-4-neon-extra_high', 'max 在仅支持到 xhigh 的模型上降级为 -extra_high');
    assert.strictEqual(await rt152.resolveModel('gemini-4-neon-xhigh', ''), 'gemini-4-neon-extra_high', '显式传 -xhigh 别名也应修正为真实 wire ID -extra_high');
    assert.strictEqual(await rt152.resolveModel('gemini-4-hydrogen', 'extra_high'), 'gemini-4-hydrogen-extra_high');

    // 2. 错误与合成块分类器：取消合成块、断连终态块、MCP pi-bridge、QUOTA_EXHAUSTED 与 api_errors 清洗消息
    assert.strictEqual(serverLib.isSyntheticCancelChunk('\n\nThe request was cancelled by the client.'), true);
    assert.strictEqual(serverLib.isSyntheticCancelChunk('The request was cancelled by the client.'), true);
    assert.strictEqual(serverLib.isSyntheticCancelChunk('Normal user answer about cancellation.'), false);
    assert.strictEqual(serverLib.isConnectionLostChunk('Agent connection was lost and could not be re-established: WebSocket closed'), true);
    assert.strictEqual(serverLib.isSyntheticExecutionErrorChunk('Agent execution error: MCP server `pi-bridge` failed to start: connection refused'), true);
    assert.strictEqual(
      serverLib.isTransientRateLimitError(new Error('Usage Limit Reached\nYou have reached your current quota for this period. Quota will reset in 4h 12m.')),
      false,
      '1.5.2 quota_errors 长周期额度耗尽提示不得当成瞬时 429 重试',
    );
    assert.strictEqual(
      serverLib.isTransientRateLimitError(new Error('Error 429, Message: Resource has been exhausted (e.g. check quota), reason:QUOTA_EXHAUSTED')),
      false,
    );
    assert.strictEqual(
      serverLib.isDeadLocalProxyError(new Error('MCP server "pi-bridge" failed to load: Dial tcp 127.0.0.1:51234: connectex: No connection could be made')),
      true,
    );
    assert.strictEqual(
      serverLib.isFalsePositiveFilterError(new Error('Agent execution error: The response was blocked due to PROHIBITED_CONTENT')),
      true,
    );

    // 3. 网关集成验证：
    //   a) session/load 返回 currentModelId 恰等于目标 concreteModel 时跳过冗余 session/set_model；
    //   b) session/set_model 返回 -32602 时吸收 data.availableModels 并快速失败（绝不重启 acp）；
    //   c) 流中收到 Agent connection was lost... 时驱逐失效会话与 sessionStore 足迹并返回错误，下一轮干净 session/new。
    const gwDir = tempDir('gw-152');
    const wsDir = tempDir('ws-152');
    let setModelCalls = 0;
    let restartCalls = 0;
    let newSessionCalls = 0;
    let promptPhase = 'ok-after-load';
    const mockAcp152 = new AcpRuntime({
      getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(gwDir, 'config.json'), bridgeTools: false }),
      log: () => {},
    });
    mockAcp152.ready = true;
    mockAcp152.child = { pid: 4321, stdin: { write: () => {} } };
    mockAcp152.start = async () => ({});
    mockAcp152.cwdFor = async () => wsDir;
    mockAcp152.restart = () => { restartCalls += 1; return { pid: 4321, stopped: true }; };
    mockAcp152.ingestSelection({
      models: {
        currentModelId: 'gemini-4-neon-extra_high',
        availableModels: [
          { modelId: 'gemini-4-neon-extra_high', name: 'Gemini 4 Neon (Extra High)' },
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        ],
      },
    });
    mockAcp152.request = async (method, params) => {
      if (method === 'session/load') {
        return {
          sessionId: params.sessionId,
          models: {
            currentModelId: 'gemini-4-neon-extra_high',
            availableModels: [
              { modelId: 'gemini-4-neon-extra_high', name: 'Gemini 4 Neon (Extra High)' },
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            ],
          },
        };
      }
      if (method === 'session/new') {
        newSessionCalls += 1;
        return {
          sessionId: `sid-fresh-${newSessionCalls}`,
          models: {
            currentModelId: 'gemini-4-neon-extra_high',
            availableModels: [
              { modelId: 'gemini-4-neon-extra_high', name: 'Gemini 4 Neon (Extra High)' },
              { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            ],
          },
        };
      }
      if (method === 'session/set_model') {
        setModelCalls += 1;
        if (params.modelId === 'forbidden-model-high') {
          throw Object.assign(
            new Error("Model 'forbidden-model-high' is not available for the current authentication method."),
            {
              acp: {
                code: -32602,
                message: "Model 'forbidden-model-high' is not available for the current authentication method.",
                data: {
                  modelId: 'forbidden-model-high',
                  availableModels: ['gemini-4-neon-extra_high', 'gemini-4-neon-high', 'gemini-4-hydrogen-extra_high'],
                },
              },
            },
          );
        }
        return {};
      }
      if (method === 'session/close') return {};
      if (method === 'session/prompt') {
        if (promptPhase === 'ok-after-load') {
          mockAcp152.onNotification({
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'loaded-ok' } } },
          });
          return { stopReason: 'end_turn' };
        }
        if (promptPhase === 'conn-lost-after-partial') {
          mockAcp152.onNotification({
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial-before-drop' } } },
          });
          mockAcp152.onNotification({
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Agent connection was lost and could not be re-established: EOF' },
              },
            },
          });
          return { stopReason: 'end_turn' };
        }
        if (promptPhase === 'conn-lost-once') {
          promptPhase = 'rebuilt-auto';
          mockAcp152.onNotification({
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'Agent connection was lost and could not be re-established: handshake timeout' },
              },
            },
          });
          return { stopReason: 'end_turn' };
        }
        if (promptPhase === 'rebuilt-auto') {
          mockAcp152.onNotification({
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'auto-rebuilt-ok' } } },
          });
          return { stopReason: 'end_turn' };
        }
        if (promptPhase === 'cancelled-chunk') {
          mockAcp152.onNotification({
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial-ok' } } },
          });
          mockAcp152.onNotification({
            method: 'session/update',
            params: {
              sessionId: params.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\n\nThe request was cancelled by the client.' } },
            },
          });
          return { stopReason: 'cancelled' };
        }
        mockAcp152.onNotification({
          method: 'session/update',
          params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'rebuilt-ok' } } },
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    };

    // 预置持久化 sessions.json 足迹，验证启动后首次请求通过 session/load 恢复且 currentModelId 一致时不调用 set_model
    const { createSessionStore } = require(path.join(root, 'lib/session-store.js'));
    const seedKey = serverLib.keyFor([{ role: 'user', content: 'hello neon' }], { prompt_cache_key: 'k-152' });
    const seedStore = createSessionStore({ file: path.join(gwDir, 'sessions.json') });
    seedStore.set(seedKey, { sessionId: 'sid-persisted-152', model: 'gemini-4-neon-high', bridgeUrl: '' });
    seedStore.flush();
    const gw152 = serverLib.createGateway({
      acp: mockAcp152,
      limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
      getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(gwDir, 'config.json'), bridgeTools: false, rateLimitMaxRetries: 0 }),
      log: () => {},
    });
    const port152 = await gw152.listen([0]);
    try {
      const postRaw = (body) => new Promise((resolve, reject) => {
        const payload = JSON.stringify(body);
        const req = http.request({
          hostname: '127.0.0.1',
          port: port152,
          path: '/v1/responses',
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
        }, (res) => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => { raw += c; });
          res.on('end', () => resolve({ status: res.statusCode, raw }));
        });
        req.on('error', reject);
        req.end(payload);
      });
      const postResp = async (body) => {
        const { status, raw } = await postRaw(body);
        return { status, json: JSON.parse(raw) };
      };

      // 3a. session/load 返回 currentModelId='gemini-4-neon-extra_high'，请求 xhigh → 零次 set_model
      const resLoad = await postResp({
        model: 'gemini-4-neon',
        reasoning: { effort: 'xhigh' },
        stream: false,
        prompt_cache_key: 'k-152',
        input: [{ role: 'user', content: 'hello neon' }],
      });
      assert.strictEqual(resLoad.status, 200);
      assert.strictEqual(setModelCalls, 0, 'loadSession 同步 currentModelId 匹配后不得重复发 session/set_model');
      assert.strictEqual(newSessionCalls, 0, 'loadSession 成功时不得新建会话');

      // 3b. 强制让 resolveModel 返回 forbidden-model-high 触发 -32602 → 吸收 availableModels，快速失败且不重启运行时
      const origResolve = mockAcp152.resolveModel.bind(mockAcp152);
      mockAcp152.resolveModel = async (m, e) => (m === 'forbidden-model' ? 'forbidden-model-high' : origResolve(m, e));
      const res32602 = await postResp({
        model: 'forbidden-model',
        stream: false,
        prompt_cache_key: 'k-152',
        input: [
          { role: 'user', content: 'hello neon' },
          { role: 'assistant', content: 'loaded-ok' },
          { role: 'user', content: 'try invalid model' },
        ],
      });
      assert.ok(res32602.status >= 400, '-32602 应直接向客户端返回错误');
      assert.strictEqual(restartCalls, 0, '-32602 属于参数/鉴权拒绝，严禁误重启运行时');
      assert.strictEqual(newSessionCalls, 0, '-32602 严禁误销毁现有热会话或无意义重试 session/new');
      assert.strictEqual(mockAcp152.hasModel('gemini-4-hydrogen-extra_high'), true, '应从 -32602 error.data.availableModels 刷新目录');
      mockAcp152.resolveModel = origResolve;

      // 3c. 半途断连（已有部分输出后收到 Agent connection was lost...）→ 报错并驱逐死会话，下一轮自动走 session/new 恢复
      promptPhase = 'conn-lost-after-partial';
      const resLost = await postResp({
        model: 'gemini-4-neon',
        reasoning: { effort: 'xhigh' },
        stream: false,
        prompt_cache_key: 'k-152',
        input: [
          { role: 'user', content: 'hello neon' },
          { role: 'assistant', content: 'loaded-ok' },
          { role: 'user', content: 'trigger conn lost' },
        ],
      });
      assert.ok(resLost.status >= 400, 'Agent connection was lost 必须作为失败轮次返回，不得当成正常助手回复');
      assert.strictEqual(newSessionCalls, 0, '半途断连不得在同一轮静默重发以免输出拼接');

      promptPhase = 'rebuilt';
      const resRebuilt = await postResp({
        model: 'gemini-4-neon',
        reasoning: { effort: 'xhigh' },
        stream: false,
        prompt_cache_key: 'k-152',
        input: [
          { role: 'user', content: 'hello neon' },
          { role: 'assistant', content: 'loaded-ok' },
          { role: 'user', content: 'retry after conn lost' },
        ],
      });
      assert.strictEqual(resRebuilt.status, 200);
      assert.strictEqual(newSessionCalls, 1, '死会话被驱逐后下一轮必须干净执行 session/new');
      assert.ok(JSON.stringify(resRebuilt.json).includes('rebuilt-ok'));

      // 3d. 首包前断连（零输出时收到 Agent connection was lost...）→ 触发 RUNTIME_RELOAD_LOST_SESSION 同轮无感新建会话自愈
      promptPhase = 'conn-lost-once';
      const resAutoHeal = await postResp({
        model: 'gemini-4-neon',
        reasoning: { effort: 'xhigh' },
        stream: false,
        prompt_cache_key: 'k-152',
        input: [
          { role: 'user', content: 'hello neon' },
          { role: 'assistant', content: 'loaded-ok' },
          { role: 'user', content: 'retry after conn lost' },
          { role: 'assistant', content: 'rebuilt-ok' },
          { role: 'user', content: 'zero-output conn lost auto heal' },
        ],
      });
      assert.strictEqual(resAutoHeal.status, 200, '零输出首包前断连应在同轮自动重建会话成功');
      assert.strictEqual(newSessionCalls, 2, '同轮自动自愈应新建一次会话');
      assert.ok(JSON.stringify(resAutoHeal.json).includes('auto-rebuilt-ok'));

      // 3e. stopReason='cancelled' 流式响应：保留已生成 partial-ok，且抑制 "\n\nThe request was cancelled by the client." 合成消息块
      promptPhase = 'cancelled-chunk';
      const resCancel = await postRaw({
        model: 'gemini-4-neon',
        reasoning: { effort: 'xhigh' },
        stream: true,
        prompt_cache_key: 'k-152',
        input: [
          { role: 'user', content: 'hello neon' },
          { role: 'assistant', content: 'loaded-ok' },
          { role: 'user', content: 'retry after conn lost' },
          { role: 'assistant', content: 'rebuilt-ok' },
          { role: 'user', content: 'zero-output conn lost auto heal' },
          { role: 'assistant', content: 'auto-rebuilt-ok' },
          { role: 'user', content: 'cancel me' },
        ],
      });
      assert.strictEqual(resCancel.status, 200);
      assert.strictEqual(newSessionCalls, 2, '续接正常热会话不应触发重建');
      assert.ok(resCancel.raw.includes('partial-ok'), '取消前已生成的正文增量应保留');
      assert.ok(!resCancel.raw.includes('The request was cancelled by the client.'), '不得把 1.5.2 合成取消提示块泄漏进响应');
    } finally {
      gw152.close();
    }
  });

  await suite('v2.4.0 P1 边界回归：副作用/思考后断连禁同轮重放、显式变体禁降级、热恢复 MODEL_SWITCH_FAILED 透传', async () => {
    // 1. P1 #2 (Unit): 显式传具体档位变体 ID 时，仅允许同档位 wire 别名互转，缺该档位时原样保留（绝不静默降级到 high）
    const rtNarrow = new AcpRuntime({ getConfig: () => ({ modelCacheMs: 60000, cwd: '.' }), log: () => {} });
    rtNarrow.ingestSelection({
      models: {
        currentModelId: 'gemini-4-neon-high',
        availableModels: [
          { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
          { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
        ],
      },
    });
    rtNarrow.discover = async () => rtNarrow.discovery;
    assert.strictEqual(
      await rtNarrow.resolveModel('gemini-4-neon-extra_high', ''),
      'gemini-4-neon-extra_high',
      '显式请求不可用的 -extra_high 变体时不得静默降级为 -high',
    );
    assert.strictEqual(
      await rtNarrow.resolveModel('gemini-4-neon-xhigh', undefined),
      'gemini-4-neon-xhigh',
      '显式请求不可用的 -xhigh 变体时不得静默降级为 -high',
    );
    // 同档位别名互转（CCPA 暴露 -xhigh，显式请求 -extra_high → 同属 xhigh 档，允许精确映射）
    const rtCcpa = new AcpRuntime({ getConfig: () => ({ modelCacheMs: 60000, cwd: '.' }), log: () => {} });
    rtCcpa.ingestSelection({
      models: {
        currentModelId: 'gemini-4-neon-xhigh',
        availableModels: [
          { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (Extra High)' },
        ],
      },
    });
    rtCcpa.discover = async () => rtCcpa.discovery;
    assert.strictEqual(
      await rtCcpa.resolveModel('gemini-4-neon-extra_high', ''),
      'gemini-4-neon-xhigh',
      '同属 xhigh 档的 -extra_high 与 -xhigh 允许线级别名互转',
    );

    // 2. P1 #2 (Bridged Integration): 桥接轮显式传 gemini-4-neon-extra_high（即使配置有 defaultEffort='medium'）撞 -32602 时，
    //    必须立即返回 MODEL_SWITCH_FAILED，严禁二次 resolveModel 降级为 high 重建会话或发送 prompt
    {
      const dir = tempDir('p1-bridge-32602');
      const ws = tempDir('p1-bridge-ws');
      let newCalls = 0;
      let promptCalls = 0;
      const acpMock = new AcpRuntime({ getConfig: () => ({ modelCacheMs: 60000, cwd: ws }), log: () => {} });
      acpMock.ingestSelection({
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-extra_high', name: 'Gemini 4 Neon (Extra High)' },
          ],
        },
      });
      acpMock.start = async () => {};
      acpMock.discover = async () => acpMock.discovery;
      acpMock.cwdFor = async () => ws;
      acpMock.status = () => ({ running: true, ready: true });
      acpMock.notify = () => {};
      acpMock.request = async (method, params) => {
        if (method === 'session/new') {
          newCalls += 1;
          return {
            sessionId: `sid-b-${newCalls}`,
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
            },
          };
        }
        if (method === 'session/set_model') {
          throw Object.assign(
            new Error(`Model '${params.modelId}' is not available for the current authentication method.`),
            {
              acp: {
                code: -32602,
                message: `Model '${params.modelId}' is not available for the current authentication method.`,
                data: { modelId: params.modelId, availableModels: ['gemini-4-neon-high', 'gemini-4-neon-medium'] },
              },
            },
          );
        }
        if (method === 'session/prompt') {
          promptCalls += 1;
          return { stopReason: 'end_turn' };
        }
        return {};
      };
      const gw = serverLib.createGateway({
        acp: acpMock,
        limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
        getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(dir, 'config.json'), bridgeTools: true, defaultEffort: 'medium' }),
        log: () => {},
      });
      const port = await gw.listen([0]);
      try {
        const raw = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gemini-4-neon-extra_high',
            stream: true,
            prompt_cache_key: 'p1-b-key',
            tools: [{ type: 'function', name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }],
            input: [{ role: 'user', content: 'must fail without downgrade' }],
          }),
        }).then((r) => r.text());
        assert.strictEqual(newCalls, 1, '桥接遇到 MODEL_SWITCH_FAILED 不得二次重试 session/new');
        assert.strictEqual(promptCalls, 0, '严禁降级到 gemini-4-neon-high 发送 prompt');
        assert.ok(raw.includes('MODEL_SWITCH_FAILED'), `SSE 应返回 MODEL_SWITCH_FAILED，实际: ${raw.slice(0, 240)}`);
      } finally {
        gw.close();
      }
    }

    // 3. P1 #1 (Non-bridged & Bridged): 原生工具完成（含催答轮）或已输出思考块/已执行桥接工具后收到断连块，
    //    必须以 ACP_CONNECTION_LOST 终止，严禁同轮重建会话重放副作用或拼接重复思考
    {
      const dir = tempDir('p1-conn-lost');
      const ws = tempDir('p1-conn-ws');
      let sidSeq = 0;
      let mode = 'native-tool-then-nudge-lost';
      let nativeToolRuns = 0;
      let mcpUrl = '';
      const acpMock = {
        policyBySession: new Map(),
        onNotification: null,
        start: async () => {},
        discover: async () => ({ groups: new Map(), raw: [] }),
        cwdFor: async () => ws,
        resolveModel: async (m) => m,
        status: () => ({ running: true, ready: true }),
        notify: () => {},
        request: async (method, params) => {
          if (method === 'session/new') {
            sidSeq += 1;
            if (params.mcpServers && params.mcpServers[0]) mcpUrl = params.mcpServers[0].url;
            return { sessionId: `sid-cl-${sidSeq}`, models: { currentModelId: 'gemini-4-neon-extra_high', availableModels: [] } };
          }
          if (method === 'session/close') return {};
          if (method === 'session/prompt') {
            const pText = params.prompt.map((b) => b.text || '').join('\n');
            if (mode === 'native-tool-then-nudge-lost') {
              if (!pText.includes('上一轮没有输出正文')) {
                nativeToolRuns += 1;
                acpMock.onNotification({
                  method: 'session/update',
                  params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: 'tc1', kind: 'execute', title: 'run side effect' } },
                });
                acpMock.onNotification({
                  method: 'session/update',
                  params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc1', status: 'completed' } },
                });
                return { stopReason: 'end_turn' };
              }
              acpMock.onNotification({
                method: 'session/update',
                params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Agent connection was lost and could not be re-established: broken pipe' } } },
              });
              return { stopReason: 'end_turn' };
            }
            if (mode === 'thought-then-lost') {
              acpMock.onNotification({
                method: 'session/update',
                params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Step 1 thinking...' } } },
              });
              acpMock.onNotification({
                method: 'session/update',
                params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Agent connection was lost and could not be re-established: reset' } } },
              });
              return { stopReason: 'end_turn' };
            }
            if (mode === 'bridged-tool-then-lost') {
              await fetch(mcpUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Read', arguments: { path: 'a.txt' } } }),
              }).then((r) => r.text());
              acpMock.onNotification({
                method: 'session/update',
                params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Agent connection was lost and could not be re-established: after tool' } } },
              });
              return { stopReason: 'end_turn' };
            }
            return { stopReason: 'end_turn' };
          }
          return {};
        },
      };
      let useBridge = false;
      const gw = serverLib.createGateway({
        acp: acpMock,
        limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
        getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(dir, 'config.json'), bridgeTools: useBridge, rateLimitMaxRetries: 0 }),
        log: () => {},
      });
      const port = await gw.listen([0]);
      try {
        // 3a. 原生工具执行完成后在 nudge 轮断连 → 严禁新建会话二次执行原生工具
        const rTool = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-4-neon-extra_high', stream: false, prompt_cache_key: 'cl-native', input: [{ role: 'user', content: 'do native tool' }] }),
        });
        const jTool = await rTool.json();
        assert.ok(rTool.status >= 400, '原生工具后催答断连必须报错');
        assert.strictEqual(jTool.error.code, 'ACP_CONNECTION_LOST');
        assert.strictEqual(nativeToolRuns, 1, '严禁同轮新建会话重复执行已完成工具');
        assert.strictEqual(sidSeq, 1, '同轮不得新建挽救会话');

        // 3b. 流式已输出 agent_thought_chunk 后断连 → 严禁同轮新建会话拼接重复思考
        mode = 'thought-then-lost';
        const rawThought = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-4-neon-extra_high', stream: true, prompt_cache_key: 'cl-thought', input: [{ role: 'user', content: 'think then drop' }] }),
        }).then((r) => r.text());
        assert.strictEqual(sidSeq, 2, '已输出思考块后断连不得同轮新建会话重放');
        assert.ok(rawThought.includes('ACP_CONNECTION_LOST'), `应返回 ACP_CONNECTION_LOST，实际: ${rawThought.slice(0, 300)}`);

        // 3c. 桥接工具完成回填后断连（此时 legText===0 且 parked 已清空）→ 严禁同轮新建挽救会话
        useBridge = true;
        mode = 'bridged-tool-then-lost';
        const tools = [{ type: 'function', name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];
        const rawLeg1 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-4-neon-extra_high', stream: true, prompt_cache_key: 'cl-bridge', tools, input: [{ role: 'user', content: 'read then drop' }] }),
        }).then((r) => r.text());
        const evs1 = rawLeg1.split('\n\n').filter(Boolean).map((blk) => {
          const ev = /^event: (.+)$/m.exec(blk)?.[1];
          const d = /^data: (.+)$/m.exec(blk)?.[1];
          return ev && d ? { type: ev, data: JSON.parse(d) } : null;
        }).filter(Boolean);
        const fc = evs1.find((e) => e.type === 'response.completed').data.response.output.find((o) => o.type === 'function_call');
        assert.ok(fc, '第一拍应挂起返回 function_call');
        const sidBeforeLeg2 = sidSeq;
        const rawLeg2 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gemini-4-neon-extra_high',
            stream: true,
            prompt_cache_key: 'cl-bridge',
            tools,
            input: [
              { role: 'user', content: 'read then drop' },
              { type: 'function_call', call_id: fc.call_id, name: 'Read', arguments: fc.arguments },
              { type: 'function_call_output', call_id: fc.call_id, output: 'file-body' },
            ],
          }),
        }).then((r) => r.text());
        assert.strictEqual(sidSeq, sidBeforeLeg2, '桥接工具回填后断连严禁在同轮新建会话重放');
        assert.ok(rawLeg2.includes('ACP_CONNECTION_LOST'), `应以 ACP_CONNECTION_LOST 失败收尾，实际: ${rawLeg2.slice(0, 300)}`);
      } finally {
        gw.close();
      }
    }

    // 4. P1 #3: 本地回环断连热恢复与 Concurrent receive_steps 热重载时，若 loadSession 返回旧模型且 switchModel 报 -32602，
    //    必须透传 MODEL_SWITCH_FAILED，严禁吞错继续在旧档位模型上发 prompt
    {
      const dir = tempDir('p1-hot-recover');
      const ws = tempDir('p1-hot-ws');
      let phase = 'warm';
      let promptCount = 0;
      let hotSid = 0;
      const acpHot = {
        policyBySession: new Map(),
        onNotification: null,
        start: async () => {},
        restart: async () => ({ pid: 1, stopped: true }),
        discover: async () => ({ groups: new Map(), raw: [] }),
        cwdFor: async () => ws,
        resolveModel: async (m) => m,
        status: () => ({ running: true, ready: true }),
        notify: () => {},
        request: async (method, params) => {
          if (method === 'session/new') {
            hotSid += 1;
            return { sessionId: `sid-hot-${hotSid}`, models: { currentModelId: 'gemini-4-neon-extra_high', availableModels: [] } };
          }
          if (method === 'session/load') {
            // 热恢复返回的模型停留在 high，与当前请求的 extra_high 不一致
            return { models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } };
          }
          if (method === 'session/set_model') {
            if (phase !== 'warm') {
              throw Object.assign(
                new Error(`Model '${params.modelId}' is not available for the current authentication method.`),
                { acp: { code: -32602, message: 'not available', data: { modelId: params.modelId, availableModels: ['gemini-4-neon-high'] } } },
              );
            }
            return {};
          }
          if (method === 'session/close') return {};
          if (method === 'session/prompt') {
            promptCount += 1;
            if (phase === 'warm') {
              acpHot.onNotification({
                method: 'session/update',
                params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'warm-ok' } } },
              });
              return { stopReason: 'end_turn' };
            }
            if (phase === 'loopback-drop') {
              if (promptCount === 1) {
                throw new Error('Agent execution error: Post "http://127.0.0.1:59999/v1beta": dial tcp 127.0.0.1:59999: connectex: No connection could be made');
              }
              throw new Error('UNEXPECTED_PROMPT_AFTER_FAILED_SWITCH_LOOPBACK');
            }
            if (phase === 'concurrent-conflict') {
              if (promptCount <= 2) {
                throw new Error('Concurrent receive_steps() calls are not supported on this connection');
              }
              throw new Error('UNEXPECTED_PROMPT_AFTER_FAILED_SWITCH_CONCURRENT');
            }
            return { stopReason: 'end_turn' };
          }
          return {};
        },
      };
      const gw = serverLib.createGateway({
        acp: acpHot,
        limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
        getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(dir, 'config.json'), bridgeTools: false, rateLimitMaxRetries: 0 }),
        log: () => {},
      });
      const port = await gw.listen([0]);
      const postHot = async (input, cacheKey = 'hot-key') => {
        const r = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-4-neon-extra_high', stream: false, prompt_cache_key: cacheKey, input }),
        });
        return { status: r.status, json: await r.json() };
      };
      try {
        const warm = await postHot([{ role: 'user', content: 'hi' }], 'hot-key');
        assert.strictEqual(warm.status, 200);
        const warmConc = await postHot([{ role: 'user', content: 'hi' }], 'hot-key-conc');
        assert.strictEqual(warmConc.status, 200);

        phase = 'loopback-drop';
        promptCount = 0;
        const rLoop = await postHot([
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'warm-ok' },
          { role: 'user', content: 'trigger loopback recovery' },
        ], 'hot-key');
        assert.ok(rLoop.status >= 400);
        assert.strictEqual(rLoop.json.error.code, 'MODEL_SWITCH_FAILED', '回环断连热恢复 set_model 失败必须透传 MODEL_SWITCH_FAILED');
        assert.strictEqual(promptCount, 1, 'set_model 失败后严禁在旧模型上继续发送第二次 session/prompt');

        phase = 'concurrent-conflict';
        promptCount = 0;
        const rConc = await postHot([
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'warm-ok' },
          { role: 'user', content: 'trigger concurrent conflict recovery' },
        ], 'hot-key-conc');
        assert.ok(rConc.status >= 400);
        assert.strictEqual(rConc.json.error.code, 'MODEL_SWITCH_FAILED', '并发冲突热重载 set_model 失败必须透传 MODEL_SWITCH_FAILED');
        assert.strictEqual(promptCount, 2, '第 2 次冲突触发 load+set_model 失败后严禁发送第 3 次 session/prompt');
      } finally {
        gw.close();
      }
    }
  });

  await suite('v2.4.0 二轮 P1 回归：CCPA 三档映射、桥接回填切模、终态与副作用禁内层重试、auxSession 模型同步、思考后合成错拦截', async () => {
    // 1. P1 #4: CCPA gemini-3.5-flash 三档映射（extra-low -> low, low -> medium, high -> high），且显式具体变体绝不错档
    const rtFlash = new AcpRuntime({ getConfig: () => ({ modelCacheMs: 60000, cwd: '.' }), log: () => {} });
    rtFlash.ingestSelection({
      models: {
        currentModelId: 'gemini-3.5-flash-low',
        availableModels: [
          { modelId: 'gemini-3.5-flash-extra-low', name: 'Gemini 3.5 Flash (Low)' },
          { modelId: 'gemini-3.5-flash-low', name: 'Gemini 3.5 Flash (Medium)' },
          { modelId: 'gemini-3.5-flash-high', name: 'Gemini 3.5 Flash (High)' },
        ],
      },
    });
    rtFlash.discover = async () => rtFlash.discovery;
    const flashModels = await rtFlash.modelsForApi();
    const flashGroup = flashModels.find((m) => m.id === 'gemini-3.5-flash');
    assert.ok(flashGroup, '应聚合导出 gemini-3.5-flash 虚拟模型');
    assert.deepStrictEqual(flashGroup.thinkingLevels, ['low', 'medium', 'high'], 'CCPA 三档模型应完整暴露 low/medium/high');
    assert.strictEqual(await rtFlash.resolveModel('gemini-3.5-flash', 'low'), 'gemini-3.5-flash-extra-low', 'low 档必须命中 -extra-low');
    assert.strictEqual(await rtFlash.resolveModel('gemini-3.5-flash', 'medium'), 'gemini-3.5-flash-low', 'medium 档必须命中 -low');
    assert.strictEqual(await rtFlash.resolveModel('gemini-3.5-flash', 'high'), 'gemini-3.5-flash-high', 'high 档必须命中 -high');
    assert.strictEqual(await rtFlash.resolveModel('gemini-3.5-flash-low', ''), 'gemini-3.5-flash-low', '显式具体变体 ID 不得被改写为 -extra-low');
    assert.strictEqual(await rtFlash.resolveModel('gemini-3.5-flash-medium', ''), 'gemini-3.5-flash-low', '显式 -medium 别名应精确解析到同属 medium 档的真实 wire ID');

    // 2. P1 #2 Residual: 桥接工具回填请求中途切换模型——非法模型立即报 MODEL_SWITCH_FAILED/MODEL_UNAVAILABLE；合法模型取消旧挂起轮次并 set_model 续接
    {
      const dir = tempDir('p1r2-refill-switch');
      const ws = tempDir('p1r2-refill-ws');
      let mcpUrl = '';
      const setModelLog = [];
      const cancelLog = [];
      const promptModels = [];
      let activeModelBySid = new Map();
      let sidCounter = 0;
      let pendingParkAbort = null;
      const acpRefill = new AcpRuntime({ getConfig: () => ({ modelCacheMs: 60000, cwd: ws }), log: () => {} });
      acpRefill.ingestSelection({
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          ],
        },
      });
      acpRefill.start = async () => {};
      acpRefill.discover = async () => acpRefill.discovery;
      acpRefill.cwdFor = async () => ws;
      acpRefill.status = () => ({ running: true, ready: true });
      acpRefill.notify = (method, params) => {
        if (method === 'session/cancel') {
          cancelLog.push(params.sessionId);
          if (typeof pendingParkAbort === 'function') {
            const fn = pendingParkAbort;
            pendingParkAbort = null;
            fn();
          }
        }
      };
      acpRefill.request = async (method, params) => {
        if (method === 'session/new') {
          sidCounter += 1;
          const sid = `sid-rf-${sidCounter}`;
          if (params.mcpServers && params.mcpServers[0]) mcpUrl = params.mcpServers[0].url;
          activeModelBySid.set(sid, 'gemini-4-neon-high');
          return {
            sessionId: sid,
            models: {
              currentModelId: 'gemini-4-neon-high',
              availableModels: [
                { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
                { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
              ],
            },
          };
        }
        if (method === 'session/set_model') {
          setModelLog.push(params.modelId);
          if (params.modelId === 'gemini-4-neon-extra_high') {
            throw Object.assign(
              new Error("Model 'gemini-4-neon-extra_high' is not available for the current authentication method."),
              { acp: { code: -32602, message: 'not available', data: { modelId: params.modelId, availableModels: ['gemini-4-neon-low', 'gemini-4-neon-high'] } } },
            );
          }
          activeModelBySid.set(params.sessionId, params.modelId);
          return {};
        }
        if (method === 'session/close') return {};
        if (method === 'session/prompt') {
          const curModel = activeModelBySid.get(params.sessionId);
          promptModels.push(curModel);
          const pText = params.prompt.map((b) => b.text || '').join('\n');
          if (!pText.includes('tool-result-payload')) {
            let cancelled = false;
            const abortCtrl = new AbortController();
            pendingParkAbort = () => { cancelled = true; abortCtrl.abort(); };
            try {
              await fetch(mcpUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'Read', arguments: { path: 'x.txt' } } }),
                signal: abortCtrl.signal,
              }).then((r) => r.text());
            } catch { /* cancelled on model switch */ }
            pendingParkAbort = null;
            if (cancelled) return { stopReason: 'cancelled' };
          }
          acpRefill.onNotification({
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `answered-by:${curModel}` } } },
          });
          return { stopReason: 'end_turn' };
        }
        return {};
      };
      const gw = serverLib.createGateway({
        acp: acpRefill,
        limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
        getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(dir, 'config.json'), bridgeTools: true, rateLimitMaxRetries: 0 }),
        log: () => {},
      });
      const port = await gw.listen([0]);
      const tools = [{ type: 'function', name: 'Read', parameters: { type: 'object', properties: { path: { type: 'string' } } } }];
      const parseRespSse = (raw) => raw.split('\n\n').filter(Boolean).map((blk) => {
        const ev = /^event: (.+)$/m.exec(blk)?.[1];
        const d = /^data: (.+)$/m.exec(blk)?.[1];
        return ev && d ? { type: ev, data: JSON.parse(d) } : null;
      }).filter(Boolean);
      try {
        // 第一拍在 gemini-4-neon-high 上挂起工具调用
        const raw1 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-4-neon', reasoning: { effort: 'high' }, stream: true, prompt_cache_key: 'rf-sw', tools, input: [{ role: 'user', content: 'read x.txt' }] }),
        }).then((r) => r.text());
        const fc1 = parseRespSse(raw1).find((e) => e.type === 'response.completed').data.response.output.find((o) => o.type === 'function_call');
        assert.ok(fc1, '第一拍应产出挂起的 function_call');

        // 第二拍 a：回填时显式指定不可用的 gemini-4-neon-extra_high → 必须直接报 MODEL_UNAVAILABLE/MODEL_SWITCH_FAILED，严禁沿用旧 high 模型静默回答
        const rawBad = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gemini-4-neon-extra_high',
            stream: true,
            prompt_cache_key: 'rf-sw',
            tools,
            input: [
              { role: 'user', content: 'read x.txt' },
              { type: 'function_call', call_id: fc1.call_id, name: 'Read', arguments: fc1.arguments },
              { type: 'function_call_output', call_id: fc1.call_id, output: 'tool-result-payload' },
            ],
          }),
        }).then((r) => r.text());
        assert.ok(
          rawBad.includes('MODEL_UNAVAILABLE') || rawBad.includes('MODEL_SWITCH_FAILED'),
          `回填切到不可用模型必须报错，实际: ${rawBad.slice(0, 260)}`,
        );
        assert.ok(!rawBad.includes('answered-by:'), '严禁在旧挂起模型上静默生成答案');

        // 第二拍 b：回填时切到合法的 gemini-4-neon (effort=low) → 取消旧 high 轮次、执行 set_model('gemini-4-neon-low') 并由新模型回答
        const rawGood = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gemini-4-neon',
            reasoning: { effort: 'low' },
            stream: true,
            prompt_cache_key: 'rf-sw',
            tools,
            input: [
              { role: 'user', content: 'read x.txt' },
              { type: 'function_call', call_id: fc1.call_id, name: 'Read', arguments: fc1.arguments },
              { type: 'function_call_output', call_id: fc1.call_id, output: 'tool-result-payload' },
            ],
          }),
        }).then((r) => r.text());
        assert.ok(cancelLog.length >= 1, '中途切模应先向挂起旧轮次发送 session/cancel');
        assert.ok(setModelLog.includes('gemini-4-neon-low'), '必须显式调用 session/set_model 切换到 gemini-4-neon-low');
        assert.ok(rawGood.includes('answered-by:gemini-4-neon-low'), `必须由切换后的新模型回答，实际: ${rawGood.slice(0, 300)}`);
      } finally {
        gw.close();
      }
    }

    // 3. P1 #1 Residual: 已分类断连错误含 429/connectex 字样严禁误入内层重试；当前拍已有原生工具/思考活动后撞 429/回环/过滤器严禁内层重放
    {
      const dir = tempDir('p1r2-no-inner-retry');
      const ws = tempDir('p1r2-no-inner-ws');
      let scenario = 'conn-lost-with-429-text';
      let promptsOnClosedSid = 0;
      let closedSids = new Set();
      let nativeToolExecs = 0;
      let sidSeq = 0;
      const acpGuard = {
        policyBySession: new Map(),
        onNotification: null,
        start: async () => {},
        restart: async () => ({ pid: 1, stopped: true }),
        discover: async () => ({ groups: new Map(), raw: [] }),
        cwdFor: async () => ws,
        resolveModel: async (m) => m,
        status: () => ({ running: true, ready: true }),
        notify: () => {},
        request: async (method, params) => {
          if (method === 'session/new') {
            sidSeq += 1;
            return { sessionId: `sid-ng-${sidSeq}`, models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } };
          }
          if (method === 'session/close') {
            closedSids.add(params.sessionId);
            return {};
          }
          if (method === 'session/load') {
            return { models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } };
          }
          if (method === 'session/prompt') {
            if (closedSids.has(params.sessionId)) {
              promptsOnClosedSid += 1;
              throw new Error('PROMPT_CALLED_ON_ALREADY_CLOSED_SESSION');
            }
            if (scenario === 'conn-lost-with-429-text') {
              acpGuard.onNotification({
                method: 'session/update',
                params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking before drop' } } },
              });
              acpGuard.onNotification({
                method: 'session/update',
                params: {
                  sessionId: params.sessionId,
                  update: {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: 'Agent connection was lost and could not be re-established: Error 429 rateLimitExceeded dial tcp 127.0.0.1:59999: connectex' },
                  },
                },
              });
              return { stopReason: 'end_turn' };
            }
            if (scenario === 'native-tool-then-429') {
              nativeToolExecs += 1;
              acpGuard.onNotification({
                method: 'session/update',
                params: { sessionId: params.sessionId, update: { sessionUpdate: 'tool_call', toolCallId: `nt-${nativeToolExecs}`, kind: 'execute', title: 'mutate file' } },
              });
              throw new Error('Error 429 Too Many Requests: rateLimitExceeded');
            }
            return { stopReason: 'end_turn' };
          }
          return {};
        },
      };
      const gw = serverLib.createGateway({
        acp: acpGuard,
        limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
        getConfig: () => ({
          ...configLib.DEFAULTS,
          source: path.join(dir, 'config.json'),
          bridgeTools: false,
          rateLimitMaxRetries: 2,
          rateLimitRetryBaseMs: 50,
          contentFilterMaxRetries: 2,
        }),
        log: () => {},
      });
      const port = await gw.listen([0]);
      try {
        const r1 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-4-neon-high', stream: false, prompt_cache_key: 'ng-1', input: [{ role: 'user', content: 'drop with 429 text' }] }),
        });
        const j1 = await r1.json();
        assert.ok(r1.status >= 400);
        assert.strictEqual(j1.error.code, 'ACP_CONNECTION_LOST', '断连终态块不得被 429/connectex 子串劫持进内层重试');
        assert.strictEqual(promptsOnClosedSid, 0, '严禁在已关闭的失效 sessionId 上重发 session/prompt');

        scenario = 'native-tool-then-429';
        const r2 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'gemini-4-neon-high', stream: false, prompt_cache_key: 'ng-2', input: [{ role: 'user', content: 'run tool then 429' }] }),
        });
        assert.ok(r2.status >= 400);
        assert.strictEqual(nativeToolExecs, 1, '当拍已发生原生工具调用（即使正文为 0）后遇 429 严禁内层自动重放副作用');
      } finally {
        gw.close();
      }
    }

    // 4. P1 #3 Residual: 共享辅助会话 auxSession 在热恢复 loadSession 返回旧模型且 switchModel 失败后，后续辅助请求不得误信旧模型缓存跳过 set_model
    {
      const dir = tempDir('p1r2-aux-sync');
      const ws = tempDir('p1r2-aux-ws');
      let auxPhase = 'init';
      let activeAuxModel = 'gemini-4-neon-extra_high';
      const auxPromptModels = [];
      let auxSidSeq = 0;
      const acpAux = {
        policyBySession: new Map(),
        onNotification: null,
        start: async () => {},
        discover: async () => ({ groups: new Map(), raw: [] }),
        cwdFor: async () => ws,
        resolveModel: async (m) => m,
        status: () => ({ running: true, ready: true }),
        notify: () => {},
        request: async (method, params) => {
          if (method === 'session/new') {
            auxSidSeq += 1;
            activeAuxModel = auxPhase === 'init' ? 'gemini-4-neon-extra_high' : 'gemini-4-neon-high';
            return { sessionId: `sid-aux-${auxSidSeq}`, models: { currentModelId: activeAuxModel, availableModels: [] } };
          }
          if (method === 'session/load') {
            activeAuxModel = 'gemini-4-neon-high';
            return { models: { currentModelId: 'gemini-4-neon-high', availableModels: [] } };
          }
          if (method === 'session/set_model') {
            if (auxPhase !== 'init' && params.modelId === 'gemini-4-neon-extra_high') {
              throw Object.assign(
                new Error("Model 'gemini-4-neon-extra_high' is not available for the current authentication method."),
                { acp: { code: -32602, message: 'not available', data: { modelId: params.modelId, availableModels: ['gemini-4-neon-high'] } } },
              );
            }
            activeAuxModel = params.modelId;
            return {};
          }
          if (method === 'session/close') return {};
          if (method === 'session/prompt') {
            if (auxPhase === 'conflict-reload') {
              throw new Error('Concurrent receive_steps() calls are not supported on this connection');
            }
            auxPromptModels.push(activeAuxModel);
            acpAux.onNotification({
              method: 'session/update',
              params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `title:${activeAuxModel}` } } },
            });
            return { stopReason: 'end_turn' };
          }
          return {};
        },
      };
      const gw = serverLib.createGateway({
        acp: acpAux,
        limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
        getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(dir, 'config.json'), bridgeTools: true, rateLimitMaxRetries: 0 }),
        log: () => {},
      });
      const port = await gw.listen([0]);
      const sendAux = async () => {
        const r = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            model: 'gemini-4-neon-extra_high',
            stream: false,
            messages: [
              { role: 'system', content: 'Generate a concise 4-word conversation title.' },
              { role: 'user', content: 'Hello world' },
            ],
          }),
        });
        return { status: r.status, json: await r.json() };
      };
      try {
        const a1 = await sendAux();
        assert.strictEqual(a1.status, 200, '首次辅助请求初始化 auxSession 成功');
        assert.deepStrictEqual(auxPromptModels, ['gemini-4-neon-extra_high']);

        auxPhase = 'conflict-reload';
        const a2 = await sendAux();
        assert.ok(a2.status >= 400);
        assert.strictEqual(a2.json.error.code, 'MODEL_SWITCH_FAILED', 'auxSession 热恢复切模失败应返回 MODEL_SWITCH_FAILED');

        auxPhase = 'post-failure';
        const a3 = await sendAux();
        assert.ok(a3.status >= 400, '后续同模型辅助请求不得跳过 set_model 冒用旧模型成功');
        assert.strictEqual(a3.json.error.code, 'MODEL_SWITCH_FAILED');
        assert.deepStrictEqual(auxPromptModels, ['gemini-4-neon-extra_high'], '严禁在降级的 gemini-4-neon-high 上执行请求');
      } finally {
        gw.close();
      }
    }

    // 5. P1 #5: browser_subagent 精确合成错误块识别 + 前置 agent_thought_chunk 后的精确合成错误块（含配额耗尽）转为终态失败而非正常回复
    const browserErrText = 'Browser automation could not start (the chrome-devtools-mcp tool provider failed to launch), so this request could not be completed. Retry after ensuring Node.js/npx is installed and that `npx chrome-devtools-mcp@>=1` can be fetched from your npm registry. Other functionality is unaffected.';
    const quotaErrText = 'Usage Limit Reached\n\nYou have reached your current quota for this period. Your limit will reset in 3h 45m.';
    assert.strictEqual(serverLib.isExactSyntheticErrorChunk(browserErrText), true, '应精确识别 1.5.2 browser_subagent 启动失败合成块');
    assert.strictEqual(serverLib.isSyntheticExecutionErrorChunk(browserErrText, { hasTurnUsage: true }), true);
    assert.strictEqual(serverLib.isExactSyntheticErrorChunk(quotaErrText), true, '应精确识别 1.5.2 quota_errors 合成块');
    {
      const dir = tempDir('p1r2-thought-synth');
      const ws = tempDir('p1r2-thought-ws');
      let synthPayload = quotaErrText;
      let promptCount = 0;
      const acpSynth = {
        policyBySession: new Map(),
        onNotification: null,
        start: async () => {},
        discover: async () => ({ groups: new Map(), raw: [] }),
        cwdFor: async () => ws,
        resolveModel: async (m) => m,
        status: () => ({ running: true, ready: true }),
        notify: () => {},
        request: async (method, params) => {
          if (method === 'session/new') return { sessionId: 'sid-synth-1', models: { currentModelId: 'claude-sonnet-4-6', availableModels: [] } };
          if (method === 'session/close') return {};
          if (method === 'session/prompt') {
            promptCount += 1;
            acpSynth.onNotification({
              method: 'session/update',
              params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Planning browser check...' } } },
            });
            acpSynth.onNotification({
              method: 'session/update',
              params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: synthPayload } } },
            });
            return { stopReason: 'end_turn', usage: { inputTokens: 120, outputTokens: 15, thoughtTokens: 15, totalTokens: 135 } };
          }
          return {};
        },
      };
      const gw = serverLib.createGateway({
        acp: acpSynth,
        limiter: createLimiter({ limit: 0, maxQueue: 8, queueTimeoutMs: 5000 }),
        getConfig: () => ({ ...configLib.DEFAULTS, source: path.join(dir, 'config.json'), bridgeTools: false, rateLimitMaxRetries: 2, rateLimitRetryBaseMs: 50 }),
        log: () => {},
      });
      const port = await gw.listen([0]);
      try {
        const rawQuota = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, prompt_cache_key: 'synth-q', input: [{ role: 'user', content: 'test quota after thought' }] }),
        }).then((r) => r.text());
        assert.strictEqual(promptCount, 1, 'QUOTA_EXHAUSTED 合成块严禁触发 429 内层重试');
        assert.ok(rawQuota.includes('event: response.failed'), `前置思考后的配额耗尽合成块必须发出 response.failed，实际: ${rawQuota.slice(0, 320)}`);
        assert.ok(rawQuota.includes('QUOTA_EXHAUSTED'), '错误码应标为 QUOTA_EXHAUSTED');
        assert.ok(!rawQuota.includes('event: response.completed'), '严禁当成正常已完成回复');

        synthPayload = browserErrText;
        const rawBrowser = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, prompt_cache_key: 'synth-b', input: [{ role: 'user', content: 'test browser mcp error after thought' }] }),
        }).then((r) => r.text());
        assert.ok(rawBrowser.includes('event: response.failed'), `前置思考后的 browser_subagent 合成块必须发出 response.failed，实际: ${rawBrowser.slice(0, 320)}`);
        assert.ok(!rawBrowser.includes('event: response.completed'), '严禁把 chrome-devtools-mcp 启动失败合成块当成正常答案完成');
      } finally {
        gw.close();
      }
    }
  });

  await suite('0.25.2 默认适配（向下兼容 0.24.0+）：manifest、display_name、Bash 10s 契约与 contextCards（单环无闪烁）', async () => {
    assert.strictEqual(manifest.version, '2.6.7');
    assert.strictEqual(manifest.engines && manifest.engines.piDesktop, '>=0.24.0');
    assert.ok(manifest.permissions.includes('ui.contextCards'));
    assert.ok(!manifest.permissions.includes('renderer.extension'), 'v2.5.2 不再挂载输入框第二圆环，不应申请 renderer.extension 权限');
    assert.strictEqual(manifest.renderer, undefined);
    assert.strictEqual(manifest.rendererActions, undefined);
    assert.strictEqual(manifest.rendererCallMethods, undefined);
    assert.deepStrictEqual(manifest.contributes.agentExtensions, ['agent/budget-status-252.mjs']);
    assert.ok(fs.existsSync(path.join(root, 'agent/budget-status-252.mjs')));
    assert.ok(!fs.existsSync(path.join(root, 'agent/budget-status-251.mjs')), '已下线的旧扩展入口 251 不应残留');
    assert.ok(!fs.existsSync(path.join(root, 'agent/budget-status-250.mjs')), '已下线的旧扩展入口 250 不应残留');
    assert.ok(!fs.existsSync(path.join(root, 'renderer/context-meter.mjs')), '已下线的输入框插件圆环不应残留');
    assert.strictEqual(manifest.contributes.views[0].scope, 'global');
    const card = manifest.contributes.contextCards[0];
    assert.strictEqual(card.id, 'antigravity-acp-status');
    assert.strictEqual(card.onAction, 'open_config');
    assert.ok(card.title && card.title.en && card.title['zh-CN']);

    const rt = new AcpRuntime({
      getConfig: () => ({ ...configLib.DEFAULTS, virtualModels: true, exposeVariantModels: true }),
      log: () => {},
    });
    rt.catalog = {
      raw: [],
      groups: new Map([
        ['gemini-3.1-pro', {
          base: 'gemini-3.1-pro',
          displayName: 'Gemini 3.1 Pro (High)',
          names: ['Gemini 3.1 Pro (High)'],
          levels: new Map([['high', 'gemini-3.1-pro-high']]),
          defaultId: 'gemini-3.1-pro-high',
        }],
      ]),
      byId: new Map(),
    };
    rt.discover = async () => rt.catalog;
    const listed = await rt.modelsForApi();
    const baseEntry = listed.find((m) => m.id === 'gemini-3.1-pro');
    const variantEntry = listed.find((m) => m.id === 'gemini-3.1-pro-high');
    assert.strictEqual(baseEntry.display_name, 'Gemini 3.1 Pro');
    assert.strictEqual(variantEntry.display_name, 'gemini-3.1-pro-high');

    const sigText = bridgeLib.summarizeToolSignatures(bridgeLib.projectTools([
      { type: 'function', function: { name: 'Bash', parameters: { type: 'object', required: ['command'], properties: { command: { type: 'string' }, timeout: { type: 'number' } } } } },
    ]));
    assert.ok(sigText.includes('超 10 秒可自动转后台') && sigText.includes('严禁轮询 BashList/BashOutput') && !sigText.includes('TaskWait'));
    const sigLegacy = bridgeLib.summarizeToolSignatures(bridgeLib.projectTools([
      { type: 'function', function: { name: 'Bash', parameters: { type: 'object', required: ['command'], properties: { command: { type: 'string' }, timeout: { type: 'number' } } } } },
      { type: 'function', function: { name: 'TaskWait', parameters: { type: 'object', properties: { timeoutSeconds: { type: 'number' } } } } },
    ]));
    assert.ok(sigLegacy.includes('超 10 秒可自动转后台') && sigLegacy.includes('TaskWait'));

    const mainMod = require(path.join(root, 'main.js'));
    assert.strictEqual(typeof mainMod.onContextCardItems, 'function');
    assert.strictEqual(typeof mainMod.onContextCardAction, 'function');
    assert.strictEqual(mainMod.onRendererCall, undefined);
    assert.deepStrictEqual(mainMod.onContextCardItems({ id: 'other-card', sessionId: 's1', locale: 'zh-CN' }), []);
    const zhRows = mainMod.onContextCardItems({ id: 'antigravity-acp-status', sessionId: 's1', locale: 'zh-CN' });
    const enRows = mainMod.onContextCardItems({ id: 'antigravity-acp-status', sessionId: 's1', locale: 'en' });
    assert.ok(Array.isArray(zhRows) && zhRows.length >= 1);
    assert.ok(Array.isArray(enRows) && enRows.length >= 1);

    // 真实 gateway 实例回归：防止调用不存在的 gateway.port() 及 rt.installed/acpSt.ready 字段错配导致运行时浮卡静默失败或误报未安装
    const prevCfg = mainMod._internals.config;
    const prevAcp = mainMod._internals.acp;
    const prevGw = mainMod._internals.gateway;
    const prevGeminiHome = process.env.GEMINI_HOME;
    const tmpGeminiHome = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-card-auth-'));
    const tmpAuthDir = path.join(tmpGeminiHome, 'antigravity-acp');
    fs.mkdirSync(tmpAuthDir, { recursive: true });
    fs.writeFileSync(path.join(tmpAuthDir, 'settings.json'), '{"ok":true}', 'utf8');
    fs.writeFileSync(path.join(tmpAuthDir, 'acp_token.json'), '{"project_id":"demo"}', 'utf8');
    process.env.GEMINI_HOME = tmpGeminiHome;
    const fakeAcp = { ready: true, status: () => ({ running: true, pid: 1234, models: 3, agent: { version: '1.5.2' } }) };
    const realGw = serverLib.createGateway({
      acp: fakeAcp,
      limiter: { stats: () => ({ limit: 0, active: 0, queued: 0 }) },
      getConfig: () => ({ ...configLib.DEFAULTS, port: 0, bind: '127.0.0.1' }),
      log: () => {},
    });
    const boundPort = await realGw.listen([0]);
    try {
      mainMod._internals.setConfig({ ...configLib.DEFAULTS, port: boundPort, bin: process.execPath });
      mainMod._internals.setAcp(fakeAcp);
      mainMod._internals.setGateway(realGw);
      mainMod._internals.setContextMeter({
        peekSession: (sid) => (sid === 's-live' ? {
          modelId: 'gemini-4-neon',
          budget: { tokens: 38000, limit: 224000, autoCompactAt: 201600 },
          upstream: { used: 41000, size: 1048576 },
        } : null),
      });
      const liveZh = mainMod.onContextCardItems({ id: 'antigravity-acp-status', sessionId: 's-live', locale: 'zh-CN' });
      const liveEn = mainMod.onContextCardItems({ id: 'antigravity-acp-status', sessionId: 's-live', locale: 'en' });
      const gwRowZh = liveZh.find((r) => r.id === 'gateway');
      assert.ok(gwRowZh && gwRowZh.title.includes(`:${boundPort}`) && gwRowZh.detail.includes('运行时就绪') && gwRowZh.status === 'completed');
      assert.ok(liveZh.some((r) => r.id === 'pi-budget' && r.detail.includes('201,600') && r.detail.includes('gemini-4-neon')));
      assert.ok(liveZh.some((r) => r.id === 'acp-upstream' && r.detail.includes('41,000') && r.detail.includes('1,048,576')));
      assert.ok(liveEn.some((r) => r.id === 'pi-budget' && r.detail.includes('Auto-compact at')));
      // 其他会话严格隔离，不串显示 s-live 的水位
      const otherSession = mainMod.onContextCardItems({ id: 'antigravity-acp-status', sessionId: 's-other', locale: 'zh-CN' });
      assert.ok(!otherSession.some((r) => r.id === 'pi-budget' || r.id === 'acp-upstream'));
      for (const row of [...zhRows, ...enRows, ...liveZh, ...liveEn, ...otherSession]) {
        assert.ok(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(row.id));
        assert.ok(typeof row.title === 'string' && row.title.trim().length > 0 && Buffer.byteLength(row.title, 'utf8') <= 256);
        if ('detail' in row) assert.ok(typeof row.detail === 'string' && Buffer.byteLength(row.detail, 'utf8') <= 1024);
        if ('status' in row) assert.ok(['running', 'completed', 'failed', 'idle'].includes(row.status));
        if ('onSelect' in row) assert.ok(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(row.onSelect));
      }
      // v2.5.2: runtimeStatus({ skipDirBytes: true }) 跳过热路径同步 dirSize，默认调用仍保留 dirBytes
      assert.strictEqual(mainMod._internals.runtimeStatus({ skipDirBytes: true }).dirBytes, undefined);
      assert.strictEqual(typeof mainMod._internals.runtimeStatus().dirBytes, 'number');

      // v2.5.2 方案 A: usageFor 终态实测水位标准 usage 下发契约
      const wmTerm = serverLib.usageFor('hi', 'ok', '', { observation: { used: 42000, size: 1048576 }, usageHasTools: true }, { terminal: true });
      assert.strictEqual(wmTerm.usage_status, 'watermark_terminal');
      assert.strictEqual(wmTerm.estimated, false);
      assert.strictEqual(wmTerm.prompt_tokens, 42000);
      assert.strictEqual(wmTerm.completion_tokens, 0);
      assert.strictEqual(wmTerm.total_tokens, 42000);
      // 压缩跨代携带（hasInjectedCarryover）终态允许刷新标准 usage，避免宿主原生圆环冻结或消失
      const wmCarryover = serverLib.usageFor('hi', 'ok', '', { observation: { used: 42000 }, hasInjectedCarryover: true }, { terminal: true });
      assert.strictEqual(wmCarryover.usage_status, 'watermark_terminal');
      assert.strictEqual(wmCarryover.prompt_tokens, 42000);
      assert.strictEqual(wmCarryover.completion_tokens, 0);
      assert.strictEqual(wmCarryover.total_tokens, 42000);
      const measuredCarryover = serverLib.usageFor('hi', 'ok', '', {
        usagePromptCount: 1,
        hasInjectedCarryover: true,
        turnUsage: { inputTokens: 10000, cachedReadTokens: 30000, cachedWriteTokens: 0, outputTokens: 2000, thoughtTokens: 500, totalTokens: 42000 },
        usageWatermark: 42000,
      }, { terminal: true });
      assert.strictEqual(measuredCarryover.usage_status, 'measured');
      assert.strictEqual(measuredCarryover.prompt_tokens, 40000);
      assert.strictEqual(measuredCarryover.completion_tokens, 2000);
      assert.strictEqual(measuredCarryover.total_tokens, 42000);
      // 非终态 / 摘要旁路 / 取消 / 无可归属实测水位均保持 unavailable
      assert.strictEqual(serverLib.usageFor('hi', 'ok', '', { observation: { used: 42000 }, hasInjectedCarryover: true }).usage_status, 'unavailable');
      assert.strictEqual(serverLib.usageFor('hi', 'ok', '', { observation: { used: 42000 } }).usage_status, 'unavailable');
      assert.strictEqual(serverLib.usageFor('hi', 'ok', '', { observation: { used: 42000 }, isSummarize: true }, { terminal: true }).usage_status, 'unavailable');
      assert.strictEqual(serverLib.usageFor('hi', 'ok', '', { observation: { used: 42000 }, task: { cancelled: true } }, { terminal: true }).usage_status, 'unavailable');
      assert.strictEqual(serverLib.usageFor('hi', 'ok', '', { observation: { used: null }, usageWatermark: 42000 }, { terminal: true }).usage_status, 'unavailable');
      assert.strictEqual(serverLib.usageFor('hi', 'ok', '', { observation: { used: 0 }, usageWatermark: 42000 }, { terminal: true }).usage_status, 'unavailable');
    } finally {
      await realGw.close();
      mainMod._internals.setContextMeter(null);
      mainMod._internals.setGateway(prevGw);
      mainMod._internals.setAcp(prevAcp);
      mainMod._internals.setConfig(prevCfg);
      if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = prevGeminiHome;
      fs.rmSync(tmpGeminiHome, { recursive: true, force: true });
    }
  });

  await suite('v2.5.3: 桥接与 Responses 透传 max_tokens 截断信号 + Write 超长分段写入契约', async () => {
    const sigWithWrite = bridgeLib.summarizeToolSignatures(bridgeLib.projectTools([
      { type: 'function', function: { name: 'Write', parameters: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } } } },
    ]));
    assert.ok(sigWithWrite.includes('pi-bridge_Write') && sigWithWrite.includes('PUT >$:') && sigWithWrite.includes('口头宣告'));
    assert.ok(configLib.BUILTIN_BRIDGE_GUIDANCE.includes('严禁仅口头预告'));

    let nextStopReason = 'max_tokens';
    let serial = 0;
    const fakeAcp = {
      ready: true,
      policyBySession: new Map(),
      start: async () => {},
      discover: async () => {},
      cwdFor: async () => os.tmpdir(),
      resolveModel: (x) => x,
      status: () => ({ running: true, ready: true }),
      notify: () => {},
      request: async (method, params) => {
        if (method === 'session/new') return { sessionId: `s-trunc-${++serial}` };
        if (method === 'session/load') return {};
        if (method === 'session/prompt') {
          fakeAcp.onNotification({
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'usage_update', used: 54321, size: 1048576 } },
          });
          fakeAcp.onNotification({
            method: 'session/update',
            params: { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '我现在把完整内容写入文件。' } } },
          });
          return { stopReason: nextStopReason };
        }
        return {};
      },
    };
    const tmpCfgDir = tempDir('v253-stop-reason');
    const cfg = {
      ...configLib.DEFAULTS,
      port: 0,
      bind: '127.0.0.1',
      defaultModel: 'gemini-4-neon',
      bridgeTools: true,
      promptTimeoutMs: 20000,
      promptIdleTimeoutMs: 20000,
      source: path.join(tmpCfgDir, 'config.json'),
    };
    const gw = serverLib.createGateway({
      acp: fakeAcp,
      limiter: { run: (f) => f(), stats: () => ({ limit: 0, active: 0, queued: 0 }) },
      getConfig: () => cfg,
      log: () => {},
    });
    const port = await gw.listen([0]);
    const parseSse = (raw) => raw.split(/\r?\n/)
      .filter((line) => line.startsWith('data: ') && line.slice(6).trim() !== '[DONE]')
      .map((line) => JSON.parse(line.slice(6)));
    const writeTools = [{ type: 'function', name: 'Write', parameters: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } } }];
    const chatTools = [{ type: 'function', function: { name: 'Write', parameters: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } } } }];
    try {
      // 1) Bridged Responses stream: max_tokens -> response.incomplete + max_output_tokens
      nextStopReason = 'max_tokens';
      const r1 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-neon', stream: true, input: 'write big doc', tools: writeTools, prompt_cache_key: 'trunc-resp-1' }),
      });
      const ev1 = parseSse(await r1.text());
      const incEv = ev1.find((e) => e.type === 'response.incomplete');
      assert.ok(incEv, 'bridged Responses max_tokens must emit response.incomplete');
      assert.strictEqual(ev1.some((e) => e.type === 'response.completed'), false);
      assert.strictEqual(incEv.response.status, 'incomplete');
      assert.deepStrictEqual(incEv.response.incomplete_details, { reason: 'max_output_tokens' });
      assert.strictEqual(incEv.response.output[0].status, 'incomplete');
      assert.strictEqual(incEv.response.usage.input_tokens, 54321);

      // 2) Bridged Chat stream: max_tokens -> finish_reason: 'length'
      nextStopReason = 'max_tokens';
      const r2 = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-neon', stream: true, messages: [{ role: 'user', content: 'write big doc chat' }], tools: chatTools }),
      });
      const ev2 = parseSse(await r2.text());
      const fin2 = ev2.find((c) => c.choices && c.choices[0] && c.choices[0].finish_reason);
      assert.ok(fin2);
      assert.strictEqual(fin2.choices[0].finish_reason, 'length');

      // 3) Non-bridged Responses stream & non-stream: max_tokens -> incomplete + max_output_tokens
      nextStopReason = 'max_tokens';
      const r3 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-neon', stream: true, input: 'plain stream trunc', prompt_cache_key: 'trunc-plain-1' }),
      });
      const ev3 = parseSse(await r3.text());
      const inc3 = ev3.find((e) => e.type === 'response.incomplete');
      assert.ok(inc3 && inc3.response.status === 'incomplete');
      assert.deepStrictEqual(inc3.response.incomplete_details, { reason: 'max_output_tokens' });

      const r4 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-neon', stream: false, input: 'plain sync trunc', prompt_cache_key: 'trunc-plain-2' }),
      }).then((r) => r.json());
      assert.strictEqual(r4.status, 'incomplete');
      assert.deepStrictEqual(r4.incomplete_details, { reason: 'max_output_tokens' });

      // 4) Normal end_turn stays completed / stop
      nextStopReason = 'end_turn';
      const r5 = await fetch(`http://127.0.0.1:${port}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-neon', stream: true, input: 'normal done', tools: writeTools, prompt_cache_key: 'trunc-resp-ok' }),
      });
      const ev5 = parseSse(await r5.text());
      const comp5 = ev5.find((e) => e.type === 'response.completed');
      assert.ok(comp5 && comp5.response.status === 'completed');
      assert.strictEqual(comp5.response.incomplete_details, undefined);
    } finally {
      await gw.close();
      fs.rmSync(tmpCfgDir, { recursive: true, force: true });
    }
  });

  await suite('v2.6.0: Antigravity CLI (agy.exe 1.5.32) 单进程启动、eagerMcpServers、默认路径回退、压缩归一化与上下文过滤', async () => {
    const crypto = require('node:crypto');
    const { isLegacyRuntimeBin, spawnArgsFor } = require(path.join(root, 'lib/core.js'));
    const contextLib = require(path.join(root, 'lib/context.js'));
    const pluginMain = require(path.join(root, 'main.js'));

    // 1. isLegacyRuntimeBin & spawnArgsFor
    assert.strictEqual(isLegacyRuntimeBin('C:\\rt\\agy.exe'), false);
    assert.strictEqual(isLegacyRuntimeBin('C:\\rt\\antigravity.exe'), false);
    assert.strictEqual(isLegacyRuntimeBin(''), false);
    assert.strictEqual(isLegacyRuntimeBin('C:\\rt\\agy_acp_server.exe'), true);
    assert.strictEqual(isLegacyRuntimeBin('/opt/bin/agy_acp_server'), true);
    assert.deepStrictEqual(spawnArgsFor('C:\\rt\\agy.exe'), ['acp']);
    assert.deepStrictEqual(spawnArgsFor('C:\\rt\\agy_acp_server.exe'), []);

    // 2. sessionParams: agy.exe 注入 eagerMcpServers；旧版 agy_acp_server.exe 不注入
    const tmpWs = tempDir('v260-ws');
    const mcpList = [{ type: 'http', name: 'pi-bridge', url: 'http://127.0.0.1:9999/mcp', headers: [] }];
    const acpCli = new AcpRuntime({
      getConfig: () => ({ bin: 'C:\\rt\\agy.exe', mcpMaxOutputBytes: 262144 }),
      log: () => {},
    });
    acpCli.agentCapabilities = { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } };
    const pCli = await acpCli.sessionParams(tmpWs, mcpList);
    assert.deepStrictEqual(pCli._meta, { antigravity: { mcpMaxOutputBytes: 262144, eagerMcpServers: ['pi-bridge'] } });
    const wCli = await acpCli.workers();
    assert.strictEqual(wCli.singleProcess, true);
    assert.strictEqual(wCli.count, 0);

    const acpLegacy = new AcpRuntime({
      getConfig: () => ({ bin: 'C:\\rt\\agy_acp_server.exe', mcpMaxOutputBytes: 262144 }),
      log: () => {},
    });
    acpLegacy.agentCapabilities = { _meta: { antigravity: { tier: true, systemPrompt: { append: true } } } };
    const pLegacy = await acpLegacy.sessionParams(tmpWs, mcpList);
    assert.deepStrictEqual(pLegacy._meta, { antigravity: { mcpMaxOutputBytes: 262144 } });

    // 3. defaultBin: 优先 agy.exe，无新包时回退旧版 agy_acp_server.exe
    const binRoot = tempDir('v260-defaultbin');
    const rtDir = path.join(binRoot, 'runtime');
    fs.mkdirSync(rtDir, { recursive: true });
    assert.strictEqual(path.basename(configLib.defaultBin({ dataPath: binRoot, packageRoot: binRoot })), 'agy.exe');
    fs.writeFileSync(path.join(rtDir, 'agy_acp_server.exe'), 'LEGACY');
    assert.strictEqual(path.basename(configLib.defaultBin({ dataPath: binRoot, packageRoot: binRoot })), 'agy_acp_server.exe');
    fs.writeFileSync(path.join(rtDir, 'agy.exe'), 'NEW_CLI');
    assert.strictEqual(path.basename(configLib.defaultBin({ dataPath: binRoot, packageRoot: binRoot })), 'agy.exe');

    // 4. normalizeExtractedRuntime: 将 GitHub zip 解压出的 antigravity.exe（含子目录）归一化为 agy.exe
    const normDir1 = tempDir('v260-norm1');
    fs.writeFileSync(path.join(normDir1, 'antigravity.exe'), 'CLI_BINARY_TOP');
    const normPath1 = pluginMain._internals.normalizeExtractedRuntime(normDir1);
    assert.strictEqual(path.basename(normPath1), 'agy.exe');
    assert.strictEqual(fs.readFileSync(path.join(normDir1, 'agy.exe'), 'utf8'), 'CLI_BINARY_TOP');

    const normDir2 = tempDir('v260-norm2');
    fs.mkdirSync(path.join(normDir2, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(normDir2, 'nested', 'antigravity.exe'), 'CLI_BINARY_SUB');
    const normPath2 = pluginMain._internals.normalizeExtractedRuntime(normDir2);
    assert.strictEqual(path.basename(normPath2), 'agy.exe');
    assert.strictEqual(fs.readFileSync(path.join(normDir2, 'agy.exe'), 'utf8'), 'CLI_BINARY_SUB');

    // 5. sha256File 流式摘要校验
    const hashFile = path.join(normDir1, 'sample.bin');
    fs.writeFileSync(hashFile, 'antigravity-cli-1.5.32');
    const expectedHash = crypto.createHash('sha256').update('antigravity-cli-1.5.32').digest('hex').toUpperCase();
    assert.strictEqual(await pluginMain._internals.sha256File(hashFile), expectedHash);

    // 6. filterSummaryFiles 过滤 antigravity-acp 与 antigravity-cli 内部元数据路径
    const rawSummary = `<read-files>
D:\\proj\\src\\app.ts
C:\\Users\\u\\.gemini\\antigravity-acp\\brain\\abc\\task.md
C:\\Users\\u\\.gemini\\antigravity-cli\\brain\\xyz\\plan.md
C:\\Users\\u\\.gemini\\antigravity-cli\\mcp\\pi-bridge\\Read.json
</read-files>`;
    const filtered = contextLib.filterSummaryFiles(rawSummary);
    assert.ok(filtered.includes('D:\\proj\\src\\app.ts'));
    assert.ok(!filtered.includes('antigravity-acp'));
    assert.ok(!filtered.includes('antigravity-cli'));
    assert.ok(filtered.includes('已过滤或去重 3 项'));

    // 7. 1.5.32 官方 20 模型目录（含 Gemini 4 Neon/Hydrogen/Carbon、Orchestrator、Claude 5.5）分组解析
    const acp20 = new AcpRuntime({ getConfig: () => ({ ...configLib.DEFAULTS, virtualModels: true }), log: () => {} });
    acp20.ingestModels([
      { modelId: 'gemini-4-neon-minimal', name: 'Gemini 4 Neon (Minimal)' },
      { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
      { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
      { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
      { modelId: 'gemini-4-neon-extra_high', name: 'Gemini 4 Neon (Extra High)' },
      { modelId: 'gemini-4-hydrogen-minimal', name: 'Gemini 4 Hydrogen (Minimal)' },
      { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
      { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
      { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
      { modelId: 'gemini-pro-orchestrator-neon', name: 'Gemini Pro Orchestrator (Neon)' },
      { modelId: 'claude-sonnet-5-5-thinking', name: 'Claude Sonnet 5.5 (Thinking)' },
      { modelId: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { modelId: 'claude-opus-5-5-thinking', name: 'Claude Opus 5.5 (Thinking)' },
    ]);
    assert.strictEqual(await acp20.resolveModel('gemini-4-neon', 'xhigh'), 'gemini-4-neon-extra_high');
    assert.strictEqual(await acp20.resolveModel('gemini-4-neon', 'minimal'), 'gemini-4-neon-minimal');
    assert.strictEqual(await acp20.resolveModel('gemini-4-carbon', 'high'), 'gemini-4-carbon-high');
    assert.strictEqual(await acp20.resolveModel('claude-sonnet-5-5-thinking', 'high'), 'claude-sonnet-5-5-thinking');
    assert.strictEqual(await acp20.resolveModel('claude-sonnet-5-5'), 'claude-sonnet-5-5');
    assert.strictEqual(await acp20.resolveModel('gemini-pro-orchestrator-neon'), 'gemini-pro-orchestrator-neon');
    const exported20 = await acp20.modelsForApi();
    const neonModel = exported20.find((m) => m.id === 'gemini-4-neon');
    assert.ok(neonModel && neonModel.thinkingLevels.includes('xhigh') && neonModel.thinkingLevels.includes('minimal'));
    const sonnetThinking = exported20.find((m) => m.id === 'claude-sonnet-5-5-thinking');
    assert.ok(sonnetThinking && sonnetThinking.thinkingProtocol === 'adaptive');

    fs.rmSync(tmpWs, { recursive: true, force: true });
    fs.rmSync(binRoot, { recursive: true, force: true });
    fs.rmSync(normDir1, { recursive: true, force: true });
    fs.rmSync(normDir2, { recursive: true, force: true });
  });

  const failed = results.filter((r) => !r.ok);
  console.log(`\n结果: ${results.length - failed.length}/${results.length} 通过`);
  if (failed.length > 0) process.exit(1);
}

main();
