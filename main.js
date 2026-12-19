'use strict';

/**
 * PI-Desktop 插件入口：Antigravity ACP → OpenAI 兼容本地网关。
 *
 * 边界：本插件只跟本机官方 Antigravity CLI（agy.exe acp，兼容旧版 agy_acp_server.exe）用 stdio 通信，
 * 不读取、不转发、不保存任何 Google 凭据；凭据由官方二进制独立保管。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn, execFileSync } = require('node:child_process');

const configLib = require('./lib/config');
const proxyLib = require('./lib/proxy');
const { AcpRuntime, createLimiter, killTree, isLegacyRuntimeBin } = require('./lib/core');
const { createGateway } = require('./lib/server');
const { meterService } = require('./lib/meter-service');
const { onMeterChange, validId } = require('./lib/meter-store');
const { DEFAULT_TTL_MS } = require('./lib/observations');

const SERVICE_ID = 'antigravity-acp-gateway';
const COMMANDS = {
  config: 'antigravity.config',
  login: 'antigravity.login',
  logout: 'antigravity.logout',
  quota: 'antigravity.quota',
  status: 'antigravity.status',
  models: 'antigravity.models',
  install: 'antigravity.install-runtime',
  cleanup: 'antigravity.cleanup-runtime',
};

const RUNTIME = {
  version: '1.5.32',
  binName: 'agy.exe',
  url: 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.32/agy_cli_windows_x64.zip',
  sha256: 'CFEAB00C4EEA88FB5FBB96E5C74BF8C55AABE5059833376B2E35DECDFEBA4570',
  archiveBytes: 104903416,
  fallbackUrl: 'https://storage.googleapis.com/antigravity-public/antigravity-cli/1.5.32-6473668667244544/windows-x64/cli_windows_x64.exe',
  fallbackSha256: 'BF14C83056131BBB96E0C33CE2596483664CFE94CD3702744F1644F41280902A',
  fallbackBytes: 310732544,
  extractedNames: ['agy.exe', 'antigravity.exe', 'cli_windows_x64.exe'],
  files: ['agy.exe'],
};

const KNOWN_RUNTIME_EXE_BYTES = Object.freeze({
  81437336: '1.3.0',
  58314376: '1.5.0',
  58368800: '1.5.2',
  310732544: '1.5.32',
});
let pi = null;
let packageRoot = __dirname;
let dataPath = '';
let config = null;
let acp = null;
let limiter = null;
let gateway = null;
let contextMeter = null;
let cardHints = null;
const modelChanged = event => contextMeter?.modelChanged(event);
let log = () => {};
let resolvedProxy = { url: '', source: 'none', note: '尚未解析' };
let proxyAt = 0;
// auto 模式必须现读注册表：VPN/代理软件往往比 PI-Desktop 起得晚，开机那一刻的「系统代理未启用」
// 不能定死一辈子，否则运行时会一直按直连走，所有联网调用都是 Internal error。
const PROXY_TTL_MS = 5000;

/** 解析当前生效的代理：auto 跟随系统代理，manual 用面板值，direct 直连。 */
function refreshProxy({ force = true } = {}) {
  const now = Date.now();
  const first = !proxyAt;
  if (!force && proxyAt && now - proxyAt < PROXY_TTL_MS) return resolvedProxy;
  const next = proxyLib.resolveProxy(config || {});
  const changed = next.url !== resolvedProxy.url || next.source !== resolvedProxy.source;
  resolvedProxy = next;
  proxyAt = now;
  if (force || changed || first) {
    const shown = next.url || '直连';
    log(`代理：${shown}（${next.source}：${next.note}）`);
  }
  return resolvedProxy;
}

/** 下载/安装状态，供面板轮询；install 本身是后台任务，不阻塞面板调用。 */
let installState = { phase: 'idle', received: 0, total: RUNTIME.archiveBytes, startedAt: 0, error: '', bytes: 0 };

function setInstall(patch) {
  installState = { ...installState, ...patch };
  if (patch.phase) log(`runtime: ${patch.phase}${patch.error ? ` — ${patch.error}` : ''}`);
}

const INSTALL_BUSY = new Set(['downloading', 'verifying', 'extracting']);
let runtimeSwapping = false;

function writeLogLine(message) {
  const line = `[${new Date().toISOString()}] ${message}`;
  try { console.log(`[antigravity-acp] ${message}`); } catch { /* ignore */ }
  if (!dataPath) return;
  try {
    fs.mkdirSync(dataPath, { recursive: true });
    fs.appendFileSync(path.join(dataPath, 'gateway.log'), `${line}\n`, 'utf8');
  } catch { /* ignore */ }
}

function ctx() {
  return { packageRoot, dataPath };
}

/**
 * 当前 PI-Desktop 项目目录：面板「工作目录」留空时用它当运行时的会话工作区。
 * 宿主没打开项目、或 API 不可用时返回空串，由 AcpRuntime.cwdFor 兜底用户主目录。
 */
async function workspaceCwd() {
  try {
    if (!pi || !pi.workspace || typeof pi.workspace.get !== 'function') return '';
    const info = await pi.workspace.get();
    const value = (info && info.workspace && info.workspace.path)
      || (info && typeof info.path === 'string' ? info.path : '');
    return typeof value === 'string' ? value : '';
  } catch (error) {
    writeLogLine(`读取 PI-Desktop 项目目录失败：${String(error && error.message).slice(0, 160)}`);
    return '';
  }
}

async function workspaceAdditionalDirs() {
  try {
    if (!pi || !pi.workspace || typeof pi.workspace.get !== 'function') return [];
    const info = await pi.workspace.get();
    const candidates = [
      ...(Array.isArray(info && info.additionalDirectories) ? info.additionalDirectories : []),
      ...(Array.isArray(info && info.additionalRoots) ? info.additionalRoots : []),
      ...(Array.isArray(info && info.folders) ? info.folders : []),
      ...(Array.isArray(info && info.roots) ? info.roots : []),
      ...(Array.isArray(info && info.workspace && info.workspace.folders) ? info.workspace.folders : []),
    ];
    return candidates
      .map((item) => (typeof item === 'string' ? item : (item && typeof item.path === 'string' ? item.path : '')))
      .filter(Boolean);
  } catch {
    return [];
  }
}
function reloadConfig() {
  config = configLib.loadConfig(ctx());
  for (const warning of config.warnings) log(`config: ${warning}`);
  return config;
}

async function toast(message, level = 'info') {
  try {
    if (pi && pi.ui && typeof pi.ui.showToast === 'function') await pi.ui.showToast(message, level);
  } catch { /* ignore */ }
}

function buildLimiter() {
  return createLimiter({
    limit: config.concurrency,
    maxQueue: config.maxQueue,
    queueTimeoutMs: config.queueTimeoutMs,
    log,
  });
}

/**
 * 清理插件自己留下的孤儿运行时。
 * 旧版本只用 child.kill()，Windows 下不会级联，于是 agy.exe / agy_acp_server.exe 与
 * localharness_external.exe 会残留；它们共享同一账号的并发额度，导致请求偶发超时。
 * 只处理「可执行文件在本插件 runtime 目录下、且父进程已不存在」的进程。
 */
