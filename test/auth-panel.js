'use strict';

/**
 * 离线面板行为回归：认证/配额相关 UI 状态机。
 *
 * 做法：用 node:vm + 最小 DOM 假对象真正执行 renderer/config.html 内联 <script>（不是文本匹配），
 *      只驱动认证与配额事件：DOMContentLoaded(init) / refreshAuth / loginGoogle / logoutGoogle。
 * 不联网、不启动进程、不读写真实配置或用户数据；假 bridge 只记录被调用的通道。
 *
 * 直接运行：node test/auth-panel.js
 *   无全局 node 时：$env:ELECTRON_RUN_AS_NODE=1; & "C:\Program Files\PI-Desktop\PI-Desktop.exe" test\auth-panel.js
 * 复用入口：await require('./auth-panel.js')(root)   // root = 插件根目录
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const AUTH_STATUS = 'auth:status';
const AUTH_LOGIN = 'auth:login';
const AUTH_LOGOUT = 'auth:logout';
const QUOTA = 'usage:quota';

const statusLoggedIn = () => ({ ok: true, loggedIn: true, store: 'system-keychain', account: 'user@example.com' });
const statusLoggedOut = () => ({ ok: true, loggedIn: false, store: 'system-keychain' });
const quotaOk = () => ({ ok: true, groups: [{ name: 'g', buckets: [{ name: 'b', remaining_fraction: 0.5 }] }] });

/** 从 config.html 里取出定义 refreshAuth 的那段内联脚本。 */
function extractPanelScript(html) {
  const blocks = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
  const picked = blocks.filter((b) => b.includes('function refreshAuth'));
  assert.strictEqual(picked.length, 1, 'renderer/config.html 应恰有一段定义 refreshAuth 的内联脚本');
  return picked[0];
}

/** 只从真实标签里取被测代码会读的属性（style.display / disabled / tagName / class）。 */
function realAttrs(html, id) {
  const m = new RegExp('<([a-zA-Z0-9]+)([^>]*\\bid="' + id + '"[^>]*)>').exec(html);
  if (!m) return {};
  const style = {};
  const styleAttr = /style="([^"]*)"/.exec(m[2]);
  if (styleAttr) {
    styleAttr[1].split(';').forEach((decl) => {
      const i = decl.indexOf(':');
      if (i > 0) style[decl.slice(0, i).trim()] = decl.slice(i + 1).trim();
    });
  }
  const cls = /class="([^"]*)"/.exec(m[2]);
  return { tagName: m[1].toUpperCase(), className: cls ? cls[1] : '', disabled: /\bdisabled\b/.test(m[2]), style };
}

function makeEl(id, attrs = {}) {
  const text = { content: '' };
  const markup = { html: '' };
  const el = {
    id,
    tagName: attrs.tagName || 'DIV',
    className: attrs.className || '',
    value: '',
    // 贴近真实 DOM：写 textContent 清空 innerHTML，反之亦然
    get textContent() { return text.content; },
    set textContent(value) { text.content = String(value); markup.html = ''; },
    get innerHTML() { return markup.html; },
    set innerHTML(value) { markup.html = String(value); text.content = ''; },
    disabled: attrs.disabled === true,
    style: Object.assign({}, attrs.style),
    dataset: {},
    children: [],
    listeners: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
    removeEventListener() {},
    dispatchEvent() {},
    appendChild(child) { el.children.push(child); return child; },
    append(child) { el.children.push(child); return child; },
    insertBefore(child) { el.children.push(child); return child; },
    removeChild(child) { const i = el.children.indexOf(child); if (i >= 0) el.children.splice(i, 1); return child; },
    replaceChildren() {},
    remove() {},
    contains: () => false,
    focus() {},
    blur() {},
    setAttribute(k, v) { el[k] = v; },
    getAttribute(k) { return el[k] === undefined ? null : el[k]; },
    querySelector: () => makeEl('query'),
    querySelectorAll: () => [],
  };
  return el;
}

