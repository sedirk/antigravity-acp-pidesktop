'use strict';

/**
 * 配置装载与面板读写。
 *
 * 优先级：插件数据目录 config.json → 插件根目录 config.json → 内置默认值。
 * 面板保存写「实际生效的那一份」；若两份都不存在则建在数据目录。
 *
 * 约定：password / apiKey 这类字段这里没有——本插件不持有任何 Google 凭据，
 * 凭据由官方 Antigravity CLI（agy.exe）独立保存在系统凭据存储中（旧版 agy_acp_server 位于 ~/.gemini/antigravity-acp/）。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const RUNTIME_RELATIVE = path.join('runtime', 'agy.exe');
const LEGACY_RUNTIME_RELATIVE = path.join('runtime', 'agy_acp_server.exe');

const BUILTIN_BRIDGE_GUIDANCE = [
  '你运行在 PI-Desktop 中，工具调用交给宿主执行；可用工具：{tools}。',
  '读写文件、跑命令、派子代理都用它们，不要用自带的 read_file / write_file / edit_file / view_file / run_command / invoke_subagent。',
  '当前对话环境由 PI-Desktop 托管，所有会话历史与上下文均已由宿主在消息中提供，严禁编写脚本探测或读取本地日志与 transcript 文件。',
  '开始工作时先进行一次回复，之后只在阶段完成、换方向或卡住时用一句话说明；工具调用之间不要写说明，严禁仅口头预告“准备读写/执行”却不在本轮发出工具调用。',
  '不可逆操作（删除、覆盖、推送、发布）前先说明；同一命令失败两次就换思路。',
].join('\n');

const DEFAULT_EFFORTS = ['', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const COMPACTION_EFFORTS = ['', 'omit', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const COMPACTION_MODEL_RE = /^[A-Za-z0-9._:/-]{1,120}$/;

const DEFAULTS = Object.freeze({
  port: 41910,
  bind: '127.0.0.1',
  bin: '',
  proxy: '',
  proxyMode: 'auto',
  defaultEffort: '',
  // 宿主上下文压缩旁路总结请求配置：留空 = 与当前会话的模型 / 推理强度保持一致
  compactionModel: '',
  compactionEffort: '',
  // 上游按 clientInfo.name 门控部分模型（如 Zed/Xcode/JetBrains/Android Studio 才可见）。留空＝用本插件自己的名字。
  clientName: '',
  // 工具回交：把 PI 的工具经 MCP 交给运行时，工具调用由宿主执行（原生卡片）。
  bridgeTools: true,
  // 1.5.0+ 工具桥单次 MCP 输出字节上限（避免大文件 Read/Grep 输出在 ~2KB 处被截断落盘；0 = 保持运行时默认）
  mcpMaxOutputBytes: 262144,
  // 桥接时的提示层（可留空用内置文案）；支持 {tools} 占位
  bridgeGuidance: '',
  defaultModel: 'gemini-3.8-flash',
  virtualModels: true,
  exposeVariantModels: false,
  // 运行时模型列表在进程生命周期内固定，且每次真实 session/new 都会顺带刷新缓存；
  // 默认 6 小时免得每 5 分钟建一次探测会话（实测每次探测耗时 10s 且在 1.3.0 下残留 worker）。
  modelCacheMs: 6 * 60 * 60 * 1000,
  // 硬上限只防「真的永不返回」；正常长任务交给 promptIdleTimeoutMs 的活动看门狗。
  // 旧值 10 分钟会在第 600 秒把整轮砍掉（实测 gemini 长任务正好死在 02:18:16，报 600000ms 超时）。
  // 单轮硬上限：0 = 不设上限（默认）。长任务可以跑几小时，真正的止损是下面的「无进展判定」。
  promptTimeoutMs: 0,
  // 活动看门狗：连续这么久没有任何 session/update 才判定卡死并取消本轮（默认 5 分钟，错开宿主 180s 流超时并为上游排队留足余量）
  promptIdleTimeoutMs: 5 * 60 * 1000,
  // 网关层 429 / 瞬时过载自动退避重试：契合上游 60s TPM 滑动窗口（0 = 关闭）
  rateLimitMaxRetries: 3,
  rateLimitRetryBaseMs: 15 * 1000,
  // 上游安全过滤器误报（如固件逆向/汇编调试/安全代码分析触发 Gemini filters）自动恢复次数：
  // 1 = 仅同会话合规工程框架重试；2 = 同会话重试仍被历史轨迹拦截时自动轮换纯净会话脱敏挽救（0 = 关闭）
  contentFilterMaxRetries: 2,
  // 可选的大上下文工具回填等待，默认关闭；保留用户显式配置的非零间隔。
  highContextThrottleTokens: 160000,
  highContextThrottleMs: 0,
  // 0 = 默认通告 256K（GPT-OSS 128K）；>0 自定义通告，不改变上游预算。
  reportedContextWindow: 0,
  // 0 = 默认通告 32768（避免宿主按 maxTokens 扣掉 64K 预留水位导致过早压缩）；>0 自定义通告输出上限。
  reportedMaxTokens: 0,
  maxSessions: 12,
  // 0 = 不限制（默认关闭）；>=1 时同一时刻只跑 N 个 prompt，其余排队。
  concurrency: 0,
  queueTimeoutMs: 5 * 60 * 1000,
  maxQueue: 16,
  // 工具权限：本插件自己加的那道关卡。默认 'all'（不额外拦截）——真正的边界是
  // 运行时自身的 workspace 白名单（cwd）与 PI-Desktop 的插件权限，不需要第三层默认设防。
  // 'shell' 只读+执行；'search' 只读；'agent' 只读+子代理/生图；'none' 全拒（纯聊天网关）
  toolPolicy: 'all',
  // 客户端断开时发 session/cancel（通知形式）中止本轮，保留运行时与会话
  cancelOnDisconnect: true,
  // 会话空闲多少分钟后 session/close（放掉 worker，但保留映射以便 session/resume）
  idleSessionMinutes: 10,
});

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function merge(base, override) {
  const out = { ...base };
  if (!isObject(override)) return out;
  for (const [key, value] of Object.entries(override)) {
    if (isObject(value) && isObject(out[key])) out[key] = merge(out[key], value);
    else if (value !== undefined) out[key] = value;
  }
  return out;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

/**
 * 配置只有一处：插件数据目录下的 config.json，且只由面板写入。
 * 插件根目录里的旧文件仅在首次迁移时读一次，之后不再参与。
 */