function listRuntimeServers() {
  if (process.platform !== 'win32') return [];
  const script = "Get-CimInstance Win32_Process -Filter \"Name='agy.exe' OR Name='agy_acp_server.exe'\" | Select-Object ProcessId,ParentProcessId,ExecutablePath | ConvertTo-Json -Compress";
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      windowsHide: true, timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'],
    }).toString().trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function reapOrphans(targetDir = runtimeDir()) {
  if (process.platform !== 'win32') return 0;
  const rawDir = String(targetDir || '').trim();
  if (!rawDir) return 0;
  const dirPrefix = (path.resolve(rawDir) + path.sep).toLowerCase();
  const mine = acp && acp.child ? acp.child.pid : 0;
  let killed = 0;
  for (const item of listRuntimeServers()) {
    const exe = String(item.ExecutablePath || '').toLowerCase();
    if (!exe.startsWith(dirPrefix)) continue;
    const pid = Number(item.ProcessId);
    if (!pid || pid === mine) continue;
    if (pidAlive(Number(item.ParentProcessId))) continue;
    killTree(pid);
    killed += 1;
  }
  if (killed > 0) log(`已清理 ${killed} 个残留运行时进程（父进程已退出的孤儿）`);
  return killed;
}

async function startService({ log: providedLog } = {}) {
  if (typeof providedLog === 'function') log = (message) => { providedLog(message); writeLogLine(message); };
  reloadConfig();
  refreshProxy();
  reapOrphans();
  limiter = buildLimiter();
  acp = new AcpRuntime({ getConfig: () => config, getProxy: (opts) => refreshProxy({ force: Boolean(opts && opts.force) }).url, getCwd: workspaceCwd, getAdditionalDirs: workspaceAdditionalDirs, log });
  gateway = createGateway({ acp, limiter, getConfig: () => config, log });
  const base = config.port;
  const port = await gateway.listen([base, base + 1, base + 2, base + 3]);
  // Optional, local-only display. A failed private channel never stops the model gateway.
  try { contextMeter = meterService(gateway, () => pi.session.getActive()); } catch { contextMeter = null; }
  void cardHints?.gatewayChanged();
  // 预热：先完成 ACP 握手与模型发现，避免第一条对话撞上运行时初始化的 10–20 秒
  const warming = acp;
  warming.start()
    .then(() => acp === warming && warming.discover().catch(() => {}))
    .catch((error) => log(`预热失败：${String(error.message).slice(0, 160)}`))
    .finally(() => { if (acp === warming) void cardHints?.gatewayChanged(); });
  log(`服务已启动 · 配置 ${config.source} · 并发上限 ${config.concurrency > 0 ? config.concurrency : '不限'}`);
  return { port };
}

function stopService() {
  contextMeter?.close(); contextMeter = null;
  if (gateway) gateway.close();
  if (acp) acp.kill();
  gateway = null;
  acp = null;
  limiter = null;
  void cardHints?.gatewayChanged();
}

async function restartService() {
  stopService();
  return startService();
}

// ---------------------------------------------------------------- 运行时安装

function runtimeDir() {
  return path.join(dataPath || packageRoot, 'runtime');
}

function dirSize(dir) {
  let total = 0;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      total += entry.isDirectory() ? dirSize(full) : fs.statSync(full).size;
    } catch { /* ignore */ }
  }
  return total;
}

function run(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: options.timeout || 30 * 60 * 1000, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout, stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

/** 流式计算文件 SHA-256（大文件不占整块堆内存）。 */
function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', () => resolve(hash.digest('hex').toUpperCase()));
  });
}

/** 用 curl 下载并轮询文件大小，进度写进 installState。 */
async function download(destPath, url = RUNTIME.url, expectedBytes = RUNTIME.archiveBytes) {
  const partial = `${destPath}.part`;
  try { if (fs.existsSync(partial)) fs.unlinkSync(partial); } catch { /* ignore */ }
  const args = ['-L', '--fail', '--connect-timeout', '20', '--retry', '2', '-o', partial, url];
  const proxyUrl = resolvedProxy.url;
  if (proxyUrl) args.unshift('--proxy', proxyUrl);
  setInstall({ phase: 'downloading', received: 0, total: expectedBytes, startedAt: Date.now(), error: '' });
  log(`下载运行时：${url}${resolvedProxy.url ? `（代理 ${resolvedProxy.url}）` : '（直连）'}`);

  const child = spawn('curl.exe', args, { windowsHide: true });
  const timer = setInterval(() => {
    try {
      const size = fs.statSync(partial).size;
      setInstall({ received: size });
    } catch { /* 还没建文件 */ }
  }, 500);

  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`curl 退出码 ${code}`))));
    });
  } finally {
    clearInterval(timer);
  }
  const size = fs.statSync(partial).size;
  setInstall({ received: size, total: size });
  if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
  fs.renameSync(partial, destPath);
  return size;
}

function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** 将解压产物中的 antigravity.exe / cli_windows_x64.exe 归一化为 stageDir/agy.exe。 */
function normalizeExtractedRuntime(stageDir) {
  const target = path.join(stageDir, RUNTIME.binName);
  if (fs.existsSync(target) && fs.statSync(target).isFile() && fs.statSync(target).size > 0) {
    return target;
  }
  const candidates = [];
  for (const name of RUNTIME.extractedNames) {
    candidates.push(path.join(stageDir, name));
  }
  let entries = [];
  try { entries = fs.readdirSync(stageDir, { withFileTypes: true }); } catch { entries = []; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    for (const name of RUNTIME.extractedNames) {
      candidates.push(path.join(stageDir, entry.name, name));
    }
  }
  for (const candidate of candidates) {
    let st = null;
    try { st = fs.statSync(candidate); } catch { st = null; }
    if (!st || !st.isFile() || st.size <= 0) continue;
    if (path.resolve(candidate).toLowerCase() !== path.resolve(target).toLowerCase()) {
      fs.renameSync(candidate, target);
    }
    return target;
  }
  return target;
}

/**
 * 校验暂存目录后原子切换至正式 runtime 目录：
 * 1. 先在暂存目录校验全部核心文件并生成 runtime-meta.json，半残解压绝不触碰旧目录；
 * 2. 锁定 AcpRuntime 维护态并关闭网关/旧进程树，杜绝并发请求在切换窗口重新拉起旧二进制；
 * 3. 通过同盘目录重命名（dir → backup，stage → dir）完成原子替换，失败时自动回滚并恢复服务。
 */