/** 建一个面板实例：真脚本 + 假 DOM + 假 bridge。 */
function createPanel(root, opts = {}) {
  const html = fs.readFileSync(path.join(root, 'renderer/config.html'), 'utf8');
  const code = extractPanelScript(html);
  const els = new Map();
  const docListeners = {};
  const winListeners = {};
  const timers = [];
  const calls = [];
  const scriptBridge = opts.bridge; // 场景自定义响应；通道调用一律先记进 calls
  const bridgeImpl = {
    invoke: async (channel, payload) => {
      calls.push({ channel, payload });
      if (scriptBridge) return scriptBridge.invoke(channel, payload);
      return channel === QUOTA ? quotaOk() : {};
    },
  };

  const doc = {
    readyState: 'loading', // 面板脚本走 DOMContentLoaded 分支
    visibilityState: 'visible',
    addEventListener(type, fn) { (docListeners[type] = docListeners[type] || []).push(fn); },
    removeEventListener() {},
    getElementById(id) { if (!els.has(id)) els.set(id, makeEl(id, realAttrs(html, id))); return els.get(id); },
    createElement(tag) { return makeEl('', { tagName: String(tag).toUpperCase() }); },
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  const sandbox = {
    document: doc,
    navigator: { clipboard: { writeText: async () => {} } },
    console: { log() {}, warn() {}, error() {} },
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    removeEventListener() {},
    confirm: (message) => (opts.confirm ? opts.confirm(message) : true),
  };
  sandbox.window = sandbox; // 面板脚本混用 window.xxx 与裸全局
  sandbox.pluginBridge = bridgeImpl; // call() → getBridge() 依赖它
  try {
    vm.createContext(sandbox);
    new vm.Script(code, { filename: 'renderer/config.html<script>' }).runInContext(sandbox);
  } catch (error) {
    throw new Error('面板脚本执行失败（DOM 假对象可能缺能力）：' + error.message);
  }
  // 面板事件处理若卡住（例如缺少 bridge、定时器未被驱动）应报错而不是静默退出
  const waitFor = (promise) => {
    let timer;
    return Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('面板事件处理超时：脚本可能卡在未被驱动的定时器上')), 4000); }),
    ]).finally(() => clearTimeout(timer));
  };

  const panel = {
    calls, timers,
    bridge: bridgeImpl,
    el: (id) => doc.getElementById(id),
    channels: (ch) => calls.filter((c) => c.channel === ch),
    windowListeners: winListeners,
    async fireDocument(type) { await waitFor(Promise.all((docListeners[type] || []).map((fn) => fn({ type })))); },
    async click(id) {
      const el = doc.getElementById(id);
      await waitFor(Promise.all((el.listeners.click || []).map((fn) => fn({ type: 'click', target: el }))));
    },
    /** 排空微任务；runTimers=true 时同时执行面板安排的 setTimeout（重试逻辑）。 */
    async settle({ runTimers = false } = {}) {
      for (let i = 0; i < 8; i += 1) {
        await new Promise((resolve) => setImmediate(resolve));
        if (runTimers && timers.length > 0) {
          const batch = timers.splice(0, timers.length);
          for (const fn of batch) await fn();
        }
      }
    },
  };
  return panel;
}

async function mountPanel(root, opts = {}) {
  const panel = createPanel(root, opts);
  await panel.fireDocument('DOMContentLoaded'); // 走 init()
  await panel.settle();
  return panel;
}

const claimsLoggedIn = (p) => /已登录/.test(String(p.el('authStatusText').innerHTML)) || /已授权|已登录/.test(String(p.el('authBadge').textContent));
const claimsLoggedOut = (p) => /未登录/.test(String(p.el('authStatusText').innerHTML)) || /未登录/.test(String(p.el('authBadge').textContent));

function loggedInBridge(extra = {}) {
  const state = Object.assign({ loggedIn: true }, extra);
  return {
    invoke: async (channel) => {
      if (channel === AUTH_STATUS) return state.loggedIn ? statusLoggedIn() : statusLoggedOut();
      if (channel === AUTH_LOGIN) return state.login ? state.login() : { ok: false, error: '用户取消授权' };
      if (channel === AUTH_LOGOUT) { state.loggedIn = false; return { ok: true }; }
      if (channel === QUOTA) return quotaOk();
      return {};
    },
  };
}