function configFile({ packageRoot, dataPath }) {
  if (dataPath) return path.join(dataPath, 'config.json');
  return path.join(packageRoot || '.', 'config.json');
}

function resolveTarget(ctx) {
  const file = configFile(ctx);
  return { file, exists: fs.existsSync(file) };
}

/** 旧版本把 config.json 放在插件根目录：迁移一次到数据目录，之后只认数据目录。 */
function migrateLegacy(ctx) {
  const { dataPath, packageRoot } = ctx;
  if (!dataPath || !packageRoot) return null;
  const target = path.join(dataPath, 'config.json');
  const legacy = path.join(packageRoot, 'config.json');
  if (fs.existsSync(target) || !fs.existsSync(legacy)) return null;
  try {
    fs.mkdirSync(dataPath, { recursive: true });
    fs.copyFileSync(legacy, target);
    return target;
  } catch { return null; }
}

function readRaw(file) {
  if (!fs.existsSync(file)) return {};
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!isObject(raw)) throw new Error('config.json 顶层必须是 JSON 对象');
  return raw;
}

function defaultBin({ packageRoot, dataPath }) {
  const local = dataPath ? path.join(dataPath, RUNTIME_RELATIVE) : '';
  if (local && fs.existsSync(local)) return local;
  const inPackage = path.join(packageRoot, RUNTIME_RELATIVE);
  if (fs.existsSync(inPackage)) return inPackage;
  const legacyLocal = dataPath ? path.join(dataPath, LEGACY_RUNTIME_RELATIVE) : '';
  if (legacyLocal && fs.existsSync(legacyLocal)) return legacyLocal;
  const legacyInPackage = path.join(packageRoot, LEGACY_RUNTIME_RELATIVE);
  if (fs.existsSync(legacyInPackage)) return legacyInPackage;
  return local || inPackage;
}