async function swapStagedRuntime(stageDir, dir = runtimeDir(), options = {}) {
  for (const name of RUNTIME.files) {
    const candidate = path.join(stageDir, name);
    let st = null;
    try { st = fs.statSync(candidate); } catch { st = null; }
    if (!st || !st.isFile() || st.size <= 0) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw new Error(`解压后缺少有效的 ${name}`);
    }
  }
  const stagedBin = path.join(stageDir, RUNTIME.binName);
  const bytes = fs.statSync(stagedBin).size;
  fs.writeFileSync(path.join(stageDir, 'runtime-meta.json'), `${JSON.stringify({
    version: RUNTIME.version,
    sha256: options.sha256 || RUNTIME.sha256,
    exeBytes: bytes,
    runtimeKind: 'agy-cli',
    installedAt: new Date().toISOString(),
  }, null, 2)}\n`, 'utf8');

  const shouldReap = options.reap !== false;
  const renameFn = typeof options.renameSync === 'function' ? options.renameSync : fs.renameSync;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? Math.max(5, options.retryDelayMs) : 150;
  const hadService = Boolean(gateway || acp);
  const backupDir = `${dir}.bak-${process.pid}-${Date.now()}`;
  let movedLiveToBackup = false;
  let swapped = false;
  runtimeSwapping = true;
  try {
    if (acp) acp.enterMaintenance('正在升级官方 Antigravity CLI 运行时，请稍候…');
    stopService();
    if (shouldReap) reapOrphans(dir);

    const renameWithRetry = async (fromPath, toPath) => {
      let lastErr = null;
      for (let attempt = 0; attempt < 8; attempt++) {
        try {
          renameFn(fromPath, toPath);
          return;
        } catch (err) {
          lastErr = err;
          const code = err && err.code;
          if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw err;
          if (shouldReap) reapOrphans(dir);
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
      }
      throw lastErr;
    };

    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (fs.existsSync(dir)) {
      await renameWithRetry(dir, backupDir);
      movedLiveToBackup = true;
    }
    try {
      await renameWithRetry(stageDir, dir);
      swapped = true;
    } catch (swapErr) {
      if (movedLiveToBackup && !fs.existsSync(dir) && fs.existsSync(backupDir)) {
        try { fs.renameSync(backupDir, dir); } catch { /* ignore */ }
      }
      throw swapErr;
    }
    if (movedLiveToBackup && fs.existsSync(backupDir)) {
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    return { bin: path.join(dir, RUNTIME.binName), bytes };
  } finally {
    runtimeSwapping = false;
    if (!swapped && fs.existsSync(stageDir)) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    if (!swapped && hadService && (fs.existsSync(path.join(dir, RUNTIME.binName)) || fs.existsSync(path.join(dir, 'agy_acp_server.exe')))) {
      try { await startService(); } catch (err) { log(`升级回滚后恢复服务失败：${String(err && err.message).slice(0, 160)}`); }
    }
  }
}

/** 后台任务：下载（主源 GitHub ZIP，失败自动回退 Google GCS 直链）→ 校验 → 暂存 → 原子替换 → 写配置。 */
async function runInstall() {
  if (process.platform !== 'win32') throw new Error('自动安装目前只支持 Windows，请手动放置 agy.exe');
  const prevBin = config ? config.bin : configLib.defaultBin(ctx());
  const upgradedFromLegacy = Boolean(prevBin && isLegacyRuntimeBin(prevBin) && fs.existsSync(prevBin));
  const dir = runtimeDir();
  const baseDir = path.dirname(dir);
  fs.mkdirSync(baseDir, { recursive: true });
  const zip = path.join(baseDir, `agy-cli-${RUNTIME.version}.zip`);
  const stageDir = path.join(baseDir, `runtime-staging-${process.pid}-${Date.now()}`);
  fs.rmSync(stageDir, { recursive: true, force: true });
  fs.mkdirSync(stageDir, { recursive: true });

  let usedSha256 = RUNTIME.sha256;
  let primaryFailed = null;
  try {
    await download(zip, RUNTIME.url, RUNTIME.archiveBytes);
    setInstall({ phase: 'verifying' });
    const digest = await sha256File(zip);
    if (digest !== RUNTIME.sha256) {
      try { fs.unlinkSync(zip); } catch { /* ignore */ }
      throw new Error(`运行时校验失败：期望 ${RUNTIME.sha256.slice(0, 16)}…，实际 ${digest.slice(0, 16)}…`);
    }
    setInstall({ phase: 'extracting' });
    try {
      const expandCmd = `$ErrorActionPreference = 'Stop'; Expand-Archive -LiteralPath ${psQuote(zip)} -DestinationPath ${psQuote(stageDir)} -Force -ErrorAction Stop`;
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expandCmd]);
      normalizeExtractedRuntime(stageDir);
    } finally {
      try { fs.unlinkSync(zip); } catch { /* ignore */ }
    }
  } catch (err) {
    primaryFailed = err;
    try { fs.unlinkSync(zip); } catch { /* ignore */ }
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
    if (!RUNTIME.fallbackUrl) throw err;
    log(`主源下载失败（${String(err && err.message).slice(0, 140)}），自动切换至 Google 官方直链重试…`);
    fs.mkdirSync(stageDir, { recursive: true });
    const fallbackExe = path.join(stageDir, RUNTIME.binName);
    try {
      await download(fallbackExe, RUNTIME.fallbackUrl, RUNTIME.fallbackBytes);
      setInstall({ phase: 'verifying' });
      const digest = await sha256File(fallbackExe);
      if (digest !== RUNTIME.fallbackSha256) {
        throw new Error(`备用源校验失败：期望 ${RUNTIME.fallbackSha256.slice(0, 16)}…，实际 ${digest.slice(0, 16)}…`);
      }
      usedSha256 = RUNTIME.fallbackSha256;
    } catch (fallbackErr) {
      try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw new Error(`主源失败（${String(primaryFailed.message || primaryFailed).slice(0, 100)}）；备用源亦失败（${String(fallbackErr.message || fallbackErr).slice(0, 100)}）`);
    }
  }

  const { bin, bytes } = await swapStagedRuntime(stageDir, dir, { sha256: usedSha256 });
  const saved = configLib.savePanel(ctx(), { bin }, null);
  if (!saved.ok) {
    await restartService().catch(() => {});
    throw new Error(`运行时已下载，但写入配置失败：${(saved.errors || []).join('；')}`);
  }
  reloadConfig();
  refreshProxy();
  resetAuthCache();
  setInstall({ phase: 'done', bytes, bin });
  await restartService();
  const auth = await refreshCliAuthStatus({ force: true }).catch(() => authStatus());
  if (upgradedFromLegacy && !auth.loggedIn) {
    await toast(`Antigravity CLI v${RUNTIME.version} 已升级就绪（${Math.round(bytes / 1048576)} MB）。新版使用独立凭据存储，请在面板点击「登录 Google 账号」完成一次重新授权。`, 'warning');
  } else {
    await toast(`Antigravity CLI v${RUNTIME.version} 已就绪（${Math.round(bytes / 1048576)} MB，SHA256 已校验）`, 'info');
  }
}

function startInstall() {
  if (INSTALL_BUSY.has(installState.phase)) return { ok: true, started: false, phase: installState.phase };
  setInstall({ phase: 'downloading', received: 0, startedAt: Date.now(), error: '', bytes: 0 });
  runInstall().catch((error) => {
    setInstall({ phase: 'error', error: String(error.message || error).slice(0, 300) });
    void toast(`运行时安装失败：${String(error.message).slice(0, 200)}`, 'warning');
  });
  return { ok: true, started: true };
}

/** 删掉 runtime 目录，返回释放的字节数（卸载插件不会自动清理，需要这一步）。 */
function cleanupRuntime() {
  if (runtimeSwapping || INSTALL_BUSY.has(installState.phase)) {
    throw new Error('正在安装或升级运行时，请等待完成后再清理');
  }
  const dir = runtimeDir();
  const before = dirSize(dir);
  if (!fs.existsSync(dir)) return { ok: true, freedBytes: 0, dir };
  stopService();
  fs.rmSync(dir, { recursive: true, force: true });
  reloadConfig();
  refreshProxy();
  resetAuthCache();
  setInstall({ phase: 'idle', received: 0, bytes: 0, error: '' });
  log(`已清理运行时：释放 ${Math.round(before / 1048576)} MB`);
  return { ok: true, freedBytes: before, dir };
}

// ---------------------------------------------------------------- 认证、登出与官方配额

const CLI_AUTH_TTL_MS = 30000;
const QUOTA_TTL_MS = 60000;
let cliAuthCache = { bin: '', checkedAt: 0, loggedIn: false, account: '', detail: '', checked: false };
let cliAuthInflight = null;
let quotaCache = { bin: '', checkedAt: 0, data: null };
let quotaInflight = null;

function resetAuthCache() {
  cliAuthCache = { bin: '', checkedAt: 0, loggedIn: false, account: '', detail: '', checked: false };
  cliAuthInflight = null;
  resetQuotaCache();
}

function resetQuotaCache() {
  quotaCache = { bin: '', checkedAt: 0, data: null };
  quotaInflight = null;
}

