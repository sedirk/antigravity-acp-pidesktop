'use strict';

// 用假进程驱动真实面板通道，不加载插件服务、不调用本机 CLI，也不访问用户凭据。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createRequire } = require('node:module');
const { compileFunction } = require('node:vm');

async function run(root = path.resolve(__dirname, '..')) {
  const filename = path.join(root, 'main.js');
  const load = createRequire(filename);
  const { applyToEnv, resolveProxy } = load('./lib/proxy');
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || os.tmpdir(), 'agy-auth-'));
  const bin = path.join(dir, 'agy.exe');
  const url = 'http://127.0.0.1:10808';
  const env = Object.freeze({ GEMINI_HOME: dir, HTTP_PROXY: 'old', https_proxy: 'old', All_Proxy: 'old', No_Proxy: '*' });
  try {
    for (const mode of ['manual', 'auto', 'direct']) {
      const { url: proxy } = resolveProxy({ proxyMode: mode, proxy: url }, { enabled: true, server: '127.0.0.1:10808' });
      const child = applyToEnv(env, proxy);
      assert.equal(child.GEMINI_HOME, dir);
      assert.equal(child.All_Proxy, undefined);
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
        assert.equal(child[key], mode === 'direct' ? undefined : url);
      }
      if (mode !== 'direct') {
        assert.equal(child.No_Proxy, undefined);
        assert.equal(child.NO_PROXY, '127.0.0.1,localhost,::1');
        assert.equal(child.no_proxy, child.NO_PROXY);
      }
    }
    fs.writeFileSync(bin, '');
    const calls = [];
    const sensitive = 'mock-oauth-secret';
    const account = 'test@example.invalid';
    const signedIn = `Signed in as ${account} (Google)`;
    let status = 1, login = 0, logout = 0, usage = 0, restarts = 0;
    let quota = JSON.stringify({ command: { data: { groups: [{ name: 'test' }] } } });
    let defer, release;
    function record(file, args, opts) {
      assert.equal(file, bin);
      assert.equal(opts.cwd, dir);
      assert.equal(opts.env.HTTPS_PROXY, url);
      assert.equal(opts.env.GEMINI_HOME, dir);
      assert.equal(opts.env.All_Proxy, undefined);
      calls.push(args.join(' '));
      return calls.at(-1);
    }
    const cp = {
      spawn(file, args, opts) {
        assert.equal(record(file, args, opts), 'login');
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
        queueMicrotask(() => { child.stderr.emit('data', sensitive); child.emit('exit', login); });
        return child;
      },
      execFile(file, args, opts, callback) {
        const cmd = record(file, args, opts);
        const code = { 'login --status': status, logout, 'usage --json': usage }[cmd];
        assert.notEqual(code, undefined);
        const err = code ? Object.assign(new Error(sensitive), { code, killed: code === 'TIMEOUT' }) : null;
        const text = cmd === 'usage --json' ? quota : signedIn;
        const reply = () => callback(err, err ? '' : text, err ? sensitive : '');
        if (cmd === defer) { defer = null; release = reply; } else queueMicrotask(reply);
      },
    };
    const mod = {};
    const init = compileFunction(fs.readFileSync(filename, 'utf8'), ['module', 'require', '__dirname', 'process'], { filename });
    init(mod, id => id === 'node:child_process' ? cp : load(id), root, { env });
    const { onPanelInvoke: call, _internals: api } = mod.exports;
    api.setConfig({ bin, proxyMode: 'manual', proxy: url });
    api.setAcp({ restart() { restarts++; }, async start() {}, async discover() {} });
    const check = () => call('auth:status', { force: true });
    const query = () => call('usage:quota', { force: true });
    assert.equal((await check()).loggedIn, false);
    assert.equal((await call('auth:login')).ok, false, '退出码 0 但状态仍为未登录');
    assert.equal(restarts, 0);
    login = 1;
    const cancelled = await call('auth:login');
    assert.equal(cancelled.ok, false);
    assert.doesNotMatch(cancelled.error, new RegExp(sensitive));
    login = 0;
    for (status of [2, 'TIMEOUT']) await assert.rejects(check(), e => !e.message.includes(sensitive));
    status = 0;
    const success = await call('auth:login');
    assert.equal(success.ok && success.loggedIn, true);
    assert.equal(success.account, account);
    assert.equal(restarts, 1);
    const count = calls.length;
    assert.equal((await call('auth:status')).account, account);
    assert.equal(calls.length, count);
    assert.equal((await call('auth:login')).ok, true);
    assert.deepEqual(calls.slice(count), ['login', 'login --status'], '重登不允许隐式退出或使用非官方参数');
    status = 2;
    await assert.rejects(check(), /login --status/);
    status = 1;
    assert.equal((await call('auth:status')).loggedIn, false, '检测失败后不能重新使用旧的登录状态');
    status = 0;
    assert.equal((await check()).loggedIn, true);
    assert.equal((await call('auth:logout')).ok, false, '退出后仍为已登录时不能提示成功');
    assert.equal((await query()).groups[0].name, 'test');
    usage = 1;
    const failed = await query();
    assert.equal(failed.ok, false);
    assert.doesNotMatch(failed.error, new RegExp(sensitive));
    usage = 0;
    defer = 'usage --json';
    const oldUsage = query();
    const releaseUsage = release;
    defer = 'login --status';
    const oldAuth = check();
    logout = 1;
    assert.equal((await call('auth:logout')).ok, false);
    logout = 0; status = 1;
    const result = await call('auth:logout');
    assert.equal(result.ok, true);
    assert.equal(result.loggedIn, false);
    releaseUsage(); release();
    await Promise.all([oldAuth, oldUsage]);
    assert.equal(api.authStatus().loggedIn, false, '迟到结果不能覆盖退出状态');
    quota = sensitive;
    const malformed = await call('usage:quota');
    assert.equal(malformed.ok, false, '不能返回退出前的配额');
    assert.doesNotMatch(malformed.error, new RegExp(sensitive));
    const before = calls.length;
    api.setConfig({ bin: path.join(dir, 'missing.exe') });
    assert.equal((await check()).binExists, false);
    for (const cmd of ['auth:login', 'auth:logout', 'usage:quota']) assert.equal((await call(cmd)).ok, false);
    const legacy = path.join(dir, 'agy_acp_server.exe');
    fs.writeFileSync(legacy, '');
    api.setConfig({ bin: legacy });
    assert.equal((await check()).store, 'legacy-file');
    let persist = false;
    api.setAcp({ ready: true, child: {}, async discover() {}, async request(method, params) {
      assert.equal(method, 'authenticate');
      assert.equal(params.method_id, 'oauth-personal');
      if (!persist) return;
      const home = path.join(dir, 'antigravity-acp');
      fs.mkdirSync(home);
      fs.writeFileSync(path.join(home, 'settings.json'), '{}');
      fs.writeFileSync(path.join(home, 'acp_token.json'), '{"project_id":"fake-project"}');
    } });
    assert.equal((await call('auth:login')).ok, false);
    persist = true;
    assert.equal((await call('auth:login')).projectId, 'fake-project');
    assert.equal((await call('auth:logout')).unsupported, true);
    assert.equal((await query()).unsupported, true);
    assert.equal(calls.length, before);
    api.setConfig({ bin, proxyMode: 'manual', proxy: url });
    const migrated = await check();
    assert.equal(migrated.legacyExists, true);
    assert.equal(migrated.loggedIn, false, '旧版凭据不代表 CLI 已登录');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

module.exports = run;
if (require.main === module) run(process.argv[2]).then(() => console.log('PASS auth-cli'), e => { console.error(e); process.exitCode = 1; });