/** 归一化：面板与运行时共用同一套默认值。 */
function normalize(raw, ctx) {
  const merged = merge(DEFAULTS, raw);
  return {
    port: clampInt(merged.port, DEFAULTS.port, 1024, 65535),
    bind: typeof merged.bind === 'string' && merged.bind ? merged.bind : DEFAULTS.bind,
    bin: typeof merged.bin === 'string' && merged.bin ? merged.bin : defaultBin(ctx),
    proxy: typeof merged.proxy === 'string' ? merged.proxy.trim() : '',
    proxyMode: ['auto', 'manual', 'direct'].includes(merged.proxyMode) ? merged.proxyMode : 'auto',
    defaultEffort: DEFAULT_EFFORTS.includes(merged.defaultEffort) ? merged.defaultEffort : '',
    compactionModel: (() => {
      const v = String(merged.compactionModel || '').trim().replace(/^antigravity-acp\//i, '');
      if (!v || v.toLowerCase() === 'inherit') return '';
      return COMPACTION_MODEL_RE.test(v) ? v : '';
    })(),
    compactionEffort: (() => {
      const v = String(merged.compactionEffort || '').trim().toLowerCase();
      const norm = v === 'inherit' ? '' : v;
      return COMPACTION_EFFORTS.includes(norm) ? norm : '';
    })(),
  clientName: /^[A-Za-z0-9 ._-]{1,40}$/.test(String(merged.clientName || '').trim()) ? String(merged.clientName).trim() : '',
  bridgeTools: merged.bridgeTools === true || merged.bridgeTools === 'true',
  bridgeGuidance: String(merged.bridgeGuidance || '').slice(0, 4000),
    defaultModel: typeof merged.defaultModel === 'string' && merged.defaultModel ? merged.defaultModel : DEFAULTS.defaultModel,
    virtualModels: merged.virtualModels !== false,
    exposeVariantModels: merged.exposeVariantModels === true,
    modelCacheMs: clampInt(merged.modelCacheMs, DEFAULTS.modelCacheMs, 0, 3600000),
    // 允许 0（不设上限）；上限留 24 小时只是防手滑填成天文数字。
    promptTimeoutMs: clampInt(merged.promptTimeoutMs, DEFAULTS.promptTimeoutMs, 0, 24 * 60 * 60 * 1000),
    promptIdleTimeoutMs: clampInt(merged.promptIdleTimeoutMs, DEFAULTS.promptIdleTimeoutMs, 30000, 3600000),
    rateLimitMaxRetries: clampInt(merged.rateLimitMaxRetries, DEFAULTS.rateLimitMaxRetries, 0, 10),
    rateLimitRetryBaseMs: clampInt(merged.rateLimitRetryBaseMs, DEFAULTS.rateLimitRetryBaseMs, 50, 120000),
    contentFilterMaxRetries: clampInt(merged.contentFilterMaxRetries, DEFAULTS.contentFilterMaxRetries, 0, 5),
    highContextThrottleTokens: clampInt(merged.highContextThrottleTokens, DEFAULTS.highContextThrottleTokens, 0, 2000000),
    highContextThrottleMs: clampInt(merged.highContextThrottleMs, DEFAULTS.highContextThrottleMs, 0, 30000),
    reportedContextWindow: clampInt(merged.reportedContextWindow, DEFAULTS.reportedContextWindow, 0, 2000000),
    reportedMaxTokens: clampInt(merged.reportedMaxTokens, DEFAULTS.reportedMaxTokens, 0, 262144),
    mcpMaxOutputBytes: clampInt(merged.mcpMaxOutputBytes, DEFAULTS.mcpMaxOutputBytes, 0, 4 * 1024 * 1024),
    maxSessions: clampInt(merged.maxSessions, DEFAULTS.maxSessions, 1, 64),
    concurrency: clampInt(merged.concurrency, DEFAULTS.concurrency, 0, 8),
    queueTimeoutMs: clampInt(merged.queueTimeoutMs, DEFAULTS.queueTimeoutMs, 5000, 3600000),
    maxQueue: clampInt(merged.maxQueue, DEFAULTS.maxQueue, 1, 256),
    toolPolicy: ['search', 'agent', 'shell', 'all', 'none'].includes(merged.toolPolicy) ? merged.toolPolicy : DEFAULTS.toolPolicy,
    cancelOnDisconnect: merged.cancelOnDisconnect !== false,
    idleSessionMinutes: clampInt(merged.idleSessionMinutes, DEFAULTS.idleSessionMinutes, 1, 240),
    // 留空 = 跟随 PI-Desktop 当前项目目录（由宿主 workspace.get 提供），取不到再兜底用户主目录
    cwd: typeof merged.cwd === 'string' ? merged.cwd.trim() : '',
  };
}

function loadConfig(ctx) {
  const migrated = migrateLegacy(ctx);
  const { file, exists } = resolveTarget(ctx);
  const warnings = [];
  if (migrated) warnings.push(`已把插件根目录的旧配置迁移到 ${migrated}`);
  let raw = {};
  if (exists) {
    try {
      raw = readRaw(file);
      if (raw && Number(raw.reportedContextWindow) === 200000 && !raw._nativeContextMigrated) {
        raw = { ...raw, reportedContextWindow: 0, _nativeContextMigrated: true };
        try { writeAtomic(file, raw); } catch { /* ignore */ }
      }
    } catch (error) {
      warnings.push(`config.json 解析失败（${file}）：${error.message}`);
    }
  } else {
    warnings.push('尚未配置：请在面板里填写并保存');
  }
  const cfg = normalize(raw, ctx);
  if (!cfg.bin || !fs.existsSync(cfg.bin)) {
    warnings.push('未找到 ACP 运行时，可在面板点「下载官方运行时」');
  }
  return { ...cfg, source: exists ? file : '(默认值)', warnings, migratedFrom: migrated };
}

// ---------------------------------------------------------------- 面板读写

function validatePatch(input, ctx) {
  const patch = {};
  const errors = [];
  if (!isObject(input)) return { patch, errors: ['没有收到任何配置字段'] };

  const int = (value, min, max, label) => {
    const n = Number(value);
    if (!Number.isFinite(n) || Math.round(n) < min || Math.round(n) > max) {
      errors.push(`${label}必须是 ${min}–${max} 的整数`);
      return undefined;
    }
    return Math.round(n);
  };

  if (input.port !== undefined) {
    const v = int(input.port, 1024, 65535, '网关端口');
    if (v !== undefined) patch.port = v;
  }
  if (input.proxyMode !== undefined) {
    const mode = String(input.proxyMode).toLowerCase();
    if (!['auto', 'manual', 'direct'].includes(mode)) errors.push('代理模式只能是 auto / manual / direct');
    else patch.proxyMode = mode;
  }
  if (input.toolPolicy !== undefined) {
    const policy = String(input.toolPolicy).toLowerCase();
    if (!['search', 'agent', 'shell', 'all', 'none'].includes(policy)) errors.push('工具权限只能是 search / agent / shell / all / none');
    else patch.toolPolicy = policy;
  }
  if (input.defaultEffort !== undefined) {
    const effort = String(input.defaultEffort).toLowerCase();
    if (effort !== 'auto' && !DEFAULT_EFFORTS.includes(effort)) errors.push('默认思考档位只能是 自动 / minimal / low / medium / high / xhigh');
    else patch.defaultEffort = effort === 'auto' ? '' : effort;
  }
  if (input.compactionModel !== undefined) {
    const rawModel = String(input.compactionModel || '').trim().replace(/^antigravity-acp\//i, '');
    const normalizedModel = rawModel.toLowerCase() === 'inherit' ? '' : rawModel;
    if (normalizedModel && !COMPACTION_MODEL_RE.test(normalizedModel)) {
      errors.push('压缩总结旁路模型 ID 只能包含字母、数字、点、下划线、冒号、斜杠和连字符（1-120 字）');
    } else {
      patch.compactionModel = normalizedModel;
    }
  }
  if (input.compactionEffort !== undefined) {
    const rawEffort = String(input.compactionEffort || '').trim().toLowerCase();
    const normalizedEffort = rawEffort === 'inherit' ? '' : rawEffort;
    if (!COMPACTION_EFFORTS.includes(normalizedEffort)) {
      errors.push('压缩总结推理强度只能是 与会话一致 / omit / off / minimal / low / medium / high / xhigh / max');
    } else {
      patch.compactionEffort = normalizedEffort;
    }
  }
  if (input.proxy !== undefined) {
    const value = String(input.proxy).trim();
    if (value && !/^(https?|socks5h?):\/\/[^\s]+$/i.test(value)) errors.push('代理地址必须是 http:// 或 socks5:// 开头');
    else patch.proxy = value;
  }
  if (input.bin !== undefined) {
    const value = String(input.bin).trim();
    if (value && !fs.existsSync(value)) errors.push(`运行时路径不存在：${value}`);
    else patch.bin = value || defaultBin(ctx);
  }
  if (input.defaultModel !== undefined) patch.defaultModel = String(input.defaultModel).trim() || DEFAULTS.defaultModel;
  if (input.virtualModels !== undefined) patch.virtualModels = input.virtualModels === true || input.virtualModels === 'true';
  if (input.cancelOnDisconnect !== undefined) patch.cancelOnDisconnect = input.cancelOnDisconnect === true || input.cancelOnDisconnect === 'true';
  if (input.idleSessionMinutes !== undefined) {
    const v = int(input.idleSessionMinutes, 1, 240, '会话空闲回收');
    if (v !== undefined) patch.idleSessionMinutes = v;
  }
  if (input.bridgeTools !== undefined) patch.bridgeTools = input.bridgeTools === true || input.bridgeTools === 'true';
  if (input.bridgeGuidance !== undefined) {
    const value = String(input.bridgeGuidance).slice(0, 4000);
    patch.bridgeGuidance = value.trim() === BUILTIN_BRIDGE_GUIDANCE.trim() ? '' : value;
  }
  if (input.clientName !== undefined) {
    const name = String(input.clientName).trim();
    if (name && !/^[A-Za-z0-9 ._-]{1,40}$/.test(name)) errors.push('客户端名称只能包含字母、数字、空格、点、下划线和连字符（1-40 字）');
    else patch.clientName = name;
  }
  if (input.exposeVariantModels !== undefined) patch.exposeVariantModels = input.exposeVariantModels === true || input.exposeVariantModels === 'true';
  if (input.concurrency !== undefined) {
    const v = int(input.concurrency, 0, 8, '最大并发');
    if (v !== undefined) patch.concurrency = v;
  }
  if (input.queueTimeoutMinutes !== undefined) {
    const v = int(input.queueTimeoutMinutes, 1, 60, '排队超时');
    if (v !== undefined) patch.queueTimeoutMs = v * 60000;
  }
  if (input.promptTimeoutMinutes !== undefined) {
    // 0 = 不设上限（面板上填 0 存成 0，而不是被夹到 1 分钟）
    const v = int(input.promptTimeoutMinutes, 0, 1440, '单次回答超时');
    if (v !== undefined) patch.promptTimeoutMs = v * 60000;
  }
  if (input.promptIdleSeconds !== undefined) {
    const v = int(input.promptIdleSeconds, 30, 3600, '无进展判定');
    if (v !== undefined) patch.promptIdleTimeoutMs = v * 1000;
  }
  if (input.rateLimitMaxRetries !== undefined) {
    const v = int(input.rateLimitMaxRetries, 0, 10, '限流自动重试次数');
    if (v !== undefined) patch.rateLimitMaxRetries = v;
  }
  if (input.rateLimitRetryBaseSeconds !== undefined) {
    const v = int(input.rateLimitRetryBaseSeconds, 1, 120, '限流初始冷却秒数');
    if (v !== undefined) patch.rateLimitRetryBaseMs = v * 1000;
  }
  if (input.contentFilterMaxRetries !== undefined) {
    const v = int(input.contentFilterMaxRetries, 0, 5, '安全过滤误报重试次数');
    if (v !== undefined) patch.contentFilterMaxRetries = v;
  }
  if (input.highContextThrottleTokens !== undefined) {
    const v = int(input.highContextThrottleTokens, 0, 2000000, '微节流上下文阈值');
    if (v !== undefined) patch.highContextThrottleTokens = v;
  }
  if (input.highContextThrottleMs !== undefined) {
    const v = int(input.highContextThrottleMs, 0, 30000, '微节流最小间隔');
    if (v !== undefined) patch.highContextThrottleMs = v;
  }
  if (input.reportedContextWindow !== undefined) {
    const v = int(input.reportedContextWindow, 0, 2000000, '上报上下文窗口');
    if (v !== undefined) patch.reportedContextWindow = v;
  }
  if (input.reportedMaxTokens !== undefined) {
    const v = int(input.reportedMaxTokens, 0, 262144, '上报最大输出');
    if (v !== undefined) patch.reportedMaxTokens = v;
  }
  if (input.modelCacheMinutes !== undefined) {
    const v = int(input.modelCacheMinutes, 0, 60, '模型缓存时间');
    if (v !== undefined) patch.modelCacheMs = v * 60000;
  }
  if (input.cwd !== undefined) {
    const value = String(input.cwd).trim();
    let isDir = false;
    try { isDir = Boolean(value) && fs.statSync(value).isDirectory(); } catch { isDir = false; }
    if (value && !isDir) errors.push(`工作目录不存在或不是文件夹：${value}`);
    else patch.cwd = value;
  }
  return { patch, errors };
}

function readPanel(ctx, cfg) {
  const { file, exists } = resolveTarget(ctx);
  return {
    file,
    exists,
    source: cfg.source,
    port: cfg.port,
    proxy: cfg.proxy,
    proxyMode: cfg.proxyMode,
    toolPolicy: cfg.toolPolicy,
    cancelOnDisconnect: cfg.cancelOnDisconnect,
    idleSessionMinutes: cfg.idleSessionMinutes,
    defaultEffort: cfg.defaultEffort,
    compactionModel: cfg.compactionModel || '',
    compactionEffort: cfg.compactionEffort || '',
    clientName: cfg.clientName,
    bridgeTools: cfg.bridgeTools,
    bridgeGuidance: cfg.bridgeGuidance || '',
    bridgeGuidanceDefault: BUILTIN_BRIDGE_GUIDANCE,
    bin: cfg.bin,
    binExists: Boolean(cfg.bin) && fs.existsSync(cfg.bin),
    defaultModel: cfg.defaultModel,
    virtualModels: cfg.virtualModels,
    exposeVariantModels: cfg.exposeVariantModels,
    concurrency: cfg.concurrency,
    queueTimeoutMinutes: Math.round(cfg.queueTimeoutMs / 60000),
    promptTimeoutMinutes: Math.round(cfg.promptTimeoutMs / 60000),
    promptIdleSeconds: Math.round(cfg.promptIdleTimeoutMs / 1000),
    rateLimitMaxRetries: cfg.rateLimitMaxRetries,
    rateLimitRetryBaseSeconds: Math.round(cfg.rateLimitRetryBaseMs / 1000),
    contentFilterMaxRetries: cfg.contentFilterMaxRetries,
    highContextThrottleTokens: cfg.highContextThrottleTokens,
    highContextThrottleMs: cfg.highContextThrottleMs,
    reportedContextWindow: cfg.reportedContextWindow,
    reportedMaxTokens: cfg.reportedMaxTokens,
    modelCacheMinutes: Math.round(cfg.modelCacheMs / 60000),
    cwd: cfg.cwd,
    warnings: cfg.warnings || [],
  };
}

function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.copyFileSync(tmp, file);
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
  }
}

function savePanel(ctx, input, currentRaw) {
  const { file, exists } = resolveTarget(ctx);
  const { patch, errors } = validatePatch(input, ctx);
  if (errors.length > 0) return { ok: false, file, errors, changed: [] };
  if (Object.keys(patch).length === 0) return { ok: true, file, exists, changed: [], note: '没有需要修改的字段' };
  let raw;
  try {
    raw = currentRaw || readRaw(file);
  } catch (error) {
    return { ok: false, file, errors: [`现有 config.json 解析失败，已拒绝覆盖：${error.message}`], changed: [] };
  }
  writeAtomic(file, { ...raw, ...patch, _nativeContextMigrated: true });
  return { ok: true, file, exists, changed: Object.keys(patch) };
}

module.exports = {
  BUILTIN_BRIDGE_GUIDANCE,
  DEFAULTS,
  COMPACTION_EFFORTS,
  RUNTIME_RELATIVE,
  LEGACY_RUNTIME_RELATIVE,
  resolveTarget,
  readRaw,
  loadConfig,
  normalize,
  validatePatch,
  readPanel,
  savePanel,
  defaultBin,
};