function cliExecEnv() {
  const activeProxy = refreshProxy({ force: false });
  const env = proxyLib.applyToEnv(process.env, activeProxy.url);
  env.NO_COLOR = '1';
  return env;
}

// CLI 的原始输出可能包含 OAuth 链接。错误只报告操作和退出码，不回显到日志或面板。
function cliError(command, error) {
  if (error.killed) return new Error(`agy ${command} 超时，请重试`);
  const code = Number.isInteger(error.code) ? `退出码 ${error.code}` :
    (/^E[A-Z0-9_]+$/.test(error.code) ? error.code : '进程中断');
  return new Error(`agy ${command} 失败（${code}）`);
}

function execCli(bin, args, timeout) {
  const command = args.join(' ');
  return new Promise((resolve, reject) => {
    execFile(bin, args, {
      cwd: path.dirname(bin), env: cliExecEnv(), windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ stdout, stderr });
      // 只有 login --status 的正常退出码 1 表示未登录，无法启动或超时不是未登录。
      if (command === 'login --status' && error.code === 1 && !error.killed && !error.signal) return resolve(null);
      reject(cliError(command, error));
    });
  });
}

function parseCliAuthOutput(rawText) {
  const text = String(rawText || '').trim();
  const m = /Signed in as\s+([^\s(]+)(?:\s*\(([^)]+)\))?/i.exec(text);
  return {
    account: m && m[1] ? m[1].trim() : '',
    detail: m ? m[0].slice(0, 200) : 'Signed in',
  };
}

/** 检查旧版 agy_acp_server 的本地凭据文件（~/.gemini/antigravity-acp/settings.json 与 acp_token.json）。 */
function legacyAuthStatus({ includeProject = false } = {}) {
  const geminiHome = process.env.GEMINI_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.gemini');
  const dir = path.join(geminiHome, 'antigravity-acp');
  const settingsFile = path.join(dir, 'settings.json');
  const tokenFile = path.join(dir, 'acp_token.json');
  const hasSettings = fs.existsSync(settingsFile) && fs.statSync(settingsFile).size > 0;
  const hasToken = fs.existsSync(tokenFile) && fs.statSync(tokenFile).size > 0;
  let projectId = '';
  // 新版只需提示旧凭据存在，不读取旧版令牌文件。
  if (includeProject && hasToken) {
    try {
      const data = JSON.parse(fs.readFileSync(tokenFile, 'utf8'));
      if (data && data.project_id) projectId = String(data.project_id);
    } catch { /* ignore */ }
  }
  return {
    loggedIn: hasSettings && hasToken,
    hasSettings,
    hasToken,
    projectId,
    dir,
    store: 'legacy-file',
    checked: true,
  };
}

/** 异步查询 Antigravity CLI（agy.exe login --status）的真实凭据状态，带单飞与缓存。 */
async function refreshCliAuthStatus({ force = false } = {}) {
  const bin = config ? config.bin : configLib.defaultBin(ctx());
  if (isLegacyRuntimeBin(bin)) return legacyAuthStatus({ includeProject: true });
  const legacy = legacyAuthStatus();
  if (!bin || !fs.existsSync(bin)) {
    return {
      loggedIn: false,
      account: '',
      store: 'system-keychain',
      checked: true,
      binExists: false,
      legacyExists: legacy.loggedIn,
    };
  }
  const now = Date.now();
  if (!force && cliAuthCache.checked && cliAuthCache.bin === bin && now - cliAuthCache.checkedAt < CLI_AUTH_TTL_MS) {
    return {
      loggedIn: cliAuthCache.loggedIn,
      account: cliAuthCache.account,
      detail: cliAuthCache.detail,
      store: 'system-keychain',
      checked: true,
      binExists: true,
      legacyExists: legacy.loggedIn,
    };
  }
  if (cliAuthInflight && !force) return cliAuthInflight;
  const runProbe = execCli(bin, ['login', '--status'], 15000).then(output => {
    const loggedIn = output !== null;
    const { account, detail } = loggedIn
      ? parseCliAuthOutput(`${output.stdout || ''}\n${output.stderr || ''}`)
      : { account: '', detail: 'Signed out' };
    // 退出、换号或强制刷新后，旧请求仍可能结束，不能回写新账号的缓存。
    if (cliAuthInflight === runProbe) {
      if (!loggedIn || account !== cliAuthCache.account || bin !== cliAuthCache.bin) resetQuotaCache();
      cliAuthCache = { bin, checkedAt: Date.now(), loggedIn, account, detail, checked: true };
    }
    return { loggedIn, account, detail, store: 'system-keychain', checked: true, binExists: true, legacyExists: legacy.loggedIn };
  }, error => {
    if (cliAuthInflight === runProbe) resetAuthCache();
    throw error;
  }).finally(() => {
    if (cliAuthInflight === runProbe) cliAuthInflight = null;
  });
  cliAuthInflight = runProbe;
  return runProbe;
}

/** 同步读取当前认证快照（热路径零阻塞；agy.exe 首次未命中缓存时后台异步刷新）。 */
function authStatus() {
  const bin = config ? config.bin : configLib.defaultBin(ctx());
  if (isLegacyRuntimeBin(bin)) return legacyAuthStatus({ includeProject: true });
  const legacy = legacyAuthStatus();
  if (!bin || !fs.existsSync(bin)) {
    return {
      loggedIn: false,
      account: '',
      store: 'system-keychain',
      checked: true,
      binExists: false,
      legacyExists: legacy.loggedIn,
    };
  }
  const now = Date.now();
  if (cliAuthCache.checked && cliAuthCache.bin === bin) {
    if (now - cliAuthCache.checkedAt >= CLI_AUTH_TTL_MS && !cliAuthInflight) {
      void refreshCliAuthStatus({ force: false }).catch(() => {});
    }
    return {
      loggedIn: cliAuthCache.loggedIn,
      account: cliAuthCache.account,
      detail: cliAuthCache.detail,
      store: 'system-keychain',
      checked: true,
      binExists: true,
      legacyExists: legacy.loggedIn,
    };
  }
  if (!cliAuthInflight) {
    void refreshCliAuthStatus({ force: false }).catch(() => {});
  }
  const optimistic = Boolean(acp && acp.ready && (acp.tierInfo || (acp.discovery && acp.discovery.raw.length > 0)));
  return {
    loggedIn: optimistic,
    account: '',
    detail: '',
    store: 'system-keychain',
    checked: false,
    binExists: true,
    legacyExists: legacy.loggedIn,
  };
}

/**
 * 触发官方运行时进行 Google OAuth 交互式登录：
 * - 新版 Antigravity CLI（agy.exe）：调用 `agy.exe login`，自动调起浏览器并将凭据存入系统凭据库；
 * - 旧版 agy_acp_server.exe：通过 ACP 发送 `authenticate(method_id='oauth-personal')`。
 */