async function run(root = path.resolve(__dirname, '..')) {
  let passed = 0;
  const check = async (name, fn) => {
    try { await fn(); }
    catch (error) { throw new Error(`${name}：${error.message}`, { cause: error }); }
    passed++;
    if (require.main === module) console.log('  PASS  ' + name);
  };

  await check('未登录：退出/配额禁用，不主动查配额', async () => {
    const p = await mountPanel(root, { bridge: { invoke: async (channel) => (channel === AUTH_STATUS ? statusLoggedOut() : channel === QUOTA ? quotaOk() : {}) } });
    assert.strictEqual(p.el('logoutGoogle').disabled, true, '未登录时退出按钮应禁用');
    assert.strictEqual(p.el('refreshQuota').disabled, true, '未登录时配额按钮应禁用');
    assert.strictEqual(p.el('loginGoogle').disabled, false, '未登录时登录按钮应可用');
    assert.strictEqual(p.channels(QUOTA).length, 0, '未登录不应查询配额');
    assert.ok(!claimsLoggedIn(p), '未登录不应显示已登录');
  });

  await check('已登录(system-keychain)：退出/配额启用，自动查一次配额', async () => {
    const p = await mountPanel(root, { bridge: loggedInBridge() });
    assert.strictEqual(p.el('logoutGoogle').disabled, false, '已登录应启用退出');
    assert.strictEqual(p.el('refreshQuota').disabled, false, '已登录应启用配额');
    assert.strictEqual(p.channels(QUOTA).length, 1, '已登录应自动查询一次配额');
    assert.strictEqual(p.channels(QUOTA)[0].payload && p.channels(QUOTA)[0].payload.force, false, '自动查询应非强制');
    assert.ok(claimsLoggedIn(p), '已登录应反映在状态区');
  });

  await check('auth:status 抛错：不误报登录状态，禁用退出/配额', async () => {
    let broken = false;
    const p = await mountPanel(root, {
      bridge: {
        invoke: async (channel) => {
          if (channel === AUTH_STATUS) { if (broken) throw new Error('bridge down'); return statusLoggedIn(); }
          return channel === QUOTA ? quotaOk() : {};
        },
      },
    });
    assert.ok(claimsLoggedIn(p), '前置条件：初始为已登录');
    broken = true;
    await p.click('refreshAuth');
    await p.settle({ runTimers: true }); // 首次失败会安排一次重试
    assert.ok(!claimsLoggedIn(p), '失败后不应残留“已登录”');
    assert.ok(!claimsLoggedOut(p), '失败后不应误报“未登录”');
    assert.strictEqual(p.el('logoutGoogle').disabled, true, '检测失败应禁用退出');
    assert.strictEqual(p.el('refreshQuota').disabled, true, '检测失败应禁用配额');
  });

  await check('legacy-file：禁用退出/配额，且不查配额', async () => {
    const p = await mountPanel(root, {
      bridge: { invoke: async (channel) => (channel === AUTH_STATUS ? { ok: true, loggedIn: true, store: 'legacy-file', legacyExists: true } : channel === QUOTA ? quotaOk() : {}) },
    });
    assert.strictEqual(p.el('logoutGoogle').disabled, true, '旧版凭据应禁用退出');
    assert.strictEqual(p.el('refreshQuota').disabled, true, '旧版凭据应禁用配额');
    assert.strictEqual(p.channels(QUOTA).length, 0, '旧版凭据不应查询官方配额');
  });

  await check('未登录时 auth:login 失败/取消：不查配额', async () => {
    const cases = [
      ['返回 ok:false', () => ({ ok: false, error: '用户取消授权' })],
      ['抛错', () => { throw new Error('login aborted'); }],
    ];
    for (const [label, login] of cases) {
      const p = await mountPanel(root, {
        bridge: { invoke: async (channel) => (channel === AUTH_STATUS ? statusLoggedOut() : channel === AUTH_LOGIN ? login() : channel === QUOTA ? quotaOk() : {}) },
      });
      await p.click('loginGoogle');
      await p.settle();
      assert.strictEqual(p.channels(QUOTA).length, 0, label + '：未登录不应查询配额');
      assert.strictEqual(p.el('refreshQuota').disabled, true, label + '：配额按钮应保持禁用');
      assert.ok(!claimsLoggedIn(p), label + '：不应误报已登录');
    }
  });

  await check('auth:login 成功后恢复状态，且只查一次配额', async () => {
    let loggedIn = false;
    const p = await mountPanel(root, {
      bridge: {
        invoke: async (channel) => {
          if (channel === AUTH_STATUS) return loggedIn ? statusLoggedIn() : statusLoggedOut();
          if (channel === AUTH_LOGIN) { loggedIn = true; return { ok: true, loggedIn: true, store: 'system-keychain', account: 'user@example.com' }; }
          return channel === QUOTA ? quotaOk() : {};
        },
      },
    });
    await p.click('loginGoogle');
    await p.settle();
    assert.ok(claimsLoggedIn(p), '登录成功后应显示已登录');
    assert.strictEqual(p.el('logoutGoogle').disabled, false, '登录成功后应启用退出');
    assert.strictEqual(p.el('refreshQuota').disabled, false, '登录成功后应启用配额');
    assert.strictEqual(p.channels(QUOTA).length, 1, '登录成功后应恰好查询一次配额');
  });

  await check('已登录时点 loginGoogle 不应隐式退出登录', async () => {
    const p = await mountPanel(root, { bridge: loggedInBridge() });
    await p.click('loginGoogle');
    await p.settle();
    assert.strictEqual(p.channels(AUTH_LOGOUT).length, 0, '未确认时不得调用 auth:logout');
    assert.strictEqual(p.el('logoutGoogle').disabled, false, '取消后应保持已登录状态');
  });

  await check('显式点 logoutGoogle 需 confirm：取消则不退出', async () => {
    const p = await mountPanel(root, { bridge: loggedInBridge(), confirm: () => false });
    await p.click('logoutGoogle');
    await p.settle();
    assert.strictEqual(p.channels(AUTH_LOGOUT).length, 0, 'confirm 取消时不得调用 auth:logout');
  });

  await check('确认退出：调用 auth:logout 并清除配额区', async () => {
    const p = await mountPanel(root, { bridge: loggedInBridge(), confirm: () => true });
    await p.settle();
    assert.strictEqual(p.el('quotaBox').style.display, 'block', '前置条件：已登录时配额区可见');
    await p.click('logoutGoogle');
    await p.settle();
    assert.strictEqual(p.channels(AUTH_LOGOUT).length, 1, '确认后应调用一次 auth:logout');
    assert.strictEqual(p.el('quotaBox').style.display, 'none', '退出后应清除配额区');
  });

  await check('主动退出再登录：切换账号和配额', async () => {
    let account = 'a@example.invalid';
    const p = await mountPanel(root, {
      confirm: () => true,
      bridge: { invoke: async channel => {
        if (channel === AUTH_STATUS) return account ? { ...statusLoggedIn(), account } : statusLoggedOut();
        if (channel === AUTH_LOGOUT) { account = ''; return statusLoggedOut(); }
        if (channel === AUTH_LOGIN) { account = 'b@example.invalid'; return { ...statusLoggedIn(), account }; }
        if (channel === QUOTA) return { ok: true, groups: [], text: 'quota:' + account };
        return {};
      } },
    });
    assert.strictEqual(p.el('quotaContent').textContent, 'quota:a@example.invalid');
    await p.click('logoutGoogle');
    await p.settle();
    assert.strictEqual(p.el('quotaContent').textContent, '');
    assert.strictEqual(p.channels(AUTH_LOGIN).length, 0);
    await p.click('loginGoogle');
    await p.settle();
    assert.match(p.el('authStatusText').innerHTML, /b@example\.invalid/);
    assert.strictEqual(p.el('quotaContent').textContent, 'quota:b@example.invalid');
    assert.strictEqual(p.channels(QUOTA).length, 2);
  });

  await check('退出后到达的延迟配额响应不回显', async () => {
    let loggedIn = true;
    const pending = [];
    const p = await mountPanel(root, {
      bridge: {
        invoke: async (channel) => {
          if (channel === AUTH_STATUS) return loggedIn ? statusLoggedIn() : statusLoggedOut();
          if (channel === AUTH_LOGOUT) { loggedIn = false; return { ok: true }; }
          if (channel === QUOTA) return new Promise((resolve) => pending.push(resolve));
          return {};
        },
      },
      confirm: () => true,
    });
    assert.ok(p.channels(QUOTA).length >= 1, '前置条件：已发出配额查询');
    await p.click('logoutGoogle');
    await p.settle();
    assert.strictEqual(p.el('quotaBox').style.display, 'none', '退出后配额区应保持隐藏');
    pending.forEach((resolve) => resolve(quotaOk())); // 迟到的配额响应
    await p.settle();
    assert.strictEqual(p.el('quotaBox').style.display, 'none', '退出后到达的配额响应不应回显');
  });
  return passed;
}

module.exports = run;
if (require.main === module) run(process.argv[2]).then(
  count => console.log(`PASS auth-panel (${count})`),
  error => { console.error(error); process.exitCode = 1; },
);