async function loginGoogle() {
  if (runtimeSwapping || INSTALL_BUSY.has(installState.phase)) {
    const msg = '正在安装或升级运行时，请等待完成后再登录';
    await toast(msg, 'warning');
    return { ok: false, error: msg };
  }
  const bin = config ? config.bin : configLib.defaultBin(ctx());
  if (!bin || !fs.existsSync(bin)) {
    const msg = '官方运行时尚未下载，请先在面板点击「下载官方运行时」';
    await toast(msg, 'warning');
    return { ok: false, error: msg };
  }
  if (!isLegacyRuntimeBin(bin)) {
    await toast('正在启动 Antigravity CLI 登录，如浏览器打开，请完成授权。', 'info');
    try {
      log('登录请求：执行 agy.exe login');
      await new Promise((resolve, reject) => {
        const child = spawn(bin, ['login'], {
          cwd: path.dirname(bin),
          env: cliExecEnv(),
          windowsHide: true,
          stdio: 'ignore',
        });
        const timer = setTimeout(() => {
          try { killTree(child.pid); } catch { /* ignore */ }
          reject(new Error('Google 登录超时（180 秒），请重试'));
        }, 180000);
        child.once('error', (err) => { clearTimeout(timer); reject(cliError('login', err)); });
        child.once('exit', (code) => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else reject(cliError('login', { code }));
        });
      });
      resetAuthCache();
      const auth = await refreshCliAuthStatus({ force: true });
      if (!auth.loggedIn) throw new Error('登录命令已结束，但 CLI 未确认登录。请在浏览器完成授权后刷新认证状态。');
      log('Antigravity CLI 已确认登录');
      if (acp) {
        try {
          acp.restart('Google OAuth 登录完成');
          acp.start().then(() => acp.discover({ force: true }).catch(() => {})).catch(() => {});
        } catch { /* ignore */ }
      }
      await toast('Antigravity CLI 已确认 Google 账号登录。', 'info');
      void cardHints?.gatewayChanged();
      return { ok: true, ...auth };
    } catch (error) {
      const errText = error && error.message ? error.message : String(error);
      log(`Antigravity CLI OAuth 授权失败或取消：${errText}`);
      await toast(`Google 登录未完成：${errText.slice(0, 160)}`, 'error');
      return { ok: false, error: errText };
    }
  }
  if (!acp) {
    const msg = 'ACP 运行时未初始化';
    await toast(msg, 'warning');
    return { ok: false, error: msg };
  }
  await toast('已向运行时发起登录请求，正在自动调起系统浏览器...', 'info');
  try {
    if (!acp.ready || !acp.child) {
      log('登录请求：拉起运行时子进程');
      await acp.start();
    }
    log('登录请求：发送 authenticate (oauth-personal)');
    await acp.request('authenticate', { method_id: 'oauth-personal' }, 180000);
    const auth = authStatus();
    if (!auth.loggedIn) throw new Error('旧版运行时尚未确认登录，请完成授权后刷新认证状态。');
    log(`Google OAuth 授权完成：loggedIn=${auth.loggedIn}`);
    await toast('Google 账号授权成功！凭据已保存，可直接在 PI-Desktop 中使用。', 'info');
    try { await acp.discover(); } catch { /* ignore */ }
    void cardHints?.gatewayChanged();
    return { ok: true, ...auth };
  } catch (error) {
    const errText = error && error.message ? error.message : String(error);
    log(`Google OAuth 授权失败或取消：${errText}`);
    await toast(`Google 登录未完成：${errText.slice(0, 160)}`, 'error');
    return { ok: false, error: errText };
  }
}

/** 退出 Google 账号并清除 Antigravity CLI 保存的系统凭据。 */
async function logoutGoogle() {
  if (runtimeSwapping || INSTALL_BUSY.has(installState.phase)) {
    const msg = '正在安装或升级运行时，请等待完成后再退出登录';
    await toast(msg, 'warning');
    return { ok: false, error: msg };
  }
  const bin = config ? config.bin : configLib.defaultBin(ctx());
  if (!bin || !fs.existsSync(bin)) {
    const msg = '官方运行时尚未安装';
    return { ok: false, error: msg };
  }
  if (isLegacyRuntimeBin(bin)) {
    const msg = '旧版 agy_acp_server.exe 不支持一键退出登录，请升级至 Antigravity CLI (agy.exe) 或手动清理 ~/.gemini/antigravity-acp/';
    await toast(msg, 'warning');
    return { ok: false, unsupported: true, error: msg };
  }
  try {
    log('登出请求：执行 agy.exe logout');
    await execCli(bin, ['logout'], 20000);
    resetAuthCache();
    if (acp) {
      try { acp.restart('用户退出登录'); } catch { /* ignore */ }
    }
    const auth = await refreshCliAuthStatus({ force: true });
    if (auth.loggedIn) throw new Error('CLI 仍显示已登录，请刷新认证状态后重试。');
    await toast('已退出 Google 账号并清除 Antigravity CLI 本地凭据。', 'info');
    void cardHints?.gatewayChanged();
    return { ok: true, ...auth };
  } catch (error) {
    const errText = error && error.message ? error.message : String(error);
    log(`Antigravity CLI 退出登录失败：${errText}`);
    await toast(`退出登录失败：${errText.slice(0, 160)}`, 'error');
    return { ok: false, error: errText };
  }
}

/** 通过 `agy.exe usage --json` 查询官方账号配额（5 小时 / 周额度与重置时间）。 */
async function fetchQuota({ force = false } = {}) {
  const bin = config ? config.bin : configLib.defaultBin(ctx());
  if (!bin || !fs.existsSync(bin)) {
    return { ok: false, error: '官方运行时尚未安装' };
  }
  if (isLegacyRuntimeBin(bin)) {
    return { ok: false, unsupported: true, error: '当前运行的是旧版 agy_acp_server.exe，升级至 Antigravity CLI (agy.exe) 后可查看官方配额' };
  }
  const now = Date.now();
  if (!force && quotaCache.data && quotaCache.bin === bin && now - quotaCache.checkedAt < QUOTA_TTL_MS) {
    return quotaCache.data;
  }
  if (quotaInflight && !force) return quotaInflight;
  const runUsage = execCli(bin, ['usage', '--json'], 25000).then(({ stdout }) => {
    let parsed;
    try { parsed = JSON.parse(String(stdout || '').trim()); }
    catch { return { ok: false, error: '解析配额响应失败：agy usage 未返回有效 JSON' }; }
    const data = parsed?.command?.data;
    if (!Array.isArray(data?.groups) && typeof parsed?.response !== 'string') {
      return { ok: false, error: 'agy usage 未返回配额信息，请检查登录状态' };
    }
    const result = {
      ok: true,
      checkedAt: Date.now(),
      description: typeof data?.description === 'string' ? data.description : '',
      groups: Array.isArray(data?.groups) ? data.groups : [],
      text: typeof parsed.response === 'string' ? parsed.response : '',
    };
    if (quotaInflight === runUsage) quotaCache = { bin, checkedAt: result.checkedAt, data: result };
    return result;
  }, error => {
    return { ok: false, error: error.message };
  }).finally(() => {
    if (quotaInflight === runUsage) quotaInflight = null;
  });
  quotaInflight = runUsage;
  return runUsage;
}

// ---------------------------------------------------------------- 命令

function registerCommands() {
  pi.commands.register({
    id: COMMANDS.login,
    title: 'Antigravity: 登录 Google 账号 (调起浏览器)',
    category: 'AI',
    keywords: ['antigravity', 'agy', 'google', 'login', '登录', 'auth', 'oauth'],
    run: async () => {
      await loginGoogle();
    },
  });

  pi.commands.register({
    id: COMMANDS.logout,
    title: 'Antigravity: 退出 Google 账号',
    category: 'AI',
    keywords: ['antigravity', 'agy', 'google', 'logout', '退出', '登出', 'auth'],
    run: async () => {
      await logoutGoogle();
    },
  });

  pi.commands.register({
    id: COMMANDS.quota,
    title: 'Antigravity: 查看账号配额 (agy usage)',
    category: 'AI',
    keywords: ['antigravity', 'agy', 'quota', 'usage', '配额', '额度'],
    run: async () => {
      const res = await fetchQuota({ force: true });
      if (!res || !res.ok) {
        await toast(`查询配额失败：${String((res && res.error) || '未知错误').slice(0, 200)}`, 'warning');
        return;
      }
      const lines = [];
      for (const group of res.groups || []) {
        lines.push(`【${group.name || '配额组'}】`);
        for (const b of group.buckets || []) {
          const pct = Number.isFinite(Number(b.remaining_fraction))
            ? `${Math.round(Number(b.remaining_fraction) * 100)}%`
            : '-';
          const reset = b.reset_time ? `（重置 ${b.reset_time}）` : '';
          lines.push(`  · ${b.name || b.window}: 剩余 ${pct}${reset}`);
        }
      }
      await toast(lines.length ? lines.join('\n') : (res.text || '暂无配额数据'), 'info');
    },
  });

  pi.commands.register({
    id: COMMANDS.config,
    title: 'Antigravity: 打开配置面板',
    category: 'AI',
    keywords: ['antigravity', 'agy', 'acp', '配置', 'config', '设置'],
    run: async () => {
      if (!pi.ui || typeof pi.ui.openPanel !== 'function') { await toast('当前宿主不支持面板', 'warning'); return; }
      await pi.ui.openPanel({ title: 'Antigravity ACP · 配置' });
    },
  });

  pi.commands.register({
    id: COMMANDS.status,
    title: 'Antigravity: 显示网关状态',
    category: 'AI',
    keywords: ['antigravity', 'agy', '状态', 'status'],
    run: async () => {
      if (!gateway) { await toast('网关未启动', 'warning'); return; }
      const status = gateway.status();
      const info = status.limiter || {};
      const activeProxy = refreshProxy({ force: false });
      await toast([
        `网关 http://127.0.0.1:${status.port}/v1`,
        `运行时 ${status.running ? '就绪' : '未启动'}${status.pid ? ` (pid ${status.pid})` : ''}`,
        `虚拟模型 ${status.models} 个`,
        `并发 ${info.limit > 0 ? `${info.limit}（进行 ${info.active}，排队 ${info.queued}）` : '不限'}`,
        `代理 ${activeProxy.url || '直连'}（${activeProxy.source}）`,
        status.lastRequest
          ? `最近一轮 ${status.lastRequest.ms} ms · 工具权限 ${status.lastRequest.policy} · 上下文 ${status.lastRequest.contextUsed}/${status.lastRequest.contextSize}`
          : '还没有请求记录',
      ].join('\n'), status.running ? 'info' : 'warning');
    },
  });

  pi.commands.register({
    id: COMMANDS.models,
    title: 'Antigravity: 显示可用模型',
    category: 'AI',
    keywords: ['antigravity', 'agy', '模型', 'models'],
    run: async () => {
      if (!acp) { await toast('服务未启动', 'warning'); return; }
      try {
        const models = await acp.modelsForApi();
        await toast(`可用模型（${models.length}）：\n${models.map((m) => m.id).join('\n')}`, 'info');
      } catch (error) {
        await toast(`获取模型失败：${String(error.message).slice(0, 200)}`, 'warning');
      }
    },
  });

  pi.commands.register({
    id: COMMANDS.install,
    title: 'Antigravity: 下载官方 CLI 运行时 (agy.exe)',
    category: 'AI',
    keywords: ['antigravity', 'agy', '运行时', 'runtime', '下载'],
    run: async () => {
      const result = startInstall();
      if (!result.started) { await toast(`已在下载中（${result.phase}），看面板进度即可`, 'info'); return; }
      await toast('开始下载官方 Antigravity CLI v' + RUNTIME.version + '（约 100 MB），进度见配置面板', 'info');
    },
  });
  pi.commands.register({
    id: COMMANDS.cleanup,
    title: 'Antigravity: 清理已下载的运行时',
    category: 'AI',
    keywords: ['antigravity', 'agy', '清理', '卸载', 'cleanup', '空间'],
    run: async () => {
      try {
        const result = cleanupRuntime();
        await toast(result.freedBytes > 0
          ? `已删除运行时，释放 ${(result.freedBytes / 1048576).toFixed(0)} MB`
          : '没有可清理的运行时', 'info');
      } catch (error) {
        await toast(`清理运行时失败：${String((error && error.message) || error).slice(0, 160)}`, 'warning');
      }
    },
  });
}

function unregisterCommands() {
  for (const id of Object.values(COMMANDS)) {
    try { pi.commands.unregister(id); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------- 面板

function detectInstalledVersion(bin) {
  if (!bin || !fs.existsSync(bin)) return '';
  const activeBin = config && config.bin ? config.bin : '';
  if (
    acp &&
    acp.ready &&
    acp.agentInfo &&
    acp.agentInfo.version &&
    activeBin &&
    path.resolve(activeBin).toLowerCase() === path.resolve(bin).toLowerCase()
  ) {
    return String(acp.agentInfo.version);
  }
  let exeBytes = 0;
  try { exeBytes = fs.statSync(bin).size; } catch { return ''; }
  try {
    const metaFile = path.join(path.dirname(bin), 'runtime-meta.json');
    if (fs.existsSync(metaFile)) {
      const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
      if (meta && meta.version && (!meta.exeBytes || Number(meta.exeBytes) === exeBytes)) {
        return String(meta.version);
      }
    }
  } catch { /* ignore */ }
  return KNOWN_RUNTIME_EXE_BYTES[exeBytes] || '';
}

function runtimeStatus(options) {
  const includeDirBytes = !(options && options.skipDirBytes === true);
  const dir = runtimeDir();
  const dirPrefix = dir ? (path.resolve(dir) + path.sep).toLowerCase() : '';
  let bin = config ? config.bin : configLib.defaultBin(ctx());
  if (bin && !fs.existsSync(bin) && dirPrefix && path.resolve(bin).toLowerCase().startsWith(dirPrefix)) {
    const cliBin = path.join(dir, RUNTIME.binName);
    const legacyBin = path.join(dir, 'agy_acp_server.exe');
    if (fs.existsSync(cliBin)) bin = cliBin;
    else if (fs.existsSync(legacyBin)) bin = legacyBin;
  }
  const binExists = Boolean(bin) && fs.existsSync(bin);
  const isLegacy = Boolean(bin && isLegacyRuntimeBin(bin));
  const installedVersion = binExists ? detectInstalledVersion(bin) : '';
  const isManagedBin = Boolean(bin && dirPrefix) && path.resolve(bin).toLowerCase().startsWith(dirPrefix);
  const updateAvailable = Boolean(
    binExists &&
    isManagedBin &&
    (isLegacy || (installedVersion && installedVersion !== RUNTIME.version)),
  );
  return {
    ...installState,
    busy: runtimeSwapping || INSTALL_BUSY.has(installState.phase),
    ready: Boolean(acp && acp.ready),
    pid: acp && acp.child ? acp.child.pid : null,
    bin: bin || '',
    binName: RUNTIME.binName,
    binExists,
    isLegacy,
    runtimeKind: isLegacy ? 'legacy' : 'agy-cli',
    dir,
    dirBytes: includeDirBytes ? dirSize(dir) : undefined,
    expectedBytes: RUNTIME.archiveBytes,
    fallbackBytes: RUNTIME.fallbackBytes,
    version: RUNTIME.version,
    installedVersion,
    updateAvailable,
    sha256: RUNTIME.sha256,
    proxy: resolvedProxy,
    auth: authStatus(),
    tier: (acp && acp.tierInfo) || null,
  };
}

async function onPanelInvoke(channel, payload) {
  if (channel === 'config:read' || channel === 'config:get') {
    return configLib.readPanel(ctx(), config || reloadConfig());
  }
  if (channel === 'config:write' || channel === 'config:save') {
    const result = configLib.savePanel(ctx(), payload || {}, null);
    if (!result.ok) return result;
    reloadConfig();
    refreshProxy();
    if (result.changed.some(key => ['bin', 'proxyMode', 'proxy'].includes(key))) resetAuthCache();
    if (!gateway || runtimeSwapping) return { ...result, restarted: false };
    try {
      const started = await restartService();
      log(`配置面板保存：${result.changed.join(', ') || '(无变化)'} · 端口 ${started.port}`);
      return { ...result, restarted: true, port: started.port };
    } catch (error) {
      return { ...result, restarted: false, restartError: String(error.message).slice(0, 200) };
    }
  }
  if (channel === 'gateway:status') {
    if (!gateway) return { running: false, runtime: runtimeStatus() };
    const status = gateway.status();
    return {
      running: true,
      port: status.port,
      runtimeReady: status.running,
      pid: status.pid,
      models: status.models,
      workers: status.workers,
      limiter: status.limiter,
      toolPolicy: config.toolPolicy,
      lastRequest: status.lastRequest,
      proxy: resolvedProxy,
      runtime: runtimeStatus(),
      auth: authStatus(),
    };
  }
  if (channel === 'auth:status') {
    return await refreshCliAuthStatus({ force: Boolean(payload && payload.force) });
  }
  if (channel === 'auth:login') return await loginGoogle();
  if (channel === 'auth:logout') return await logoutGoogle();
  if (channel === 'usage:quota') {
    return await fetchQuota({ force: Boolean(payload && payload.force) });
  }
  if (channel === 'runtime:restart') {
    if (runtimeSwapping) return { ok: false, error: '正在升级运行时，请稍候' };
    if (!gateway) return { ok: false, error: '网关未运行' };
    try {
      const result = gateway.restartRuntime('panel');
      log(`面板请求重启运行时：${JSON.stringify(result)}`);
      void cardHints?.gatewayChanged();
      return { ok: true, ...result };
    } catch (error) {
      return { ok: false, error: String(error.message).slice(0, 300) };
    }
  }
  if (channel === 'models:list') {
    if (!acp) return { ok: false, error: '服务未启动' };
    if (payload && payload.cachedOnly === true && (!acp.discovery || !acp.discovery.groups || acp.discovery.groups.size === 0)) {
      return { ok: true, cached: false, models: [] };
    }
    try {
      const models = await acp.modelsForApi();
      return {
        ok: true,
        cached: true,
        models: models.map((m) => ({
          id: m.id,
          name: m.name,
          supportsReasoning: Boolean(m.supportsReasoning),
          thinkingLevels: Array.isArray(m.thinkingLevels) ? m.thinkingLevels : [],
        })),
      };
    } catch (error) {
      return { ok: false, error: String(error.message).slice(0, 300) };
    }
  }
  if (channel === 'runtime:status') return runtimeStatus();
  if (channel === 'runtime:install') return startInstall();
  if (channel === 'runtime:cleanup') {
    try { return cleanupRuntime(); } catch (error) { return { ok: false, error: String(error.message).slice(0, 300) }; }
  }
  if (channel === 'sessions:list') {
    if (!gateway) return { ok: true, sessions: [] };
    return { ok: true, sessions: gateway.listSessions() };
  }
  if (channel === 'sessions:recycle') {
    if (!gateway) return { ok: false, error: '网关未运行' };
    try {
      const res = await gateway.recycleSessions();
      void cardHints?.gatewayChanged();
      return { ok: true, ...res };
    } catch (error) {
      return { ok: false, error: String(error.message).slice(0, 300) };
    }
  }
  throw Object.assign(new Error(`未知的面板通道: ${channel}`), { code: 'UNSUPPORTED' });
}
// ---------------------------------------------------------------- 0.24.0 原生会话上下文卡片

const CONTEXT_CARD_ID = 'antigravity-acp-status';

// 0.25 refreshes are hints only. The host checks selection/scope and coalesces
// bursts. A missing 0.24 API or rejected hint must never block the gateway.
function createCardHints(pi) {
  let disposed = false;
  async function refresh(sessionId) {
    try {
      if (!disposed && validId(sessionId) && typeof pi?.ui?.refreshContextCard === 'function') {
        await pi.ui.refreshContextCard(CONTEXT_CARD_ID, sessionId);
      }
    } catch { /* selection/scope changed */ }
  }
  // Batch bursts on a fixed timer, not a sliding debounce: long streams must
  // keep updating, and the last committed observation must stay visible.
  const pending = new Set();
  let timer;
  const unsubscribe = onMeterChange(sessionId => {
    if (disposed || typeof pi?.ui?.refreshContextCard !== 'function') return;
    pending.add(sessionId);
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      const ids = [...pending];
      pending.clear();
      for (const id of ids) void refresh(id);
    }, 150);
    timer.unref?.();
  });
  return {
    // Global gateway state affects the visible card. Meter writes instead
    // always use their own PI session id, never an ACP SID or the active tab.
    async gatewayChanged() {
      try {
        if (disposed || typeof pi?.ui?.refreshContextCard !== 'function') return;
        await refresh((await pi.session?.getActive?.())?.sessionId);
      } catch { /* no active local session */ }
    },
    dispose() { disposed = true; unsubscribe(); clearTimeout(timer); pending.clear(); },
  };
}

function sampleTime(at, zh) {
  return Number.isSafeInteger(at) && at > 0 ? new Date(at).toLocaleString(zh ? 'zh-CN' : 'en-US', { hour12: false }) : '';
}

function isZhLocale(locale) {
  return !locale || /^zh\b/i.test(String(locale));
}

function formatCardCount(n, zh) {
  return Number(n).toLocaleString(zh ? 'zh-CN' : 'en-US');
}

function clampCardText(value, maxBytes) {
  const clean = String(value || '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
  if (Buffer.byteLength(clean, 'utf8') <= maxBytes) return clean;
  let out = clean;
  while (out.length > 1 && Buffer.byteLength(`${out}…`, 'utf8') > maxBytes) {
    out = out.slice(0, -1);
  }
  return `${out}…`;
}

function onContextCardItems(input) {
  if (!input || input.id !== CONTEXT_CARD_ID) return [];
  const zh = isZhLocale(input.locale);
  const rows = [];
  const rt = runtimeStatus({ skipDirBytes: true });
  const auth = rt.auth || authStatus();
  const gwStatus = gateway && typeof gateway.status === 'function' ? gateway.status() : null;
  const gwPort = (gwStatus && gwStatus.port) || (config && config.port) || 0;
  const acpSt = acp && typeof acp.status === 'function' ? acp.status() : null;
  const acpReady = Boolean((acpSt && (acpSt.running || acpSt.ready)) || rt.ready);
  const sessionCount = gateway && typeof gateway.listSessions === 'function' ? gateway.listSessions().length : 0;

  if (!rt.binExists) {
    rows.push({
      id: 'gateway',
      title: zh ? 'ACP 运行时未安装' : 'ACP runtime not installed',
      detail: zh ? `点击打开配置面板下载官方运行时 v${RUNTIME.version}` : `Open config panel to install runtime v${RUNTIME.version}`,
      status: 'failed',
      onSelect: 'open_config',
    });
  } else if (!auth.loggedIn && (auth.checked !== false || !acpReady)) {
    rows.push({
      id: 'gateway',
      title: zh ? '等待登录 Google 账号' : 'Google sign-in required',
      detail: zh ? `网关端口 ${gwPort || '未启动'} · 点击打开配置面板完成授权` : `Gateway port ${gwPort || 'stopped'} · Open config panel to sign in`,
      status: 'idle',
      onSelect: 'open_config',
    });
  } else if (gateway) {
    const readyText = acpReady ? (zh ? '运行时就绪' : 'Runtime ready') : (zh ? '按需唤醒' : 'On-demand');
    rows.push({
      id: 'gateway',
      title: zh ? `网关运行中 :${gwPort}` : `Gateway active :${gwPort}`,
      detail: zh
        ? `${readyText} · 活跃会话 ${sessionCount} · v${rt.installedVersion || RUNTIME.version}`
        : `${readyText} · ${sessionCount} active session(s) · v${rt.installedVersion || RUNTIME.version}`,
      status: acpReady ? 'completed' : 'idle',
      onSelect: 'open_config',
    });
  } else {
    rows.push({
      id: 'gateway',
      title: zh ? '网关未启动' : 'Gateway stopped',
      detail: zh ? '点击打开配置面板检查服务状态' : 'Open config panel to inspect service status',
      status: 'idle',
      onSelect: 'open_config',
    });
  }

  const sample = contextMeter && validId(input.sessionId)
    ? contextMeter.peekSession(input.sessionId)
    : null;
  if (sample) {
    const now = Date.now();
    const expired = zh ? ' · 已过期' : ' · Expired';
    const lastSample = zh ? '上次采样' : 'Last sample';
    if (sample.budget) {
      const { tokens, limit, autoCompactAt } = sample.budget;
      const pct = Math.round((100 * tokens) / limit);
      const stale = sample.budgetStale || sample.sampledAt + DEFAULT_TTL_MS <= now;
      const c = sample.compaction;
      const comparison = Number.isSafeInteger(c?.before) && Number.isSafeInteger(c.after)
        ? `${zh ? 'PI 压缩' : 'PI compaction'} ${formatCardCount(c.before, zh)} → ${formatCardCount(c.after, zh)} (${sampleTime(c.sampledAt, zh)})`
        : '';
      const compactPart = autoCompactAt === null
        ? (zh ? '自动压缩已关闭' : 'Auto-compact off')
        : Number.isSafeInteger(autoCompactAt) && autoCompactAt > 0
          ? (zh ? `自动压缩线 ${formatCardCount(autoCompactAt, true)}` : `Auto-compact at ${formatCardCount(autoCompactAt, false)}`)
          : '';
      const detailParts = [
        `${formatCardCount(tokens, zh)} / ${formatCardCount(limit, zh)} tokens`,
        compactPart,
        comparison,
        sample.sampledAt && `${lastSample} ${sampleTime(sample.sampledAt, zh)}`,
        sample.modelId,
      ].filter(Boolean);
      rows.push({
        id: 'pi-budget',
        title: (zh ? `PI 输入预算估算 · ${pct}%` : `PI budget estimate · ${pct}%`) + (stale ? expired : ''),
        detail: detailParts.join(' · '),
        status: stale ? 'idle' : (Number.isSafeInteger(autoCompactAt) && tokens >= autoCompactAt) ? 'running' : 'completed',
        onSelect: 'open_config',
      });
    }
    if (sample.upstream) {
      const { used, size } = sample.upstream;
      const stale = sample.upstreamStale || (sample.upstreamExpiresAt ?? sample.expiresAt) <= now;
      const at = sampleTime(sample.upstreamSampledAt ?? sample.sampledAt, zh);
      const ratioText = size
        ? `${formatCardCount(used, zh)} / ${formatCardCount(size, zh)} tokens`
        : `${formatCardCount(used, zh)} tokens`;
      rows.push({
        id: 'acp-upstream',
        title: (zh ? 'ACP 上游实测水位' : 'ACP upstream context') + (stale ? expired : ''),
        detail: `${ratioText} · ${lastSample} ${at} · ${sample.modelId}`,
        status: stale ? 'idle' : 'completed',
        onSelect: 'open_config',
      });
    }
  }

  return rows.map((row) => ({
    id: row.id,
    title: clampCardText(row.title, 256),
    ...(row.detail ? { detail: clampCardText(row.detail, 1024) } : {}),
    ...(row.status ? { status: row.status } : {}),
    ...(row.onSelect ? { onSelect: row.onSelect } : {}),
  }));
}

async function onContextCardAction(input) {
  if (!input || input.id !== CONTEXT_CARD_ID) return;
  if (input.action === 'open_config') {
    if (pi && pi.ui && typeof pi.ui.openPanel === 'function') {
      await pi.ui.openPanel({ title: 'Antigravity ACP · 配置' });
    }
  }
}

// ---------------------------------------------------------------- 生命周期

module.exports = {
  onPanelInvoke,
  onContextCardItems,
  onContextCardAction,
  async onLoad() {
    pi = globalThis.pi;
    if (!pi) throw new Error('宿主 plugin API 不可用：onLoad 之前应当存在全局 pi');
    packageRoot = __dirname;
    log = writeLogLine;
    try {
      if (pi.plugin && typeof pi.plugin.getDataPath === 'function') {
        dataPath = await pi.plugin.getDataPath();
        if (dataPath) fs.mkdirSync(dataPath, { recursive: true });
      }
    } catch { dataPath = ''; }

    reloadConfig();
    refreshProxy();
    cardHints?.dispose();
    cardHints = createCardHints(pi);
    pi.events?.on?.('session:modelChanged', modelChanged);
    reapOrphans();
    pi.services.register({
      id: SERVICE_ID,
      start: (context) => startService(context),
      stop: () => stopService(),
    });
    registerCommands();
    log(`loaded · config=${config.source} · port=${config.port} · concurrency=${config.concurrency || 'unlimited'}`);

    // 首次使用引导：缺少运行时时主动提示，不依赖用户先读 README
    if (!config.bin || !fs.existsSync(config.bin)) {
      setTimeout(() => {
        void toast(`Antigravity 插件还没安装运行时。打开「Antigravity: 打开配置面板」→ 点「下载官方运行时」（v${RUNTIME.version}，约 100 MB）。`, 'warning');
      }, 1500);
    } else {
      if (!isLegacyRuntimeBin(config.bin)) {
        void refreshCliAuthStatus({ force: true }).catch(() => {});
      }
      const rt = runtimeStatus({ skipDirBytes: true });
      if (rt.updateAvailable) {
        setTimeout(() => {
          const curLabel = rt.installedVersion ? `v${rt.installedVersion}` : (rt.isLegacy ? '旧版 agy_acp_server' : '旧版本');
          void toast(`检测到官方 Antigravity CLI 运行时新版本 v${RUNTIME.version}（当前 ${curLabel}），可在「Antigravity: 打开配置面板」一键升级（约 100 MB）。`, 'info');
        }, 1500);
      }
    }
  },

  async onUnload() {
    pi?.events?.off?.('session:modelChanged', modelChanged);
    cardHints?.dispose();
    cardHints = null;
    try { unregisterCommands(); } catch { /* ignore */ }
    stopService();
  },

  _internals: {
    get config() { return config; },
    get acp() { return acp; },
    get gateway() { return gateway; },
    get limiter() { return limiter; },
    get installState() { return installState; },
    setDataPath: (value) => { dataPath = value; },
    get workspaceCwd() { return workspaceCwd; },
    setConfig: (value) => { config = value; },
    setAcp: (value) => { acp = value; },
    setGateway: (value) => { gateway = value; },
    setContextMeter: (value) => { contextMeter = value; },
    createCardHints,
    reloadConfig,
    startService,
    stopService,
    restartService,
    startInstall,
    swapStagedRuntime,
    normalizeExtractedRuntime,
    sha256File,
    psQuote,
    cleanupRuntime,
    runtimeStatus,
    authStatus,
    refreshCliAuthStatus,
    resetAuthCache,
    loginGoogle,
    logoutGoogle,
    fetchQuota,
    registerCommands,
    unregisterCommands,
    RUNTIME,
  },
};
