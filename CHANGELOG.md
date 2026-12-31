# 变更记录

## 2.6.8

- **方案一修复 PI-Desktop 上下文圆环失真（`lib/server.js` + `lib/session-store.js` + `lib/bridge-turn.js`）**：
  - **下线 `watermark_terminal` 标准字段回写**：彻底停止在多工具链、压缩跨代携带（`hasInjectedCarryover`）及上下文已分叉（`contextDiverged`）终态中把上游 `usage_update.used` 伪装写入标准 `usage.prompt_tokens / input_tokens`（此前 `completion_tokens: 0` 与双端上下文分叉会反向污染 PI-Desktop 宿主本地 `trailingRatio` 校准器，导致底部原生圆环越跑越偏）。现在仅严格单腿纯文本且未跨代、未分叉的干净会话输出 `usage_status: "measured"`；其余一切多工具链、挂起、跨代、分叉与异常状态统一返回 `usage_status: "unavailable"` 并省略全部标准计数字段，让底部原生圆环纯走 PI 本地估算；上游 ACP 实测水位继续独立由 `acp_context`、回执、右上角会话上下文浮卡与 `/acp-context` 展示。
  - **持久化 `contextDiverged` 跨轮校准隔离**：在 `lib/session-store.js` 中持久化 `contextDiverged` 标志（并在 `resetSessionContext`、新建干净会话或会话失效重建时清零），凡经历过原生/桥接工具执行或上游水位大幅回落（内部摘要/切窗）的同一会话，其后续续轮也持续隔离宿主本地校准器，防止后续单腿纯文本将已分叉的上游计数重新灌入宿主。
  - **修复非桥接 `finalLegAligned` 漏检与 `reconcileFoldedUsed()` fail-closed 防污染**：在非桥接 `tool_call` / `tool_call_update` 事件路径同步重置 `finalLegAligned` 与 `currentStepHasOfficialUsage`，避免早期水位锁死终态对齐；将两套重复的折叠展开实现合并为单一 fail-closed 纯函数 `reconcileFoldedUsed()` 并前置到 `observations` 写入之前，无法匹配合法整数倍的异常折叠/超窗尖峰不再污染 `acp_context`、回执或会话浮卡。
- **清理上下文管理历史债（`lib/server.js` + `lib/bridge-turn.js` + `main.js` + 文档与回归测试）**：
  - 删除不再使用的死字段 `reportedOutputTokens` / `reportedThoughtTokens`、`bridge-turn.js` 中重复的终态 token 估算兜底与 `main.js` 中重复的观测过期时间计算；同步更新 `docs/USAGE-MAPPING.md`、`docs/CONTEXT-METER.md`、`docs/NATIVE-CONTEXT.md`、`docs/CONTEXT-AND-RISK.md`、`README.md` 及全量回归测试套件（补齐 `reconcileFoldedUsed` fail-closed、观测防污染、`contextDiverged` 持久化隔离与非桥接 `finalLegAligned` 回归用例）。
  - 已安装 `agy.exe 1.5.32` 的用户直接更新插件即可，无需重新下载运行时或重新登录。

## 2.6.7

- **默认适配 PI-Desktop `0.25.2`（`engines.piDesktop` 仍为 `>=0.24.0`，向下兼容）**：
  - **`/v1/models` 补发 `max_model_len`（`lib/core.js`）**：在保留 `context_window` / `contextWindow` / `context_length` / `max_output_tokens` 的基础上新增 `max_model_len`，与 `context_window` 同源同值，对齐 PI-Desktop `0.25.2`（PR `#3063`）本地 OpenAI-compatible 引擎的动态窗口探测，避免宿主把本地模型窗口回退为内置默认值；测试补充 `max_model_len === context_window` 断言。
  - **五预算解耦与 `autoCompactAt` 原生兼容（PR `#3118`）**：`agent/budget-status-252.mjs` 文件名与核心行为不变，继续只读宿主原生 `ctx.getContextUsage().autoCompactAt`（自动跟随 128K–1M 默认 85% 等五预算压缩线）并以 `checkpointPlan` 作保守护栏，不猜测阈值、不改写会话或工具结果。
  - **扩展增量计费与前台缓存预热免疫（PR `#3077` / `#2545`）**：扩展内 `before_provider_request` 监听保持只读、不返回修改后 payload——既在 `0.25.2` 扩展增量计费机制下保持零增量开销，又继续声明不透明前缀钩子以免疫前台缓存预热对有状态 ACP 会话的空闲重放。
  - **协作式 Steering（PR `#3157`）与 `delivery=on_settle` 后台投递提示**：`/v1/models` 保持声明 `canSteer` / `supports_steering: true`；核对 `lib/bridge.js` 已无除 `hasTaskWait` 兼容分支外的过期 `TaskWait` 文案，`0.25.1+` / `0.25.2` 宿主下统一提示 `delivery=on_settle` 自动投递、严禁轮询 `BashList`/`BashOutput`，`0.24.0`–`0.25.0` 宿主自动回落兼容提示。
  - 本轮仅做元数据与文档对齐，无行为性破坏改动；已安装 `agy.exe 1.5.32` 的用户直接更新插件即可，无需重新下载运行时或重新登录。

## 2.6.6

- **适配 PI-Desktop `0.25.1+` 异步后台投递契约（`lib/bridge.js`）**：
  - `summarizeToolSignatures` 根据宿主实际下发的工具列表动态生成 `pi-bridge_Bash` 契约提醒：当宿主未提供已移除的 `TaskWait` 工具（PI-Desktop `>=0.25.1`）时，改为提示“本地常规 Bash 超 10 秒可自动转后台返回 `backgroundTaskId`，`delivery=on_settle` 时先做独立工作或直接结束本轮等待宿主自动投递，严禁轮询 `BashList`/`BashOutput`”，避免误导模型寻找不存在的 `TaskWait`；当旧版宿主（`0.24.0`–`0.25.0`）仍暴露 `TaskWait` 时自动保留兼容提示。

## 2.6.5

- **修复打断重开/历史回滚/重新生成残留旧会话状态与运行时重启后桥接工具丢失（`lib/server.js` + `lib/bridge-turn.js` + `lib/session-store.js`）**：
  - **统一分支修订与打断重开检测（`lib/server.js` + `lib/session-store.js`）**：新增 `detectBranchRevision` 并在 `validateTurnBudget` 与 `sessionFor` 中复用，统一覆盖 `userHistory` 长度缩短（历史回滚截断）、前缀差异、以及同提问重新生成/重开（结合 `turnDeliveredOutput`、`seenFullHistory`、无显式宿主键 `noExplicitHostKey` 与 `!dispatchedTurnSig && !turnOpen` 判定），消除重开后残留旧会话状态与无显式 `prompt_cache_key` 时的哈希碰撞；同时去除 `hit.inflight > 0` 跳过分支检测的漏洞，在检测到分支改写或系统指令变更时先抢占挂起工具并等待旧轮次收尾再彻底清理 `sessions`、`sessionStore`、`activeTurnState`、`knownBridgedCalls` 与 bridge 残留状态。
  - **跨重启状态持久化与中断去重精准区分（`lib/server.js` + `lib/session-store.js`）**：持久化 `interrupted`、`seenFullHistory`、`turnDeliveredOutput`（`invalidated: true` 时自动清零，兼容旧版 `sessions.json`）；仅在零输出/仅 thinking 中断后原样重发时保留 `deduplicatedRetry` 复用，已在正文、原生工具或桥接工具产出实质输出后的重开与跨重启 `session/load` 均严格隔离重建，不影响正常多轮增量、换模型与 virgin 429 重试契约。
  - **运行时退出/重启与自愈后桥接 MCP 工具不丢失（`lib/server.js` + `lib/bridge-turn.js`）**：引入独立于 `clearAllBridges` 的 `bridgeToolsByKey` 工具定义缓存并在 `ensureBridgeServer`、`ensureRuntime()`、`sessionFor`、loopback 自愈、并发热重载与 filter salvage 路径中先恢复工具定义与缺失的活跃 `bridge` 注册，防止运行时重启清空 `bridges` 后 `tools/list` 返回空列表或 `tools/call` 丢失目标 bridge；同步加固 `isCurrent()` 与 `!bridges.has(key)` 守卫，防止被新请求取代的旧轮次覆盖新 bridge。

## 2.6.4

- **修复空会话误收续接提示、丢用户文字/附件与旧媒体回流（`lib/server.js` + `lib/bridge-turn.js` + `lib/context.js`）**：
  - **延迟提交会话状态与未提交空会话全路径清理（`lib/server.js`）**：取消 `session/prompt` 发出前抢跑落盘 `hasDispatchedPrompt` / `dispatchedTurnSig` / `userHistory` 与 staged 元数据，改为在收到真实进展（正文、思考、工具调用、桥接工具入队、`usage_update(used>0)` 或非取消正常结束）后再提交；新建（virgin）会话首轮零进展失败或取消（含普通报错、429 冷却期断连/抢占、空闲看门狗发送 `session/cancel` 返回 `cancelled`）统一在外层异常出口关闭空会话、清除足迹与对应 `bridge.sessionId`，杜绝后续轮次误判复用空会话并仅发 `请继续完成上一条请求...`；补齐 `loadSession` 缺失的错误处理分支。
  - **429 与安全过滤重试按进展门控并保留全部附件（`lib/server.js`）**：区分零进展首轮与已进展会话，避免零进展首轮降级为纯文本续推而丢弃原文或图片/文档块；安全过滤零进展重试改为仅替换首个主文本块，完整保留后续图片、`resource_link` 与 `text/plain` 文本附件块（同步脱敏）。
  - **收敛 Host Reminder、保护新提问正文并统一多段用户消息合并（`lib/context.js` + `lib/bridge-turn.js` + `lib/server.js`）**：`extractHostRuntimeReminders` 仅扫描 `system` 与尾部连续 ephemeral 消息，防止历史残留 `<no_output_recovery>` / `<progress_only_recovery>` 污染后续轮次；桥接与非桥接共用 `freshTurnUserMessages`，在常规续聊及 `previous_response_id` 增量模式下均合并拆分后的连续新 `user` 图文消息；新用户提问遇 `recoveryText` 保留原文并拼接提示，纯媒体新提问不误注 `RETRY_CONTINUE_PROMPT`。
  - **压缩/分支摘要媒体边界隔离（`lib/server.js` + `lib/bridge-turn.js`）**：`trailingUserMessages`、`lastUserImages`、`lastUserDocs`、`trailingToolMessagesAfterLastUser`、`freshTurnUserMessages` 与 `incrementalPrompt` 严格受最新压缩摘要/分支摘要边界约束，阻断摘要前旧图片与文档回流，同时为增量文本保留必要的分支摘要内容。
  - **非桥接同会话排队串行化（`lib/server.js`）**：非桥接主通道（Chat / Responses 流式与非流式）按会话键串行化准备与发送（旁路/压缩/辅助请求不阻塞，排队中断连立即退出且不误伤活动轮次），避免前序首轮零进展关闭会话后排队请求向已关闭 SID 发包，或前序成功后排队请求复用过期 `prevUserCount` 重复灌图。

## 2.6.3

- **修复压缩后 PI-Desktop 原生上下文圆环冻结或消失（`lib/server.js`）**：
  - 解除 `hasInjectedCarryover` 对终态标准 `usage` 上报的阻断，使压缩并跨代携带后的对话在多工具链终态（`watermark_terminal`）与单腿纯文本终态（`measured`）都能持续向宿主刷新真实上下文水位，避免 PI-Desktop 0.25.0 底部原生圆环在压缩续聊后停滞或消失；
  - 单腿纯文本压缩续聊走精确 `measured`（不强迫用含输出的 `watermark_terminal`），避免拉高宿主校准器 `trailingRatio`；
  - 继续严格保持压缩总结旁路（`isSummarize`）、取消腿（`task.cancelled`）、1.5.0 多拍折叠水位（`usageWatermarkFolded`）、流式中间帧与工具 `park` 挂起腿的 `usage_status: 'unavailable'` 隔离，并保留 `hasInjectedCarryover` 内部诊断记录；已同步更新 `docs/USAGE-MAPPING.md`、`docs/CONTEXT-METER.md` 与回归测试。

## 2.6.2

- **账号操作修复**：补齐缺失的 `applyToEnv`，让 `agy login`、`login --status`、`logout`、`usage --json` 与常驻 ACP 进程共用代理设置。已安装 CLI 1.5.32 时无需重新下载。
- **登录状态与配额**：登录和退出后复核真实状态，区分未登录与检测失败。重新登录不会自动退出；仅在确认已登录后自动查询配额，丢弃退出或换号前的迟到结果，避免在错误中回显 CLI 的授权输出。

## 2.6.1

- **PI-Desktop 0.25 压缩与切窗**：识别轮中、已完成轮次、Codex 保留用户原文与插件备注/引导。新检查点触发 ACP 重建，旧目标、摘要和新指令各展示一次；`fresh_window` 隔离旧历史、交付、待办和 Responses 续接映射，不凭 `new_context` 工具名清空上下文。连续压缩将 `<previous-summary>` 单独限额并去重。
- **长会话请求保护**：确认使用本地 ACP 网关后，Agent 扩展可在 PI 的 `context` 阶段摘录超过原生压缩预留空间的检查点，保留稳定标识，不改写会话或工具结果。冷启动通过已有私有 IPC 核对监听地址，不新增权限。
- **计量与卡片**：按模型请求而非整轮时间隔离迟到回执。过期快照标为历史采样，压缩成功刷新 PI 预算并清除旧水位，失败恢复旧数值和采样时间。支持时按会话合并调用 `refreshContextCard`，最低版本仍为 `>=0.24.0`。
- **Responses 流式输出**：非桥接推理段独立编号，只关闭一次；不为显示速度估填标准用量。

## 2.6.0

- **官方运行时全面升级至 Antigravity CLI `1.5.32`（统一单文件 `agy.exe` + 单进程 `agy acp` 架构）**：
  - **单进程 `agy acp` 与向下兼容（`lib/core.js` + `lib/config.js`）**：官方运行时由独立双文件 `agy-acp-server 1.5.2`（`agy_acp_server.exe` + `localharness_external.exe`）迁移至统一 Go 单文件 **Antigravity CLI（`agy.exe` `1.5.32`）**，以单进程多会话并发模式 `agy acp` 运行（新建会话提速约 5 倍，消除每会话独立 worker 进程的内存膨胀）；默认运行时路径改为 `runtime/agy.exe`，同时完整保留对已存在或手动指定的旧版 `agy_acp_server.exe`（无参数启动）的向后兼容。
  - **`eagerMcpServers` 宿主工具直连桥接（`lib/core.js`）**：在 `agy.exe` 的会话参数中自动注入 `_meta.antigravity.eagerMcpServers`，确保单进程 `agy acp` 模式下 `pi-bridge` MCP 工具回交可靠直连且多会话并发路由隔离。
  - **双源安全下载与单文件原子升级（`main.js`）**：内置下载器默认走 GitHub Release ZIP 主源（`104,903,416` 字节，约 100 MB，SHA-256 `CFEAB00C4EEA88FB5FBB96E5C74BF8C55AABE5059833376B2E35DECDFEBA4570`），失败时自动回退至 GCS 直链单文件 EXE 备用源（`310,732,544` 字节，SHA-256 `BF14C83056131BBB96E0C33CE2596483664CFE94CD3702744F1644F41280902A`）；新增解压归一化（`normalizeExtractedRuntime` 将压缩包内的 `antigravity.exe` 等自动落位为 `agy.exe`）与单文件原子替换回滚，进程树清理同步覆盖 `agy.exe` 与旧版 `agy_acp_server.exe`。
  - **独立 OAuth 登录、一键退出与官方配额查询（`main.js` + `manifest.json` + `renderer/config.html`）**：适配新版 `agy.exe` 独立系统凭据存储，支持面板与命令面板一键 `agy login`、`agy logout` 及 `agy usage --json` 官方配额实时查询；检测到旧版 `~/.gemini/antigravity-acp/` 凭据时自动提醒从旧版升级的用户重新授权一次；`filterSummaryFiles`（`lib/context.js`）同步过滤 `.gemini/antigravity-cli/(brain|mcp)` 内部元数据路径，防止自动导入的 CLI 历史目录污染摘要。
  - **适配 `1.5.32` 20 变体模型目录与控制台更新（`renderer/config.html` + `lib/core.js`）**：完整支持 `gemini-4-neon`（含 `minimal`～`xhigh`）、`gemini-4-hydrogen`、`gemini-4-carbon`、`gemini-pro-orchestrator-neon`、`claude-sonnet-5-5` / `claude-opus-5-5` 等模型分组、面板快捷复制与压缩旁路候选；继续严格保持 `v2.5.2` 方案 A 用量映射契约、`v2.5.3` `max_tokens` 截断透传与 PI-Desktop `>=0.24.0` 原生会话上下文浮卡适配。


## 2.5.3

- **修复桥接模式与 Responses 端点吞掉 `max_tokens` 截断信号，并补充超长文件分段写入契约引导**：
  - **桥接与非桥接 `stopReason` 完整透传（`lib/bridge-turn.js` + `lib/server.js`）**：捕获桥接轮次（含异常自愈/安全过滤轮换续跑）`prompt(...)` 返回的 `stopReason` 并透传至终止帧：Chat 桥接不再硬编码 `finish_reason: 'stop'`（`max_tokens` 准确映射为 `'length'`），Responses 桥接与非桥接（流式/非流式）在 `stopReason === 'max_tokens'` 时准确下发 `response.incomplete`、`status: 'incomplete'` 与 `incomplete_details: { reason: 'max_output_tokens' }`（消息项 `status: 'incomplete'`），确保 PI-Desktop 宿主能识别 `outputTruncated` 截断状态而不再静默伪装成正常完成，同时保留终态真实 `usage_update` 水位上报。
  - **超长文件分段写入与防“口头预告漏调工具”引导（`lib/bridge.js` + `lib/config.js`）**：在 `pi-bridge_Write` 签名契约与内置桥接引导词中明确提醒：写超长文件（如数百行文档/代码）优先先写骨架再用 `pi-bridge_Edit`（`PUT >$:`）分段追加或由脚本落盘，以降低单次大 JSON 参数生成期长时间无卡片反馈及撞输出上限的概率，并禁止仅口头预告“准备读写/执行”却不在同一轮发出工具调用。


## 2.5.2

- **方案 A 终态真实水位对齐原生底部圆环 + 彻底根治右上角会话上下文卡片消失的 5 大根因**：
  - **方案 A：终态真实 `usage_update` 水位映射为标准 `usage`（`lib/server.js` + `lib/bridge-turn.js`）**：当非挂起终态响应（Chat 非流/流式终帧与 Responses `response.completed`）不满足 `measured` 严格单腿条件、但存在当前请求可严格归属且未被 1.5.0 多拍折叠污染（`!usageWatermarkFolded`）的真实正整数 ACP `usage_update.used`（同时排除 `isSummarize`、压缩跨代携带 `hasInjectedCarryover` 与已取消请求）时，标准 `usage` 返回 `usage_status: "watermark_terminal"`、`estimated: false`、`prompt_tokens/input_tokens = watermark`、`completion_tokens/output_tokens = 0`、`total_tokens = watermark`（流式中间块、工具挂起帧、折叠水位与无真实水位腿严格保持 `usage_status: "unavailable"` 且省略标准计数），使 PI-Desktop 底部原生圆环在每轮多工具链收尾后都能直接同步到真实的 ACP 上游水位，不再停滞在很久以前的旧值。
  - **根治右上角 `Antigravity ACP` 会话上下文卡片 5 大消失根因**：
    1. **解耦 10 分钟回执 TTL 与已确认卡片快照（`lib/meter-store.js` + `lib/meter-service.js`）**：10 分钟 HTTP 回执到期仅清理 `bound` 绑定与 `fences` 围栏，不再无故清空 `rows` 中已确认的会话展示快照；同时新增 `onMeterObservation` -> `store.syncReceipt(receipt, used, size)` 实时通道，上游水位到达时即刻落入行快照，即使回执过期后才切回对话仍稳定可见。
    2. **切换思考档位不再误清卡片（`lib/meter-store.js`）**：`modelChanged` 增设 `lastModels` 记忆与同模型 UUID/思考档位等价判定，仅调整思考强度而不切换不同模型时保持既有读数与栅栏，避免空闲改思考档位后卡片凭空消失。
    3. **压缩完成与压缩失败自动重采样恢复（`lib/meter-store.js` + `agent/budget-status-252.mjs`）**：`session_before_compact` 撤除旧样本后，`session_compact` 触发 `afterCompact: true, clearUpstream: true` 立即按压缩后上下文重采样 PI 输入预算恢复卡片显示（同时清空压缩前旧 ACP 水位），`session_compact_failed` 触发 `afterCompact: true` 恢复预算与上游水位展示（压缩钩子始终返回 `undefined`，绝不干预宿主压缩决策）。
    4. **消除热路径同步递归 `dirSize` 导致的宿主 1200ms 超时丢弃（`main.js`）**：新增 `runtimeStatus({ skipDirBytes: true })` 供 `onContextCardItems` 与 `onLoad` 热路径调用，避免遍历 `agy-acp-server` 运行时目录阻塞主进程触发宿主卡片查询超时（配置面板主动查询仍保留完整 `dirBytes`）。
    5. **消除单步短响应与卡片拉取的 IPC 竞态（`lib/meter-link.js` + `agent/budget-status-252.mjs`）**：IPC 服务端启用 `allowHalfOpen: true` 并在 `receive(v)` 落盘后再 `socket.end()`，发送端 `publisher()` 返回严格 happens-before 的 `lane.done` Promise，`after_provider_response` / `message_end` / `turn_end` / `agent_end` / `tool_execution_end` / `agent_settled` 统一等待送达确认，消除单步快速结束时卡片抢先拉取读不到样本的偶发消失。
  - **版本热隔离与兼容性**：Agent 扩展入口升级至 `agent/budget-status-252.mjs`（同步移除 `251`），继续保持最低宿主要求 `PI-Desktop >=0.24.0`，完整保留 `before_provider_request` 只读监听（防 `0.24.0` PR `#2545` 前台缓存预热误插轮次）、`<context_budget>` 剥离合并与 `Bash(timeout)` `D329` 毫秒折算保护。

## 2.5.1

- **底部单圆环收敛、修复右上角原生会话上下文卡片崩溃并消除水位读数闪烁**：
  - **下线底部插件第二圆环（`manifest.json` + `main.js` + 移除 `renderer/context-meter.mjs`）**：移除 `composer-right` 插槽渲染扩展、`renderer.extension` 权限、`rendererActions` / `rendererCallMethods` 与 `onRendererCall`，底部工具栏彻底回归 PI-Desktop 原生单一圆环，杜绝“一原一插”双环并存；插件独有的 PI 输入预算估算、宿主原生 `autoCompactAt` 自动压缩线与 ACP 上游 `used/size` 实测水位统一收敛到对话右上角 `0.24.0` 原生会话上下文浮卡与 `/acp-context`。
  - **修复 `onContextCardItems` 静默抛错与状态字段错配导致 `Antigravity ACP` 卡片不显示或误报（`main.js`）**：修正 `gateway.port()` 误调用为安全读取 `gateway.status().port`，同时修复 `runtimeStatus().binExists` 误写为 `rt.installed` 与 `acp.status().running` 误写为 `acpSt.ready` 的字段错配，并补充带真实 `createGateway` 实例的端到端回归测试。
  - **消除轮次切换与流式期间读数反复消失/闪回（`agent/budget-status-251.mjs`）**：扩展入口热隔离升级至 `agent/budget-status-251.mjs`（同步移除 `250`）；取消 `agent_start` 与 `before_provider_request` 阶段主动下发 `drop` 清空前一次样本的做法，保留上一次已确认读数直到下一条合格响应自然覆盖（仍保留模型切换、压缩前、异常中断与停机退场时的精准清理，以及针对 `0.24.0` PR `#2545` 前台缓存预热的 `before_provider_request` 只读监听防护）。

## 2.5.0

- **全面拥抱 PI-Desktop `0.24.0` 正式版（最低宿主版本提升至 `>=0.24.0`）**：
  - **下线 `v0.23.0` 宿主修复补丁与 `<0.24.0` 启发式降级代码（`agent/budget-status-250.mjs`）**：基于 `0.24.0` 原生合入的 PR `#2451`（进程内 `contextRequestId` 与 `getContextUsage().autoCompactAt`），彻底移除 `plainHeaders` / `plainOverlap` / `retirePlain` / `recoverAt` / `proving` 老宿主无 ID 启发式降级逻辑以及已下线的 `v0.23.0` 补丁专用 `setProviderContext` 死分支；扩展入口切换至 `agent/budget-status-250.mjs` 实现版本热隔离，同时清理 README 与文档中的 `v0.23.0` 一键宿主补丁指引。
  - **原生同款输入框 SVG 圆环 + `autoCompactAt` 自动压缩线（`lib/meter-store.js` + `renderer/context-meter.mjs`）**：水表管道完整透传 `0.24.0` 原生 `autoCompactAt`（正整数阈值或 `null` 关闭态）；输入框右侧插件插槽从文字胶囊全面升级为 1:1 对齐 PI-Desktop 原生 `ContextUsageInspector` 样式的 SVG 环形进度圈 + 百分比（支持绿/黄/红三档水位色、达到自动压缩线预警与窄屏紧凑折叠，零宿主补丁、升级永不失效），点击圆环即可在明细中查看宿主真实自动压缩线与 ACP 上游实测水位，同时 `/acp-context` 继续实时读取展示。
  - **接入 `0.24.0` 原生会话上下文浮卡与全局视图作用域（`manifest.json` + `main.js`，对齐 PR `#2648` / `#2650`）**：新增 `ui.contextCards` 权限与 `antigravity-acp-status` 数据型上下文卡片（导出 `onContextCardItems` / `onContextCardAction`），在对话右上角原生浮卡中按当前 `sessionId` 严格隔离展示网关运行态、PI 输入预算 / 自动压缩线与 ACP 上游实测水位，点选直达配置面板；右边栏配置视图显式声明 `scope: "global"`。
  - **补漏模型发现与运行时协同（`lib/core.js` + `lib/bridge.js` + `agent/budget-status-250.mjs`）**：`/v1/models` 补齐顶层 `display_name` 对齐 `0.24.0` PR `#2484` OpenAI 模型列表解析；同步 `pi-bridge_Bash` 契约提醒以反映 `0.24.0` PR `#2536` 本地常规 Bash 超 10 秒自动转后台返回 `job` 的行为（继续保留宿主 `D329` 毫秒折算盲区保护）；显式保留 `before_provider_request` 只读监听以向 `0.24.0` PR `#2545` 前台缓存预热声明不透明前缀钩子，保护有状态 ACP 会话不被空闲预热误插额外轮次。

## 2.4.4

- **修补宿主 `Bash(timeout)` `D329` 毫秒折算盲区与契约防呆（防止脚本死循环卡停数小时）**：
  - **盲区毫秒习惯值静默折算（`validateBridgedToolCall`）**：针对 PI-Desktop 宿主 `D329` 仅将 `> 21,600` 识别为毫秒、导致模型习惯传入的 `1000..21600` 毫秒短超时（如 `5000` / `10000` / `15000` / `20000`）被放大 1000 倍当成 `1.4 ~ 5.5 小时` 秒数的问题，在工具回交预检层自动将 `> 21600` 及 `[1000..21600]` 内的整千/半秒毫秒习惯值还原为 `1..21600` 秒（`15000` -> `15` 秒），同时 100% 原样保留 `600` / `900` / `1200` / `1500` / `1800` / `3600` / `7200` / `9000` / `18000` / `21600` 等常规分钟与半小时/整小时长编译秒数，并自动清理 `timeout: null` / `runInBackground: null` 避免触发宿主参数类型异常；
  - **工具签名契约明示（`summarizeToolSignatures`）**：在 `pi-bridge_Bash` 契约提醒中明确标注 `timeout` 单位为秒（默认 `60`，范围 `1..21600`，切勿传毫秒），确保脚本死循环能在数秒至数十秒内命中宿主原生 `TOOL_TIMEOUT` 自动终止并由模型自愈重试。

## 2.4.3

- **直接复用 PI-Desktop 宿主原生预算提醒与恢复机制（兼容 `v0.23.0` 与最新 `main`）**：
  - **双版本原生提醒无损透传（`extractHostRuntimeReminders` + `mergeMessageSections`）**：打通宿主两级 `<context_budget>` 预算提醒与 `new_context` 换窗工具协同，以及 `<no_output_recovery>` / `<progress_only_recovery>` 自动续推提示；在工具回交挂起恢复与会话续接（`resume`）时按会话去重透传 `<context_budget>`（压缩后自动重置），每次触发原样透传恢复提示，解决 `v0.23.0` 续话时静默丢失动态提醒的问题；
  - **末尾临时提醒豁免与防误触 Steering / 防误重建会话（`isHostEphemeralReminderMessage` + `computeSystemSignature`）**：识别最新 `main` 在自定义端点追加的请求级末尾 `role:"user"` 临时提醒，避免在工具回交续跑、重试批量提取与新轮判定中误触发用户打断（`session/cancel`）或错误续推提示；`computeSystemSignature` 与 `keyFor` 自动剥离 `<context_budget>`、`<no_output_recovery>`、`<progress_only_recovery>`、`<resumable_delegations>` 及 `tool_activation` 动态片段，防止宿主按轮次挂载/移除提醒时误判系统指令变更而销毁活跃会话；
  - **裁剪重复自建引导**：移除 `formatCompactionCheckpoint` 中与宿主原生 `<context_budget>` 重叠的预算说教文案，仅保留宿主尚无原生替代的 `TodoWrite` 跨压缩进度锚定、防跨压缩重复作答、纯文本摘要护栏及校准水位隔离。

## 2.4.2

- **长任务多轮压缩防复读、结构感知摘要裁剪与客观动态预算态势（无硬门限强制收敛）**：
  - **双层防跨压缩重复回答用户中途追问（`SUMMARY_GUARDRAIL` + `extractAssistantLeadReply` + `flatten`）**：压缩总结护栏明确要求将已答复的用户轮中疑问归入 `Done` 并注明「已答复用户」而非留在 `Next Steps`；主对话重建时自动检测被 24KB 近期工具滑窗挤出的本轮开局助手答复并显式保留摘录，同时在纯摘要续推且含历史提问脉络时附防重复作答提醒；
  - **结构感知 `<summary>` 分级裁剪（`clipCompactionSummary` / `compactSummaryDoneBlocks`）**：当超长多轮摘要超出预算时，优先淘汰 `<read-files>`、将 `<modified-files>` 收敛至最近 12 项并折叠中间历史 `Done` 条目（保留首 2 项与末 4 项），严保 `Goal`、`Constraints`、`In Progress`、`Key Decisions` 与 `Next Steps` 不被传统中段截断抹除；
  - **`TodoWrite` 持久化锚点与防退回第一步 / 防零结项改写漂移（`advanceTurnTodoState` + `session-store.js` + `parkToolCall`）**：实时拦截并持久化当前用户轮次内的 `TodoWrite` 初始主线（`baseline`）与最新快照（`latest`），自动过滤报错调用与已完结前序轮次旧快照，并在压缩旁路与续接提示中同步真实完成进度、连续跨压缩零结项停滞提醒及零进度反复改写漂移对照；
  - **客观动态预算遥测与校准水位隔离（`formatCompactionCheckpoint` + `computeHasInjectedCarryover`）**：不设硬门限或强制收敛，按需提供单轮压缩次数、话题累计压缩次数（`sessionCompactionCount`）、本轮已运行耗时（`turnStartedAt`）与待办完成增量，交由模型根据任务真实体量动态判断预算档位；无 `TodoWrite` 且前 1~2 次短时常规压缩仍保持 100% 静默，一旦注入检查点遥测即同步隔离宿主 `ContextEstimateCalibration` 水位校准。

## 2.4.1

- **彻底消除压缩总结旁路与主对话轮的 `400 CONTEXT_BUDGET_EXCEEDED` 硬门限报错**：
  - **运行态 `Task` / `TaskWait` 轮询过滤（`isTransientTaskPoll`）**：排除宿主异步 `Task` 后台启动回执（`Delegation <id> started: the <agent> subagent is working in the background...` 及 `status: "running"`）与 `TaskWait` 未完成轮询/中断状态（`Still running after ...: 0/N finished`、`Interrupted by new user input...`、后台任务 `timeout` 空快照），避免长耗时子智能体多次 `TaskWait` 轮询将非终态心跳误计入子代理交付保护区触发预算溢出；
  - **主对话与重放全链路自适应裁剪（`collectDeliveries` / `boundDeliveries` / `recentContext` / `flatten`）**：将普通全量重放安全上限提升至 `240,000` 字符 / `384,000` UTF-8 字节（兼容宿主 `@session` 大体积跨会话引用与多字节中文输入）；单篇超 `96K` 字符 / `216KB` 子代理长报告自动保留首尾关键结论并附显式省略标记（`64K` 字符 / `144KB`），同轮多份报告合并超限时按比例保留各自首尾结论，总重放超限时按「近期普通交互 -> 子代理交付 -> 当前内联大附件」分级收敛，不再向前端抛 `CONTEXT_BUDGET_EXCEEDED` 中断正在执行的会话；
  - **压缩总结旁路自适应打包（`flattenSummarization` / `collectSummaryDeliveries`）**：在压缩总结旁路中将超 8 项或超 `96K` 字符的子代理交付报告及紧预算下的近期工具因果组按剩余预算自适应裁剪与时序淘汰，同时优先按 `[User]:` / `[Assistant thinking]:` / `[Assistant tool calls]:` / `[Tool result]:` 方括号行首标记拆包 `<conversation>` 转录、避免代码或配置块中的裸 `user:`/`system:` 误切分；
  - 注入顶层纯文本摘要模式护栏（`SUMMARY_GUARDRAIL`，严禁调用 `view_file` / `run_command` / `invoke_subagent` 等内置或 MCP 工具）与专用催答提示（`SUMMARIZE_NUDGE_TEXT`），压缩总结请求在 `prompt()` 中旁路全局 `limiter` 排队防死锁，并在 `promptNonBridgedWithRecovery` 中支持尚未输出摘要正文时针对 `EMPTY_RESPONSE`、安全过滤误报（自动脱敏 + 合规工程声明）、`RUNTIME_RELOAD_LOST_SESSION` 与 `ACP_CONNECTION_LOST` 自动轮换全新临时会话重试。
- **压缩总结旁路与压缩后跨代携带（Carryover）的宿主校准水位隔离**：
  - 当请求为压缩总结旁路（`isSummarize`）或压缩重置后网关额外注入了宿主消息数组之外的历史目标脉络/子代理交付（`hasInjectedCarryover`，含同会话后续续推轮次）时，响应标准 `usage.usage_status` 保持 `'unavailable'`（不向宿主 `ContextEstimateCalibration` 上报包含跨代携带与 ACP 系统提示开销的膨胀 `input_tokens`），杜绝压缩后校准倍率飙升至 `2.5x` 诱发过早连环压缩；同时保留 `x-antigravity-acp-context-id` 与 `acp_context` 真实上游水位观测；
  - Agent 扩展入口切换至 `agent/budget-status-241.mjs`，避免 `2.4.0 -> 2.4.1` 覆盖安装时命中旧版 ESM 缓存。
- **新增子智能体面板风格的「压缩总结旁路请求」模型与推理强度配置（`renderer/config.html`）**：
  - 在配置面板「模型与思考」分组内新增双列并排的**模型**（可搜索下拉面板、支持实时 `models:list` 同步、离线内置虚拟模型兜底、自定义/已存模型保留）与**推理强度**（`与会话一致`、`不传递`、`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`）选择器，默认均保持**与会话一致**（`""`）；当配置的旁路模型在当前运行时不可用或切换失败时自动回退至当前会话模型继续完成总结。
- **压缩续接解耦与常规压缩静默化**：
  - 移除压缩摘要重放时默认注入的 `TodoWrite` / `scratch` 等宿主特定工作流提示：单轮请求前 1~2 次常规压缩保持 100% 原生静默续接（对齐 Claude Code / Codex 自然续接体验，避免未激活按需工具误调或过早草率收尾偏置），仅在同一用户请求轮次内连续触发 `>= 3` 次压缩时附带与具体工具及 `AGENTS.md` 无关的纯客观防重复全读提示。

## 2.4.0

- **升级默认官方 `agy-acp-server` 运行时依赖至 `1.5.2` 与版本热隔离**：
  - 内置官方运行时包默认升级为 `agy-acp-server-1.5.2-windows-x86_64.zip`（`105,407,645` 字节，SHA-256 `5CBADD4F4DF698572473D8890FC26EC2DC1724501F06E3A963941DAEC2BD21D6`）；
  - 扩充 `KNOWN_RUNTIME_EXE_BYTES` 精确识别已装 `1.3.0`（`81,437,336` 字节）、`1.5.0`（`58,314,376` 字节）与 `1.5.2`（`58,368,800` 字节），支持面板一键平滑原地升级；
  - Agent 扩展入口切换至 `agent/budget-status-240.mjs`，确保 `2.3.9 -> 2.4.0` 就地覆盖安装时不命中旧版 ESM 闭包缓存。
- **适配 `1.5.2` 新模型家族（`gemini-4-neon` / `gemini-4-hydrogen`）、`-extra_high` 与 CCPA 档位对齐及 `configOptions` 目录**：
  - 完整适配 `1.5.2` `model_selection.py` 新增的 `_HIGH_XHIGH_MEDIUM_LOW` 档位组合与 CCPA `gemini-3.5-flash` 三档映射（`extra-low` -> `low`、无独立 `medium` 时的 `-low` -> `medium`、`-high` -> `high`），将线级 `-extra_high` / `-extra-high` 双向归一化为标准 `xhigh` 思考档位，并在 `resolveModel` 下发 `session/set_model` 时严格保留运行时真实 wire ID（虚拟家族按 `effort` 就近选档，显式具体变体 ID 仅允许同档位线级别名映射、绝不静默降级至其它档位）；
  - 新增 `ingestSelection` / `ingestConfigOptions` 同步解析 `session/new`、`session/load`、`session/resume` 返回的 `configOptions` 与流中 `config_option_update` 通知，补齐模型家族标准显示名，配置面板新增 `gemini-4-neon` 快捷复制按钮。
- **会话恢复／桥接轮中切模一致性与 JSON-RPC `-32602` 快速失败**：
  - 对齐 `1.5.2` sidecar `model_id` 持久化行为：在 `session/load`、`session/resume`、`session/new` 与热重载恢复（含共享辅助会话 `auxSession`）后同步 `models.currentModelId`，消除冗余 `session/set_model` 往返与状态漂移；桥接工具回填请求中途切换模型／思考档位时先校验目标模型，再有序取消挂起旧轮次、切换会话模型并续接工具结果；
  - `switchModel`、`applyModel`、`sessionFor`、热恢复（本地回环断连与并发冲突 `session/load`）以及 `bridge-turn` 遇到 JSON-RPC `-32602`（当前认证方式下模型不可用）时自动吸收 `error.data.availableModels` 刷新目录并以 `MODEL_SWITCH_FAILED` 立即透传失败（绝不误判为进程异常重启运行时，亦不在旧档位模型上静默降级重试或发送请求）。
- **`1.5.2` 流式取消合成块抑制、断连终态分级恢复与合成错误块拦截**：
  - 静默过滤 `1.5.2` 取消/抢占轮次追加的合成 `"\n\nThe request was cancelled by the client."` 消息块，保留取消前已生成正文增量，防止合成提示流入客户端或写入历史上下文；
  - 识别 `_rebuild_session_agent` 重建失败后输出的 `"Agent connection was lost and could not be re-established:"` 终态消息块（该路径在 `1.5.2` 中已移除底层会话但正常返回 `end_turn`），立即驱逐失效会话映射与 `sessionStore` 足迹并直通退出内层重试：仅当整轮尚未产出任何正文、思考块或工具调用活动时自动触发 `RUNTIME_RELOAD_LOST_SESSION` 同轮无感重建会话续接，一旦当前轮／当前拍已有正文、思考或工具活动则以 `ACP_CONNECTION_LOST` 终止并阻断内层重放，严防重复执行工具副作用或拼接重复输出；
  - 对齐 `mcp_errors`、`browser_subagent`（`chrome-devtools-mcp` 启动失败精确合成块）、`quota_errors`（`QUOTA_EXHAUSTED` / `Usage Limit Reached` 周期配额耗尽，即使前置思考块也转为终态失败并跳过短周期 429 冷却重试）与 `api_errors` 清洗文本分类。
- **上下文压缩预算收敛、轮中挂起抢占与输出预留对齐（修复频繁压缩与压缩后高起点循环）**：
  - 新增 `reportedMaxTokens` 配置项与面板控件（默认 `0` 通告 `32768`，范围 `0..262144`）：由于 ACP `session/prompt` 不受客户端 `max_tokens` 截断，默认通告 `32768` 可消除 PI-Desktop 按 `min(maxTokens, 25% * contextWindow)` 扣减 `64,000` 输出预留的惩罚，使 `256K` 窗口下宿主自动压缩线从 `172,800` 恢复至 `200,908`（刷新模型列表保存后生效）；
  - 收敛跨压缩代际携带的历史交付预算（`boundCompactedDeliveries`）并统一字符+UTF-8 字节双预算契约：按 `deliveryKey` 时序去重并保持原始完成次序后，压缩检查点之前的历史子代理交付限制为至多 2 项、`32,000` 字符 / `96,000` UTF-8 字节（压缩后出现新交付时合并上限 `48,000` 字符 / `128,000` UTF-8 字节）；未压缩当前代单项与同轮批次总计上限均为 `96,000` 字符 / `216,000` 字节（至多 8 项）；摘要平铺上限 `108,000` 字符 / `324,000` 字节，普通全量重放整包上限 `196,000` 字符 / `232,000` UTF-8 字节；超限时在写足迹、清挂起项、`session/cancel`、`session/load` 或 `session/new` 前预检快速抛出 `CONTEXT_BUDGET_EXCEEDED` 并按端点协议发送合规错误终帧（零未注册会话泄漏、零误杀在途挂起轮次）；
  - 严格对齐 PI-Desktop `session-context.ts` 分离 `isBranchSummary` 与 `isCompactionSummary`：非截断型分支回归摘要（`BRANCH_SUMMARY_PREFIX`）保留共享祖先前缀与主线会话复用（不触发压缩重建、不误截断历史、不覆盖主线 `compactionSig`），同时排除在人类 `userTimeline` 与 `userAnchors` 之外；补齐 `/v1/responses` `previous_response_id` 持久化检查点、增量工具回填（含无 `tools` 续推回填与 `hydrateToolMessages`）及多轮续话路由；
  - 提升 `bridge-turn` 中 `hasCompactionChanged` 的抢占优先级至挂起与单通道在途分支，区分 `self` 子代理独立检查点与父通道压缩续推，按 `explicitHostKey` 严格隔离跨会话摘要抢占与通道复用并过滤 `\"continue?\"`/`\"Please continue\"`/`\"继续一下\"` 等通用短句锚点，且将 `bridge.openRounds` 全生命周期纳入 `try/finally` 保护；
  - 统一 `server.js` 会话持久化入口至 `persistSessionEntry` 与 `invalidateSessionFootprint`（超时/断连/切模重建时保留 `userTimeline`、`recentDeliveries`、`explicitHostKey`、`responseCheckpoints` 并跳过失效 `session/load`），按会话键串行化 `sessionFor`，将 `stagedCompactionSig` / `stagedSystemSig` / `stagedUserTimeline` / `stagedDeliveries` 绑定至单次请求上下文并在 `prompt` 首次派发（`attempt === 0`）核验会话归属后原子提交；`session/new` 与辅助会话异常后立即 `closeSession` 回收未注册会话，Chat/Responses 流式错误统一发送合规终态帧与 `[DONE]`；共享辅助会话 `MAX_AUX_USES` 下调至 `6`；
  - 新增**单轮用户请求压缩轮次软性态势提示（Per-Turn Compaction Round Accumulator）**：跟踪自当前用户请求轮次首条提问起累计触发的上下文压缩轮数（排除轮中打断/补充指令与无新压缩的系统指令/切模重建，跨会话失效重建与网关重启持久化保持，完整收尾后进入下一轮新提问自动归零），在重放 `=== 历史阶段压缩摘要 (Compaction Summary) ===` 专段内注入非阻断式压缩轮次态势提示，辅助 Agent 自主调节读取粒度与收敛节奏、避免压缩失忆空转而不设硬门限阻断。

## 2.3.9

- **正式 0.22.0 官方输入框工具栏上下文计量插槽**：不占用内置圆环，不弹常驻浮条，无需输入命令或修改原版 PI；最近 PI 输入预算估算与该步 ACP 原始水位分列，未知不填零；长工具链期间原生圆环按契约停在上一单腿样本，由本控件持续显示实时增长的 PI 输入预算估算与上游水位。见 [使用说明](docs/CONTEXT-METER.md)。
- **就地升级热隔离与自定义端点切模归属栅栏**：Agent 扩展入口切换为版本隔离路径 `agent/budget-status-239.mjs`（规避 `2.3.8 -> 2.3.9` 就地覆盖时宿主 `factoryCache` 命中旧闭包），新增显式授权 `renderer.extension`（仅放行自有 `readContextMeter`）；兼容自定义端点 `session:modelChanged` 行 UUID 切模通知并结合回执签发时序头（`x-antigravity-acp-receipt-issued-at`）精准隔离切换前在途旧请求，切换后新轮次立即恢复显示无需等待 10 分钟。
- **本地回环／代理断连（`127.0.0.1:<port> connectex`）与 180 秒重试死锁自愈**：识别 `agy_acp_server.exe` 内部回环代理或系统代理断连后自动强制刷新实时系统代理、重启运行时并执行 `session/load` 热恢复（若会话足迹已丢失则自动回退 `RUNTIME_RELOAD_LOST_SESSION` 全量历史续接）；修复多工具并发（如 28 个工具）180 秒静默重试撞上僵尸会话锁的死锁，自动回收卡死会话、仅重放干净尾部工具批次并过滤宿主插话跳过占位符。保留 `2.3.8` 网关、`/acp-context` 与可选兼容能力。

## 2.3.8

- 移除常驻状态浮条。`/acp-context` 按需显示 PI 输入估算和本次 HTTP 请求的 ACP 水位，两种口径不相加。
- 两种 OpenAI 协议传递原始水位及临时本地回执；标准用量仍只使用可信、范围匹配的单次实测。
- 可选的 PI 0.22.0 原生菜单源码适配复用同一个圆环，显示宿主实际预算、自动线和上次压缩前读数；不改压缩决策。原版 PI 安装包不被插件修改。

## 2.3.7

- 显示 ACP 请求的宿主预算，并在压缩开始时标示压缩前估算。保留原生占用环和压缩保护。
- 取消时不再把未确认的输入或工具增量写回会话；精确匹配的单工具文本回填重试，不再把整段已交付工具历史重复注入 ACP。
- 网关等待提示不再写入模型思考。Windows 长等待启动器通过宿主自带参数避免每 180 秒重启同一请求，不禁用看门狗或用户停止。

## 2.3.6

- **修正 usage 映射，不改宿主**：上下文占用不再写入标准输入后重复计入输出。仅透传完整、未拆分且作用域无歧义的终态计数；其余省略标准用量，不用估计值污染宿主校准。
- **累计分项保持原义**：整轮输入／输出／缓存保留在 `acp_turn_usage` 诊断字段，不再比例分摊缓存或把累计输出减去估计值结算到末步；显式零与字段缺失分开处理。
- **修复正文交付**：Chat 挂起交付工具调用时不重复发送已经流出的正文，防止历史被额外放大；两种 API 的跨请求迟到正文按成功交付游标保留，完整回填后按顺序补发，部分回填和新代际不串正文。
- **同条件验证**：两种 API 的普通／旧版／新版 18 组实际网关与现有宿主运行时离线对照，两个阈值场景消除旧映射的额外压缩触发。稳定输出场景没有触发，且新版估算不保证总比旧版低。
- **兼容与限制**：工具链没有可靠逐步计数时，宿主使用本地历史估算，token/cache UI 可能缺失或显示 0；不代表真实用量／命中为零。不修改宿主、历史样本、模型绑定或窗口通告，不承诺固定工具次数。详见 [usage 映射说明](docs/USAGE-MAPPING.md)。以上规则取代 2.3.2／2.3.3 关于标准 usage、缓存比例分摊和累计输出结算的旧说明。

## 2.3.5

- **默认通告 256K**：`reportedContextWindow=0` 通告 `256000`（`gpt-oss-120b` 保留 `131072`），保留非零自定义值。
- **精简相关说明**：同步模型设置、面板和文档；历史水位骤降已确认由上游 256K 预算触发内部摘要。

## 2.3.4

- **真正关闭默认人为等待**：`highContextThrottleMs` 默认从 2500 改为 0；大上下文连续工具回填不再默认每步等待 2.5 秒。保留用户显式配置的非零值，原有 429 退避和取消机制不变。
- **可关联的上下文诊断**：`[acp-diag]` 分别记录官方原始 `used/size`、桥接处理前后数值与待计增量、终态累计输入；每个事件带匿名会话/通道/轮次 ID，避免并发日志张冠李戴。只诊断，不钳高回落值或按 256K 强制重建。
- **分步耗时诊断**：区分宿主往返、本地回填处理、显式微节流，以及回交后至首次可见模型活动的等待；不把这些指标当成纯工具执行时间或纯模型生成速度。新诊断不记录提示词、工具参数/结果或报告正文。
- **纠正容量与旧更新说明**：模型目录的 1M 是按模型系列声明的窗口，不是稳定满载验收；删除面板“满血、不提前压缩、固定 78～88 万”的保证。2.2.7 曾写“已取消默认微节流”，但配置默认值未落实，此版才真正修正。
- **针对性测试**：增加默认关闭/显式开启、跨 256K 的多步桥接、原始水位回落、计量口径、日志隐私和耗时分段回归。测试使用合成 ACP 与本地 HTTP/SSE；不把模拟通过写成官方 1M 长会话已验收。

## 2.3.3

- **修复上下文保真缺口**：共享纯函数模块统一处理真实用户意图、宿主子代理回调、工具调用/结果配对与有界裁剪；首轮目标不再被最近 40 条索引挤出，近期完整交付跨压缩/重启保留，显式修改历史时隔离旧分支。
- **清理摘要路径噪音**：仅在 read-files / modified-files 列表中过滤内部 brain、scratch、MCP 路径，去重并限制数量/长度；普通正文与用户明确路径不按文件列表规则删改。
- **保护摘要输入**：识别打包对话中的关键用户指令，优先压缩大工具输出；报告保护区超过预算时返回 CONTEXT_BUDGET_EXCEEDED，不静默截掉报告中段。保留有界，不承诺无限无损。
- **补齐输出用量**：桥接工具参数及实际收到的思考/正文参与步骤估算；最终官方累计输出扣除此前已上报部分，避免重复计数；估算输出标记 output_estimated。
- **独立审查后的定向修复**：大工具参数按预算裁剪并保留调用/结果；上游 load/resume/切模型失败时保留本地目标与交付；历史内容修订优先于系统更新清理旧分支。补齐碎片化流式计量、思考档位保存校验和 Chat custom 调用参数，7 个新增失败复现修复后通过。
- **诊断而非掩盖**：官方上下文大幅回落增加日志，不强制单调钳制或据此重建。约 1 token/s 和零推理仍可能受宿主计时、上游未暴露思考影响。
- **配置与文档**：补 minimal / xhigh 默认思考选项，删除重复上下文组装逻辑，更新旧 TODO，补充 [核验结论、预算/隐私边界、账号风险与一句话子代理建议](docs/CONTEXT-AND-RISK.md)。不修改宿主或已安装插件。
- **验证范围**：新增合成上下文与真实本地 HTTP/SSE 回归，覆盖两份长报告、首轮目标、连续压缩/重启、分支隔离、文件清单、调用配对及桥接统计。安装后的真实长会话与官方异常水位原因仍待验收。

## 2.3.2

- **轮中多步工具实时无放大水位追踪与官方 `1.5.0` 水位回写对齐（修复右下角上下文标签“一动不动”与宿主校准器 `4.0x` 虚警）**：
  - **桥接轮中每步实时平滑递增（零人为倍率放大）**：在 `session/prompt` 挂起执行多步宿主工具期间，网关实时按真实无放大 Token 数累加本轮输入提示词、模型思考/正文/工具参数及宿主回填的工具输出（含多模态图片增量），并在每次 `park()` / 流式增量 / `finish()` 时实时上报 `baseContext + pendingDeltaTokens`（严禁在插件侧乘任何校准倍率，彻底避免 `sidecar.js` `recordContextCalibration` 正反馈爆炸）；
  - **两阶段工具结果增量保护（杜绝回填后水位倒退）**：区分“调用前待定增量”与“刚回填待下一拍消费的工具输出增量”，当 `1.5.0` `_stream_live_step` 在 `item.resolve` 后延迟吐出上一拍模型调用的 `usage_update` 时，精准对齐上一拍基准并保留刚回填的工具输出增量，杜绝下一步 `park()` 水位回退；
  - **`1.5.0` 终态 `PromptResponse.usage` 与漏帧折叠 `usage_update` 自动展开及持久化回写**：当 `session/prompt` 完结返回 `PromptResponse.usage` 或因 WebSocket Message 2 竞态触发多拍累加的 `usage_update`（如两拍叠成 `380K`）时，结合本轮实际模型调用拍数自动展开还原为单轮真实上下文水位，立即写回 `stats.contextUsed`、`owner.contextUsed` 与 `sessions.json`，使宿主 `trailingRatio` 稳定保持在健康的 `1.0x ~ 1.3x`；
  - **多步累计 `cached_tokens` 真实命中率比例钳制**：当多步回合累计 `cachedReadTokens` 超过单轮 `prompt_tokens` 水位时，按 `cachedReadTokens / turnInputTotal` 真实命中比例缩放钳制，避免虚报 100% 缓存命中。
- **上下文连续性、工具多模态回填与上游误判自愈增强**：
  - **专用高保真压缩摘要序列化器（`flattenSummarization`）**：为宿主上下文压缩请求提供独立 `108,000` 字符预算的高保真平铺通道，完整保留前序 `<summary>` 检查点与末尾压缩指令；跨多次压缩持久化保留用户历史提问脉络（`userTimeline`）；
  - **工具回填本地截图白名单兜底与 HTTP 会话亲和增强**：当子代理/模型未勾选视觉导致工具图片退化为 `Image file <path>` 占位文本时，在受控工作区与粘贴缓存白名单内安全补齐图片块；支持 HTTP 会话亲和头与 `configuration_update` 动态思考档位切换；
  - **上游安全分类器误判双层自愈**：对本地工程调试指令触发的上游误判拦截（如 `PROHIBITED_CONTENT`），自动执行会话内安全工程声明重试，若历史轨迹持续中毒则自动轮换纯净会话并脱敏续接。

## 2.3.1

> **⚠️ 旧版（≤ v2.3.0）升级必读：刷新 PI-Desktop 模型列表中的旧 `200,000` 上下文缓存**
> 本版本起网关默认如实上报原生 `1M` 窗口（Gemini `1,048,576` / Claude `1,000,000`），不再在插件侧硬钳制为 `200,000`。但 **PI-Desktop 仅点击「获取列表」不会自动覆盖右侧已添加模型的旧上下文数值**：
> 1. 打开 **PI-Desktop 设置 → 模型**，进入你的 Antigravity 服务编辑页并点击 **「获取列表」**；
> 2. 将已添加的模型**取消勾选后再重新勾选**（或展开模型高级设置，手动将上下文窗口改为 `1048576` / `1000000`，日常长任务省流防慢则推荐设为 `262144` / `200000`）；
> 3. 点击 **「保存服务」** 即可生效。

- **与 PI-Desktop 原生上下文与自动压缩（Compaction）逻辑深度对齐**：
  - **默认如实上报模型原生上下文窗口（`reportedContextWindow: 0`）**：将默认上报策略由硬钳制 `200,000` 调整为如实上报各模型家族原生真实窗口（Gemini 系列 `1,048,576`、Claude 4.6 系列 `1,000,000`、GPT-OSS 120B `131,072`），并对旧版自动固化的未标记默认 `200000` 执行一次性平滑迁移，把上下文容量与自动压缩触发时机完全交还 PI-Desktop 模型列表与会话设置驱动；
  - **根治工具链中途压缩（含挂起 `Task` 子代理与跨端摘要）无限连环压缩死循环**：修复在长工具循环中途触发宿主自动压缩后，续跑请求因末尾为 `function_call_output`（`isToolTurn`）或桥接仍挂起 `Task` / 跨模型摘要未抢占而直接回填进膨胀旧会话，以及新建/重建会话前未清零旧会话高水位 `stats.contextUsed` 导致每步工具重复触发压缩的核心缺陷；
  - **工具轮压缩重放尾部输出保留**：增强 `flatten()` 与 `normalizeMessages()`，当压缩检查点后紧跟待续推的工具调用结果（含最后一条 `user` 消息本身即为 `<summary>` 压缩摘要的场景）时，自动将摘要归入 `Compaction Summary` 专段并在管道安全预算内保留尾部已执行的工具名称与输出内容（超长项自动头尾裁剪防截断）；
  - **修正 `mergeTurnUsage` 上下文快照合并与跨轮隔离**：同轮催答或多步合并 `PromptResponse.usage` 时，`inputTokens` 与 `cachedReadTokens` 取最新非零上下文快照（仅累加输出与思考 Token），消除输入用量翻倍虚高；桥接续流轮次同步透传本轮 `turnUsage` 并在完结后清理，杜绝跨轮次明细串染；
  - **优化配置面板三步初始化引导**：在「3. 在模型面板中添加使用」端点配置步骤中新增模型列表上下文窗口与自动压缩两档耦合推荐说明（原生 `1M` 超长上下文 vs 日常 `200K~256K` 均衡省流防慢），并将旧版升级刷新模型缓存步骤独立归档至更新报告与说明文档，同步更新快捷复制按钮至最新模型矩阵。

## 2.3.0

- **升级 Google 官方 `agy-acp-server` 运行时至 `1.5.0` 并完成全链路兼容**：
  - 更新内置官方运行时包描述至 `agy-acp-server-1.5.0-windows-x86_64.zip`（约 101 MB，SHA256 `6163F6B59B381BAE419652DBAE167BC8CDA0EF29D665C0BA8AF3D8C7FDDD8867`，内建 Python 3.14 运行时）；
  - 修复 Windows 下在线升级已有运行时（如 `1.3.0 → 1.5.0`）的文件锁与并发竞态：采用暂存目录完整性校验解压、`AcpRuntime` 维护态锁定（阻止在途连接重拉旧进程）及同盘目录原子替换与失败自动回滚，并写入 `runtime-meta.json` 版本清单；
  - 配置面板新增已装运行时版本检测与一键升级提示（精准识别旧版 `1.3.0` 与新版 `1.5.0`），并展示账号订阅等级（如 `Google AI Ultra`）；
- **适配 ACP `1.5.0` 新增协议能力与真实 Token 计量**：
  - 接入 `1.5.0` `PromptResponse.usage` 单轮真实 Token 统计（`inputTokens`、`outputTokens`、`thoughtTokens`、`cachedReadTokens`），输出标准 OpenAI `cached_tokens` 与 `reasoning_tokens` 明细并写入用量账本，同时保持 `usage_update` 上下文窗口占用优先以确保 PI-Desktop 进度条准确；
  - 修复恢复会话或切换模型时 `usage_update` 初始 `used: 0` 覆盖既有非零上下文占用的边界问题；
  - 按需协商 `1.5.0` `_meta.antigravity.mcpMaxOutputBytes`（默认 256 KB，消除宿主工具桥 `Read`/`Grep`/`Bash` 输出超过 ~2 KB 被截断落盘的问题）及多根目录 `additionalDirectories` 工作区透传，并对旧版运行时保持 100% 向后兼容。

## 2.2.7

- **主子 Agent 多通道物理隔离（彻底解决 Carbon 与 Hydrogen 互相排队与 switchModel 剧烈震荡）**：
  - 同一工作区下主代理与子代理（如 Task / nuaa-zxh）自动分道隔离（Dynamic Lane Partitioning），为子代理分配独立底层 ACP Session ID 与独立并发锁；
  - Carbon 归 Carbon、Hydrogen 归 Hydrogen，彻底消除主子代理交替调用导致的频繁 `switchModel` 与上下文缓存失效，主子代理实现真正并发并行执行；
- **MCP 跨键路由与会话重绑失配修复（消除“没有等待中的桥接轮次”）**：
  - 修复 `parkToolCall` 中 URL 键参数解析与跨 key 复用同一 sessionId 时的桥接失配缺陷，建立三级安全回退路由，彻底解决连续工具调用报“没有等待中的桥接轮次”问题；
- **P1 流控死锁闭环（反转全局并发槽与会话锁等待层级）**：
  - 严格调整为 `serializeSessionPrompt(sid, () => limiter.run(...))`，禁止未获取会话锁的请求提前占用全局并发槽，根除循环死锁与队列超时；
- **P2 轮次对象泄漏（openRounds）清理**：
  - 统一工具回填中未匹配工具重发、部分工具回填二次挂起、中断取消等全部提前退出分支的 `closeRound` 生命周期管理，消除轮次对象内存堆积；
- **移除默认人为微节流（裁剪冗余延时）**：
  - 勘误：当时计划把 `highContextThrottleMs` 默认设为 0，但配置层仍为 2500ms；默认关闭实际在 **2.3.4** 落实，显式配置值仍保留。

## 2.2.6

- **长轮次防假死、协议纯净保活与上下文压缩精准协同体系**：
  - **彻底清除假思考文本（消除假死与多重思考折叠框）**：修复等待首个响应时向流中下发伪造 `reasoning_summary_text` 文本导致界面出现多重「思考」气泡与 32s 停滞假死现象的问题；空保活帧严格只发纯协议层事件（`response.in_progress`），绝不向客户端推送虚假思考内容；在正文（`text`）输出前显式调用 `closeReasoning()`，彻底解决思考块与正文粘连和未闭合问题；
  - **动态时间戳过滤（杜绝无故销毁重建会话）**：修复 `computeSystemSignature` 未过滤宿主每轮动态时间戳（`<ADDITIONAL_METADATA>`、`current local time`）导致正常续话被误判为指令变更而暴力调用 `closeSession` 的严重缺陷，锁定服务端 KV Cache 并杜绝重放历史产生的几十秒 TTFT 延迟；
  - **在途状态与工具回填会话保护**：严格限制重置范围，处于工具回填（Tool Turn）或在途执行（`inflight > 0`）状态时坚决不执行会话重置，避免工具续流被截断打崩；
  - **上报上下文窗口可调（`reportedContextWindow`）**：破除网关硬编码上报 1M（1,048,576）窗口导致的 PI-Desktop 自动压缩无法触发问题（PI-Desktop 侧需达 90% 才会触发压缩，硬编码 1M 需累积 90 万 Token）；默认上报 `200,000` Tokens，可在面板灵活设置（设为 0 可保留原生 1M），让长会话在 ~180k Tokens 时如期触发阶段性压缩与界面提示；
  - **阶段压缩自动感知与全量无损重播**：网关在接入请求时精准识别宿主压缩标记（`<summary>`、`# Resuming from a compaction` 等），一旦检测到会话发生压缩，主动重置底层 ACP 会话并重新执行 `session/new`，将宿主包含子 Agent 准则与工具约束的完整系统指令（System Instructions）再次置顶注入，并在压缩摘要上方生成显著的 `[!IMPORTANT]` 提示，彻底解决模型在长轮次或压缩后「忘记子 Agent、丢失提示词、胡乱调用自带工具」的痛点；
  - **防长轮次偏航与日志窥探约束**：在桥接工具引导词中严密声明会话由 PI-Desktop 统一托管，严禁模型自行编写脚本窥探本地内部 `transcript.jsonl` 日志，确保工具调用行为严格受控；
  - **桥接挂起防死锁与自愈恢复体系（消除 `MUTATION_RETRY_BUDGET_EXHAUSTED` → `AGENT_BUSY` 死锁）**：
    - **可挂起并发槽位租约（Suspendable Limiter Lease）**：在 `createLimiter` 中引入 `releaseForPark()` / `resumeFromPark()` 租约生命周期，工具挂起等待宿主执行期间自动让出并发配额，彻底消除 `concurrency=1` 时旁路压缩或新轮请求与挂起轮次互锁超时；
    - **本地熔断续推无损合并（Zero-Cancel Coalescing）**：当宿主触发本地熔断（如 `MUTATION_RETRY_BUDGET_EXHAUSTED`）后用户点击「继续」时，优先匹配已就绪的 `toolResult` 并附带用户续推指令直接回填至在途 MCP 调用，避免盲目取消与流悬空导致的 `AGENT_BUSY`；
    - **孤儿挂起看门狗与 `Concurrent receive_steps` 二阶段自愈**：挂起等待超限自动释放底层锁；遇到运行时串行尾步未收尾报错时先执行 `session/cancel` 宽限等待，仍未释放则自动 `session/close` + `session/load`（静默吞掉历史回放通知防流重影）热重载恢复；
    - **MCP 懒加载工具契约对齐**：在 MCP `initialize.instructions` 与首轮引导词中注入稳定排序的工具参数签名摘要，明确约束 `pi-bridge_Edit(ops, path, tag)` 行锚点语法与 `pi-bridge_Task(agent, task)` 必填字段，从源头避免盲猜参数连续报错。

## 2.2.5

- **网关层 429 速率限制智能退避重试与长上下文防卡死体系**：
  - **429 / 瞬时过载自动冷却重试**：在 `prompt()` 层精准识别 `429 / RESOURCE_EXHAUSTED / rateLimitExceeded / overloaded`，自动排除欠费、Key 无效或权限错误；优先解析上游返回的 `retryDelay / Retry-After` 秒数，无显式提示时按 `15s → 30s → 60s`（默认最多 3 次）对齐 Google 60s TPM 滑动窗口冷却重试，客户端断连（点击停止）时毫秒级中断退避；
  - **真实 SSE 数据帧保活（破除宿主 180 秒静默断流）**：将默认活动看门狗阈值提升至 `5 分钟`（错开宿主 180s 流超时），并在等待首个响应或 429 冷却期间，定期通过 `reasoning_summary_text.delta` / `response.in_progress` 及 Chat chunk 下发真实协议级保活帧与冷却提示，彻底消除因仅发 `: ping` 注释帧被 PI-Desktop 180 秒强制断流并重跑的问题；
  - **同会话失败重试幂等去重（杜绝上下文与图片重复膨胀）**：网关内部重试及宿主断流后重发相同末尾用户请求时，凭 `pendingTurnSig`（含文本与多模态附件指纹）自动转为单块轻量续推指令并剥离已发图片/文档，彻底消除重试导致同一张大图与长消息反复追加进 ACP 会话的问题；
  - **高上下文连续高频工具回填微节流**：当会话上下文超过阈值（默认 `160,000` Tokens）且单轮连续工具回填达到 4 次及以上时，自动插入 `2.5s ~ 3.75s` 平滑间隔，从源头错开瞬时 TPM 洪峰。

## 2.2.4

- **宿主系统提示词（`system` / `developer`）100% 无损保留与上下文组装去重**：
  - **根因彻底修复**：PI-Desktop 在 `/v1/responses` 通道以 `role: "developer"` 下发宿主系统指令（含 `runtime`、`context` 插件工具目录、`skills` 与 `~/.pi/agent/AGENTS.md`，约 1 万+ 字）。旧版仅识别 `role === 'system'`，导致 `developer` 指令既被误标为 `User:` 落入历史区被按 6,000 字拦腰截断（出现 `[...中间历史输出省略 4599 字...]` 丢失插件工具描述），又在超过 12 轮或压缩重放后被彻底丢弃；同时 `role === 'system'` 时还会在「系统指令」与「近期活跃上下文」重复发送两份；
  - **完整无损专段隔离**：新增 `isSystemRole` 统一识别 `system` 与 `developer`，所有宿主指令 100% 完整提取至 `=== 系统指令 (System Instructions) ===`（零中间省略），并从普通历史队列中剥离，杜绝首轮冗余包裹与双份拷贝；
  - **Compaction 摘要独立保护专段**：将压缩检查点摘要移入独立的 `=== 历史阶段压缩摘要 (Compaction Summary) ===` 专段（上限提升至 24,000 字），防止被后续大体积工具输出通过 `detailedBlocks.shift()` 挤出丢失。
- **Worker 进程膨胀治理、探测去重与主线程延迟优化**：
  - **轻量 UI 辅助请求共享单 Worker 池**：识别 PI-Desktop 后台追问建议预测（`You predict the user's next message`）与自动标题生成请求，复用单个独立辅助会话（每 20 次自动轮换），不再写入业务 `sessions` / `sessions.json`，彻底消除每次追问预测新建残留 `localharness_external.exe`（每个 ~110MB）及挤占 `maxSessions` 业务会话槽位的问题；
  - **模型列表被动刷新 + 6 小时缓存**：任意真实 `session/new` 自动调用 `ingestModels` 被动更新模型目录，默认 `modelCacheMs` 由 5 分钟提升至 6 小时（支持 `/v1/models?refresh=1` 强制刷新），消除每 5 分钟耗时 10~12 秒的探测阻塞与探测 worker 泄漏；
  - **空闲高水位自动回收**：当网关完全空闲 ≥15 分钟且无任何在途/挂起请求、同时检测到残留 `localharness_external.exe` 超过高水位阈值时，自动平滑重启运行时释放数 GB 内存并预热，全部对话凭落盘足迹无感 `session/load` 恢复；
  - **多轮工具循环 CPU 懒加载估算 + 命名空间工具名还原 + `userHistory` 持久化**：`chat` / `responses` 改为惰性按需计算 `estimateContext`（有真实 `contextUsed` 时零平铺开销）；修复 `responsesBridged` 未还原命名空间工具 `rawName` 的遗漏；`session-store` 持久化 `userHistory` 哈希指纹，跨重启依然精准识别修改重试分支。

## 2.2.3

- **全生命周期用户提问脉络索引与意图记忆（User Prompts Timeline & Intent Memory）**：
  - **不斩断记忆，建立全量提问脉络索引**：贯彻“用户的 prompt 本具体积极小但代表用户全部思考主线与意图演变”的设计哲学，拒绝粗暴一刀切。从整个历史中完整提取所有轮次的用户真实提问，生成专属的 `=== 用户历史提问脉络与意图索引 (User Prompts Timeline & Intent Index) ===`；
  - **跨周期全局意图连续性**：即使会话积累了上千条消息并经历过多轮 Compaction，早期所有关键提问（如各种环境配置、偏好设定、业务背景）在索引中均完好无缺，大模型随时能够纵览全会话发展脉络；
  - **脏日志隔离与管道安全分流**：彻底剔除远古历史中成兆字节的 powershell 输出、冗长 dump 等脏数据，近期活跃轮次保留最新代码与交互，总历史受控在 60KB 以内，既享有全周期记忆，又绝对不触碰底层的 170KB 截断墙。

## 2.2.2

- **超长上下文记忆优化与 Compaction 协同压缩（Long-Context Memory & Compaction Alignment）**：
  - **根因彻底查明与根治（管道硬截断墙突破）**：修复了在超长多轮对话（2500+ 条消息，百万级 tokens）中，因底层 Antigravity 运行时输入管道存在约 170 KB 缓冲区硬限制，导致平铺历史在管道头部被截断、丢失尾部最新提问并误触发远古历史残留（如扫描 EDA 目录）的核心缺陷；
  - **Compaction 压缩协同分水岭**：检测到 PI-Desktop 原生 Compaction 摘要（`# Resuming from a compaction` / `<summary>`）后，彻底丢弃压缩点之前的全部远古死数据，仅保留系统指令、Compaction 摘要本身及最近 10 轮活跃消息，防止几何级膨胀；
  - **单条历史截断防撑爆**：单条历史消息上限 8,000 字符（保留头部 4,000 与尾部 3,800 字符，中间智能省略），彻底杜绝超长工具日志（如系统进程列表、超长注册表 dump）挤爆输入管道；
  - **总预算 64KB 保险栓**：历史总文本严格受控在 64 KB 预算内，远低于运行时管道 170 KB 截断墙；
  - **最新用户请求绝对优先**：当前用户的提问和图片永远完整置于末尾独立的 `=== 当前用户请求 (Current User Request) ===` 块中，100% 完整送达模型，彻底杜绝串话题与注意力漂移。

## 2.2.1

- **无缝切模型与超长会话平铺清洗（Seamless Model Switching & Context Clean-up）**：
  - **根因彻底查明与修复**：从旧模型（如 gpt-6-astra）切换至新模型（如 gemini-4-carbon）时，由于历史 Assistant 回复在多字节截断处残留断头 UTF-8（如 0xE6 0x9F 被中途劈开，后余 496 字节），导致新模型误将历史截断当作“用户最新输入截断”，主动触发 15 次本地读取自愈；
  - **`canonicalizeText` 规范化强化**：清洗 Unicode 替代符 `\uFFFD` 及孤立代理对，闭合非法边界；
  - **结构化隔离历史背景与当前提问**：跨模型全量平铺（`flatten`）时，采用 `=== 对话历史 (Conversation Context) ===` 与 `=== 当前用户请求 (Current User Request) ===` 明确划分语义角色，杜绝新模型将上一轮尾部误当成当前输入；
  - **超长历史智能剪枝与复用 Compaction**：优先复用 PI-Desktop 已有的压缩摘要，未压缩超长历史（>20轮）智能保留系统提示与最近上下文，显著降低首帧延迟（TTFT）。
- **思考流纯净化与静默调度（Thought Stream De-noising & Silent Scheduling）**：
  - **彻底取消向思考流输出内部排队与看门狗猜测文字**：移除所有塞入 `agent_thought_chunk` 的排队提示和看门狗提示（`· 检测到前序任务正在运行...` / `· 正在等待模型首个响应...`），思考流 100% 保持为模型原生推理；
  - **修复空闲会话假排队**：修正 `isBusy` 判定逻辑，杜绝 `session/load` 恢复空闲会话时误判为 busy，排队保护仅在服务端内部控制台静默生效。

## 2.2.0

- **原生支持云端前缀缓存对齐（Prefix Cache Alignment）**：
  - 工具目录引导词（`guidanceFor`）按工具名称进行严格字母升序稳定排序，确保不同顺序传入工具生成的引导词 100% 字节级对齐；
  - 首轮对话固定注入锚点引导词，后续增量轮次（resume）复用会话上下文，避免重复注入破坏前缀缓存，大幅提升 Google TPU 集群 KV Cache 命中率并降低 TTFT 延迟。

## 2.1.15

- **修复「停止之后修改重新对话，修改补充的内容进不去」的核心缺陷**：
  - **分支与修改版本检测（Branch Revision Detection）**：会话层引入历史用户提问签名比对与中断标记。当用户在客户端停止生成后，修改/补充上一轮提问重新生成（生成版本 `< 2 / 2 >`），或在多轮历史中编辑任一轮历史提问时，精准识别为分支修改，自动优雅关闭并重置旧会话，绝不再把修改内容当成旧会话追加增量，确保模型 100% 完整接收最新修改补充的内容；
  - **彻底清理客户端断开（停止 / Abort）残留状态**：在 `watchDisconnect` 中强化清理，连接断开时立即向 ACP 运行时发送 `session/cancel`，同步清理同会话所有挂起工具（`parked`）与运行状态，打上 `interrupted` 状态；
  - **解除工具挂起死循环重发**：桥接层在工具未回填时，只要检测到用户包含任何新的提问或修改，立即放弃旧挂起工具调用并重置状态，杜绝死锁重发旧 tool_calls；
  - **全量测试套件扩充**：离线单元测试 35/35 通过，网关回归测试 30/30 通过（新增「停止后修改提问重新生成版本 2」专项端到端用例）。

## 2.1.14

- **全面支持轮中补充与改变方向（Steering）**：
  - 导出模型元数据中补充 `canSteer: true`、`supports_steering: true` 与 `capabilities` 中的 `steer` 声明，打通 PI-Desktop 宿主输入框与会话层对 Steering 功能的识别；
  - 桥接轮次调度升级：在 AI 正在生成回答或思考时，若收到用户新意图请求，立即向底层运行时发送 `session/cancel` 打断在途生成，优雅结算前一轮连接，快速释放串行锁并无缝接管执行最新用户指令；
  - 严格区分主动 Steering 与无进展超时：用户主动中断或转向时完整保留健康业务会话与上下文历史，彻底杜绝误销毁 / 误关闭会话。
- **修复配置面板通道报错（`未知的面板通道: config:get`）**：
  - 补充 `config:get` 与 `config:save` 双向通道别名映射；
  - 修复 `main.js` 中 `runtime:cleanup` 后的分支大括号语法嵌套闭合错误，恢复 `sessions:list` 与 `sessions:recycle` 的正确分发。
- **配置面板新增「3. 在模型面板中添加使用」极速接入引导**：
  - 在 Google 账号认证下方新增 3 步直观配置卡片，详述 OpenAI 兼容端点（支持当前端口联动与一键复制）、密钥留空、协议格式选择与推荐虚拟模型 ID 快捷复制，直通即用体验。
- **全量测试套件扩充**：离线单元测试 35/35 通过，网关集成回归测试 29/29 通过（新增轮中 steering 打断并即时切换新方向回答专项用例）。

## 2.1.10

- **修复「工具回交挂起 + 宿主中途自动压缩」双向死锁**：桥接轮次挂起等待宿主回填工具结果时，底层 `session/prompt` 仍占着串行锁；宿主此时若插队发来同 `prompt_cache_key`、无 `tools` 的自动压缩请求，旧实现走普通分支排在锁后互等卡死。现在收到同会话无工具请求时自动释放挂起项并 `session/cancel`（超时未退则 `abandon` 放锁）；客户端中断排队请求时也会同步解开同会话的挂起锁。
- **旁路无工具请求（自动压缩 / `/compact`）隔离到独立临时会话**：已绑定工具桥的对话收到单条 `user` 无工具请求时，改用独立 `session/new`（`mcpServers: []`、`policy=none`）并在请求结束后立即 `session/close` 回收 worker，避免摘要指令污染原业务会话；若被抢占轮次末尾已有宿主跑完的工具结果，下一轮续跑自动补齐。
- **多步桥接续流与跨重启保留运行时真实 `contextUsed`**：修复第 2+ 次 `park` 因每轮新建空 `stats` 而退化为按本地原始历史估算虚高 token（进而过早触发宿主自动压缩）的问题，并将 `contextUsed` / `contextSize` 持久化进 `sessions.json` 及 `session/load` 恢复链路。
- **网关与桥接稳定性增强（P1–P4）**：命名空间工具名规范化与回填、并行 MCP 工具调用微批合并、单连接串行锁与并发限流解耦、CORS/`OPTIONS` 204 预检与超限请求优雅返回 HTTP 413、闲置会话管理。
- 回归测试：离线 **33/33**、HTTP 行为 **28/28**、专项 **11/11**（共 72 项全部通过）。

## 2.1.9

- **挂起等宿主执行工具时，不再被「无进展」看门狗砍掉**。桥接挂起期间运行时在等宿主，按设计一个
  `session/update` 都不会有；看门狗却按 180 秒算无进展 → 发 `session/cancel`、关会话。
  用户看到的就是「卡 3 分钟然后重置」。现在 `stats.parked` 会让看门狗在这段时间只发心跳
  （`· 等待宿主执行工具 X…`），不判定卡死。
- **工具结果按对话路由**（真 bug）：`parkToolCall` 原来挑「第一个空闲的桥接会话」，多个对话同时在线时
  会把工具结果回填进别的对话，而且不报错。现在每个对话拿到带键的端点
  （`/mcp?k=<对话键>`），MCP 请求按 key 精确落位，匹配不到才回落到旧行为。
- 回归测试：离线 29/29、HTTP 行为 **23/23**（新增「挂起的工具调用不算卡死」，跨过整个无进展窗口断言不发
  `session/cancel`）。

## 2.1.8

- **单轮硬上限默认关掉（0 = 不设上限）**：这个参数是早期「怕一轮永远不返回」的补丁，实际代价更大——
  实测今天有 **19 次**整轮在 600 秒被拦腰砍断（`session/cancel` + `session/close`），
  而真正「无进展」的看门狗只触发 **2 次**。长任务本来就该能跑几小时。
  现在 `promptTimeoutMs` 默认 `0`，面板里填 0 就是关掉（`min=0`，上限 24 小时只是防手滑）。
- **`timeoutMs=0` 真的永不超时**：`core.request` 原来会 `setTimeout(..., 0)` → 立刻超时；
  现在只在 `timeoutMs > 0` 时挂定时器，并且清理时判空。
- 止损仍然在：`promptIdleTimeoutMs`（默认 180 秒无任何 `session/update` 才取消本轮），
  工具还在报进展就不会被砍。
- 自测：离线 29/29（新增「0 不能被夹回 1 分钟」「timeoutMs=0 不自己超时」）、HTTP 行为 22/22。

## 2.1.7

- **修「重启电脑后连不上」的根因：代理被开机那一瞬间定死了**。`proxyMode=auto` 原来只在插件服务启动时
  解析一次（`resolvedProxy` 永久缓存），而 VPN/代理软件往往比 PI-Desktop 起得晚 —— 开机查到「系统代理未启用」
  就永久按直连走，运行时之后再也连不上网。表现为模型发现、`session/load`、`prompt` **全部 `Internal error`**。
  现在：`auto` 每次启动运行时现读注册表（5 秒缓存），不再一次定终身；`/health` 的 `proxy` 字段直接显示
  运行时实际用的网络路径。
- **直连起、后来有代理 → 自动重建一次运行时**（单向）：运行时的网络路径是 spawn 那一刻定死的，只能重建。
  只在「直连 → 有代理」方向触发，反向不动（免得开关 VPN 反复重建）；有轮次在跑就等下一轮。
- 真机证据（就是这次事故）：`gateway.log` 开机 `代理：直连（none：系统代理未启用）` → 之后每轮
  `模型发现失败 / session/load 失败：Internal error`，运行时 stderr 为
  `oauth2.googleapis.com ... ProxyError('Unable to connect to proxy')`；同一时刻 `resolveProxy()` 已能解析出
  `http://127.0.0.1:10808` —— 说明问题在「缓存了开机结论」，不在系统代理。
- 自测：离线 28/28、HTTP 行为 22/22（新增「直连起→发现代理只给一次重建信号」「重建后本轮继续」）。

## 2.1.6

- **缓存前缀审计**：把「哪些操作会逼服务端重算前缀」逐条对着代码和真实运行时核了一遍。
  网关能控的只有一件事——**别把会话扔掉、别重放历史**。这一版补掉剩下两个会重放的漏洞：
  - 内存映射被淘汰（空闲回收、会话数上限）时，原来连 `sessions.json` 足迹一起删；现在只删映射、保留足迹，
    下次同一对话先 `session/load` 接回来（不再整段重放）。
  - `session/load` 还原出来的会话带着上次的模型，原来不切档位就直接用——换模型后等于静默忽略用户的选择。
    现在还原后显式 `session/set_model`，切不过去才重建。
- **桥接地址变了不再重建会话**：桥接开关、或内部桥接端口变化时，原来 `session/new` 重建（整段历史重放一遍）；
  现在先 `session/close` 放掉 worker，再 `session/load` 带新 `mcpServers` 重新挂载，失败才回落重建。
- **足迹保留 7 天（上限 500 条，按最久未用淘汰）**：实测 `session/close` 之后 `session/load`/`resume` 历史仍在，
  所以「运行时早回收了」不是丢足迹的理由；留着才可能省下一次整段重放。
- 实测证据：
  - 原语探针：`session/new` → 记暗号 → `session/close` → `resume` 与 `load` 两条路都答出了暗号（`APRICOT-6620`）。
  - 真机跨重启：carbon-medium 记暗号 → 关网关 + 杀运行时 → 新网关/新运行时用 3.8-flash 提问；
    日志为「已用 session/load 还原会话 …（不再重放）」+「模型切到 gemini-3.8-flash-low（复用会话，不重放历史）」，
    `sessions.json` 里 sessionId 未变、模型更新为新档位，回答仍是 `WALNUT-5150`。
- **仍是 cache miss 的**（网关无能为力，免得再排查）：换模型/换档位（Google 按模型隔离缓存）、
  宿主压缩上下文（改写历史，前缀全变）、缓存 TTL 到期。`cached_tokens` 依旧拿不到：ACP 只给 `{used,size}`。
- 自测：离线 27/27、HTTP 行为 21/21（新增「还原后按本轮模型切换」「桥接变化重挂载而非重建」）。

## 2.1.5

- **运行时状态可见 + 一键重启**（不做自动重启）：
  - `/health` 与面板「查看状态」新增 `workers`：运行时派生的 `localharness_external` 数量与总内存
    （`tasklist` 采样，结果缓存 30 秒，非 Windows 返回 `supported:false`）。
  - 面板新增「重启运行时」按钮（带确认框）：杀掉整棵运行时进程树并清空会话映射，
    下一次请求由 `ensureRuntime()` 自动拉起；会话足迹仍在，下次发言会先尝试 `session/load` 接回。
  - 真机验证：`restartRuntime → {pid:4548, stopped:true}` → 1.5 秒后 `status.pid=null`（进程树确实没了）
    → 第二轮请求自动拉起新运行时（pid 24712）并正常回答 → `/health` 返回 `workers:{count:5, memMB:612}`。
- **没有做自动重启**：实测 worker 会随 `session/close` 回收（3 个左右是正常水位），
  之前观察到的 12 个是连续跑 e2e 造成的尖峰，不是泄漏。自动重启会丢运行时进程内状态、
  多一次 `session/load`、还要重做模型发现，收益不成立，所以只提供手动开关。
- 自测：离线 27/27、HTTP 行为 19/19。

## 2.1.4

- **会话键彻底去掉模型维度**：2.1.3 只是去掉了档位后缀，换**模型**（如 `gemini-4-carbon` → `gemini-3.8-flash`）
  仍然会新建会话。实测证明这不是必要的：同一 ACP 会话里 `carbon-high → 3.8-flash-low → carbon-medium`
  来回切，暗号照样记得，运行时的 `set_model` 每次都成功。
  现在 `keyFor(messages, req)` 只按对话身份取键，换模型/换档位一律走 `session/set_model` 热切换。
  换模型导致失败（例如新模型不支持历史里的附件）才重建会话，绝不拿旧模型冒充。
- 真机验证：同一对话三次请求跨两个模型，**只建 1 个会话**，后两轮日志为「续会话」+「模型切到 …（复用会话，不重放历史）」，
  3.8-flash 与切回 carbon 都答出了此前记住的暗号。
- 日志措辞从「档位切到」改为「模型切到」（它现在也用于换模型）。
- 自测：离线 27/27、HTTP 行为 19/19。

> 仍然成立的事实：Google 侧 prompt cache 按模型隔离，换档位/换模型必然 cache miss。
> 这一条省的是**会话重建与历史重放**，不是缓存。

## 2.1.3

- **切思考档位不再重建会话**：会话键原本包含具体模型（`gemini-4-carbon-high/low` 是不同 key），
  所以每调一次档位就等于换对话：新建 ACP 会话 + 重放整段历史（实测同一句「hi」在四个档位下得到 4 个不同 key）。
  现在键只用去掉档位的基础名，档位差异走 `session/set_model` 在同一会话上热切换；切换失败才重建，绝不拿旧档位冒充。
  真机验证：high → low → medium 三次请求只建 1 个会话，后两次日志为「续会话」+「档位切到 …（复用会话，不重放历史）」。
  注意：这不会让 Google 侧的 prompt cache 跨档位命中——缓存按模型隔离，切档位必然 cache miss（该省的是会话重建与历史重放）。
- **首字等待不再静默**：等待期按 `idleMs/6`（最多 30 秒）发一次「仍在等待模型首个响应（已 N 秒）…」，
  最多 3 次。心跳**不**更新活动时间戳，无进展判定照常在其阈值触发（顺序也调正了：判定优先，避免心跳把判定一直推后）。
- 自测：离线 27/27、HTTP 行为 19/19（新增「换档位不换会话」「静默首字发心跳且不推迟判定」）。

## 2.1.2

- **配置面板改为分区卡片**：每个分区是一张卡片，标题独占整行、卡片内部两列，窄屏自动单列。
  之前 `<h3 class="section">` 没有跨列，标题只占左列，导致右侧字段错位、看起来一栏挤一栏空。
- 修掉 `promptTimeoutMinutes` 缺失 `</div>` 造成的嵌套（它的字段把「无进展判定」包进了自己内部，
  这两项因此在网格里各占一行）。
- 「工具与桥接」重排：`工具回交` 与 `客户端名称` 并排，`会话空闲回收` / `桥接提示层` / `工作目录` 占整行，
  不再出现半行孤字段。
- 提示层说明同步为「按阶段汇报」的新行为。

## 2.1.1

- **修复 MODEL_SWITCH_FAILED（`Model 'gemini-4-carbon' is not available for the current authentication method.`）**
  - 根因：`resolveModel()` 依赖模型发现的缓存分组；预热失败或运行时重启后缓存为空，
    它就把**裸虚拟名** `gemini-4-carbon` 原样发给了 `session/set_model`。运行时只认带档位后缀的 id，
    于是每一轮都失败，且看起来像「认证方式不支持这个模型」。
  - 取证（运行时日志）：`set_model gemini-4-carbon → 拒绝`，`set_model gemini-4-carbon-high → OK`，
    `set_model gemini-4-carbon-medium → OK`。同一账号、同一认证方式，只是 id 写法不同。
  - 修复：`resolveModel()` 改成 async，缓存为空时先补一次模型发现；解析结果绝不可能是裸虚拟名
    （补 `-low/-medium/-high`，缺档位默认 `medium`），列表已知但确实没有该模型时抛 `MODEL_UNAVAILABLE`
    并附上可用列表，不再静默换模型。
  - 配套：运行时退出时清空模型发现缓存（进程换了列表可能变）；`discover()` 单飞，
    缓存为空时的并发请求不会各建一个探测会话。
  - 真机验证：裸名 + 无 effort → `gemini-4-carbon-medium`；`effort=low` → `gemini-4-carbon-low`；
    不传 model（默认 `gemini-4-carbon`）→ `gemini-4-carbon-medium`，三例都正常回答。
- 自测：26 个离线用例 + 18 个 HTTP 行为用例全过（新增「缓存为空也不发裸名」「未知模型必须报错」断言）。

## 2.1.0

- **跨重启会话恢复**：网关重启（连运行时一起重启）后，同一轮对话用 `session/load` 接回，不再重放整段历史。
  - 依据：运行时 `initialize` 明确回了 `agentCapabilities { loadSession: true, sessionCapabilities: { list, resume } }`。
  - 实现：`lib/session-store.js` 只存「对话键 → sessionId」（不含任何对话内容），落盘到数据目录的 `sessions.json`，
    一天没动过的足迹自动丢弃；`session/load` 带上 `cwd` 与 `mcpServers`，所以工具桥照样挂得上。
  - 失败回落：`session/load` 报错就删掉足迹、用 `session/new` 重建（原有逻辑不变）。
  - `load` 会把历史以 `session/update` 重放回来，网关临时挂空 handler 吞掉，避免重放内容混进本轮正文。
  - 实测（真运行时 1.3.0）：第一轮让它记暗号 → 关网关 + 杀掉运行时 → 新网关第二轮日志
    `已载入 1 条会话足迹` → `已用 session/load 还原会话 0388ef48…` → 模型答出 `PINEAPPLE-7788`。
- 用量账本多记一个 `model` 字段，方便以后按模型汇总。
- `TODO.md` 重写为「结论清单」：额度显示写明证据与「明确不做」的原因
  （只有 `v1internal:retrieveUserQuota` 这类私有接口能拿到真额度，不做；估算额度会误导，也不做）。
- 自测：26 个离线用例 + 17 个 HTTP 行为用例全过（新增 session-store 2 例、
- 自测：26 个离线用例 + 18 个 HTTP 行为用例全过（新增 session-store 2 例、
  「重启还原」「load 失败回落新建」「运行时崩溃后按需拉起」3 个行为用例）。
- **修复：运行时被外部杀掉 / 崩溃后不会自己回来。** 旧实现只在启动时拉起一次，之后每一轮都返
  `502 ACP 运行时未启动`，必须手动重启网关才恢复（实测日志里连 8 条）。现在每个请求前确认一次
  `acp.status().running`，不在位就按需重新拉起（`AcpRuntime.start()` 本身单飞 + 幂等）。

## 2.0.6

- 面板「桥接提示层」**直接铺出内置文案**，可在窗口内原样修改；新增「恢复默认」按钮一键回填。
- 内置文案与代码共用同一份常量（`lib/config.js: BUILTIN_BRIDGE_GUIDANCE`），不会再出现
  “面板显示 A、实际生效 B”的漂移。
- 配置面板按 **服务与端点 / 模型与思考 / 工具与桥接 / 会话与超时 / 高级** 五组分区。

## 2.0.5

- **修复：新会话没有把完整上下文交给运行时。** 桥接模式此前只发“最后一条 user 文本”，
  于是 system 提示与 PI-Desktop 的全局 AGENTS.md 在新会话里根本到不了模型。
  现在新会话发 `flatten(messages)`（含 system / AGENTS.md / 历史），只有续会话才发增量。
  实测：带 `AGENTS-MARKER` 的 system 消息确实出现在 prompt 里。
- **提示层可编辑**：新增配置 `bridgeGuidance`（面板「桥接提示层（可改）」多行输入框）。
  留空用内置文案；填了就用你的，支持 `{tools}` 占位（替换为可用桥接工具名）。
  这意味着“先说再做”“失败两次换思路”这类要求现在由你控制，不必等我改代码。

## 2.0.4

- 工具循环中的“过程叙述”问题定位：日志显示每次挂起时运行时报来的正文都是 **0 字**，
  即它在工具循环里本来不说话（不是网关丢弃；2.0.3 已修的是网关丢弃那一半）。
- 提示层新增要求：调用工具前先用一两句话说明“要做什么、为什么”，工具返回后用一句话说明
  “从结果里得到了什么”，再决定下一步。让叙述来自模型，而不是网关合成假文本。
- 说明：若模型仍不遵守，界面就只有原生工具卡片 + 结束总结——这是运行时的行为，网关不会伪造正文。

## 2.0.3

- **修复：工具调用前的叙述文字被丢弃。** 挂起一轮时只发 `tool_calls`/`function_call`，
  运行时在这一轮已经说过的正文没有送出，表现为“上来就是几十个工具调用、最后才说话”。
  现在 `park` 会先冲掉累计正文（Chat 作为 content 增量、Responses 作为 message 输出项），再发工具调用。
- 冲掉后清空累计正文，避免续流时重复。
- 验证：Chat 与 Responses 的闭环脚本都断言“第一轮包含叙述且包含工具调用”，单元 24/24、行为 15/15。

## 2.0.2

- **重构：桥接状态机只保留一份**（`lib/bridge-turn.js`）。会话/挂起/回填/续流/提示层引导统一实现，
  Chat 与 Responses 只保留各自的协议适配层（`begin/text/thought/park/finish/error/end`）。
  此前两份实现已经出现“续流绑错 SSE”这类同源缺陷，现在从结构上消除。
- 续流事件由核心统一发给**当前轮**的适配器，两个通道行为一致。
- 无行为变更：单元 24/24、行为 15/15，Chat 与 Responses 的独立闭环脚本均通过。

## 2.0.1

- 修复 Responses 桥接**完全没有 usage**：`envelope()` 现在带上 `input/output/total_tokens`
  与 `context_used/context_size`，宿主才能算上下文占比；此前该通道的计量是空的。
- 首个工具轮（挂起那一轮）也会带计量，并在日志打印「本轮计量 输入/输出」。
- 说明：宿主对 Responses 只在终止事件读取 usage，所以该通道**没有逐字速度**；
  需要实时 tokens/s 时请把端点协议设为 chat completions（该通道每个 chunk 都带 usage）。

## 2.0.0

- **两个通道都接桥接**：新增 Responses 通道的 `responsesBridged`，运行时工具调用发成
  `response.output_item.*(type=function_call)`，宿主执行后由 `function_call_output` 回填继续。
- **默认只走新后端**：分流条件改为 `bridgeTools !== false`；桥接启动失败时返回 502 并提示
  “如需改用运行时自带工具，请在面板关闭「工具回交」”，不再静默降级到旧通道。
- 修复：续流事件此前固定写到第一轮的 SSE（Responses 通道下表现为“工具执行完就没下文”）。
  现在每轮把 `bridge.emit` 指向当前请求的流。
- 回归：单元 24/24、行为 15/15；另附独立复现 `test/repro-responses-bridge.js`（Responses 闭环）。

## 1.9.1

- 修复：桥接开启时若复用「创建时未挂载 MCP」的旧会话，运行时会看不到 `pi-bridge` 工具（表现为子代理又调不到）。
  现在会话记录 `bridgeUrl`，与当前桥接地址不一致就关闭重建；`session/resume` 不会补挂 MCP。
- 新增回归用例：无工具请求建立会话后，带工具请求必须新建会话并关闭旧的。

## 1.9.0

**工具回交正式可用**：模型现在调用的是 PI-Desktop 自己的工具。

- 运行时通过回环 MCP（`pi-bridge`）看到宿主工具目录；调用时网关挂起、以 `tool_calls` 结束这一轮，
  由宿主用自己的工具循环执行（原生卡片、权限、hooks 全部生效），结果再回填给运行时继续。
- 实测：`pi-bridge` 的 `Bash`/`Glob`/`Read`/`Grep`/`TaskList` 全部走宿主；`Task` 可正常委派
  `nuaa-zxh` 与 `local-free` 子代理并拿回结果。
- 面板新增「工具回交（实验）」开关，**默认开启**；桥接自身起不来时自动回退普通路径，不影响日常对话。
- 修复配置归一化丢失 `bridgeTools` 的问题（此前即使配置文件为 `true`，运行中也永远不生效）。
- 提示层加入引导：明确要求优先使用 `pi-bridge_*` 工具，不要用运行时自带的 `view_file`/`run_command`/`invoke_subagent`。

**端点方式改回自定义配置**（更自由）：

- 移除 manifest 的 `contributes.providers` 与 `provider.register` 权限。
  插件不再生成只读的服务行，改为由你在「模型配置 → 添加服务」里自填 `http://127.0.0.1:41910/v1`，
  地址、模型、密钥都由你掌握。工具回交与端点方式无关，两种接入都能用。

验证：单元 24/24、行为 14/14（含完整桥接闭环）。

## 1.8.0

**工具回交（实验，默认关闭）**：工具调用不再由运行时自己执行，而是交给 PI-Desktop 执行。

- 新增回环 MCP 服务（`lib/mcp.js`）：`initialize`/`tools/list`/`tools/call`。
  `tools/call` **先发 SSE 响应头再等待**——运行时的 HTTP 客户端约 60 秒无头就会放弃。
- 新增桥接状态机（`lib/bridge.js`）：宿主工具目录 → MCP；运行时调用 → 挂起 → 以
  `tool_calls` 结束这一轮 → 宿主用自己的工具循环执行 → 结果回到下一轮 → 回填 → 运行时继续。
- `session/new` 与 `session/resume` 现在携带 `mcpServers`：
  `{ type: 'http', name: 'pi-bridge', url, headers: [] }`。
- `normalizeMessages` 保留 `tool_call_id`，否则工具结果无法配对回挂起的调用。
- 面板新增「工具回交（实验）」开关（`bridgeTools`，默认关闭）。关闭时行为与 1.7.0 完全一致。

实测：
- 直连探针证明 1.3.0 运行时接受该 MCP 形状，会 `tools/list` 并 `tools/call`（工具名带 `pi-bridge_` 前缀）。
- 端到端用例：运行时调工具 → 网关发 `tool_calls` → 宿主回填 → 运行时继续输出。
- 单元 24/24、行为 14/14。

限制（诚实记录）：
- 仅实现了 Chat Completions 通道；Responses 通道仍是旧行为。
- 长调用（>60 秒）目前只靠 SSE 注释帧保活，尚未实现轮询取回。
- 运行时仍自带 `view_file`/`run_command`，需要在提示层引导它优先用桥接工具，否则可能不用。

## 1.7.0

模型不再需要手工「添加 AI 服务」：插件用 manifest 的 `contributes.providers` 直接提供 provider。

- 服务行由插件持有（宿主设计如此：地址与模型只读，唯一可改是 API Key），
  但**可调项在对话层**——推理档位跟随模型声明的 `thinkingLevels`。
- 逐模型声明 `contextWindow 1048576`、`maxTokens 131072`、图片/文档能力、
  `supportsReasoningEffort`、`thinkingLevels: low/medium/high`、默认 `medium`。
  这正是旧版「什么都调不了」缺的东西。
- 走 `chat_completions`：宿主的 Responses 解析器只在终止事件读 usage，
  chat 通道才能让上下文用量随流更新。
- 网关默认端口 41910：改端口会让这条声明失效，需同时改 manifest（已在文档注明）。

实测：同形状探针插件在 0.22.0 上成功出现在模型选择器，推理档可选 omit/low/medium/high，
上下文显示 1.05M。回归测试新增 manifest 元数据断言。

## 1.6.0

生态融合第一批（详见 FUSION.md，来源均为 MIT 公开项目）：

- **解锁第三方模型**：新增 `clientName` 配置，透传到 ACP `initialize.clientInfo.name`。
  上游 1.3.0 只在该名字为 Zed / Xcode / JetBrains 时提供 Claude 与 GPT-OSS。
  实测同一运行时：默认名 9 个模型；填 `Zed` 后 12 个，新增 `claude-sonnet-4-6`、
  `claude-opus-4-6-thinking`、`gpt-oss-120b-medium`。面板可填，留空保持原名。
- **后台子任务不再被误杀**：上游把 `invoke_subagent` / `schedule` 放到后台执行时不发任何 stdout，
  旧版看门狗会把合法长任务当卡死并取消。现在识别这类工具，运行期间不发 `session/cancel`，
  改为周期性输出"后台子任务仍在运行"，并保留 30 分钟硬上限兜底。

验证：21/21 单元/集成、13/13 HTTP/SSE 行为测试（新增后台子任务用例）；模型解锁已用只读探针对比确认。

## 1.5.13

「思考」栏里的工具进度不再是一墙重复命令：

- 同一次工具调用只报一行（以前 `tool_call` 和 `tool_call_update` 都发）
- 剥掉运行时标题里的 `[Codex] •` 前缀，以及重复的动作名（`运行命令: 运行命令: …`）
- 命令截断到 48 字，失败单独一行 `✖ 失败：…`
- 无论 Responses 还是 Chat Completions 都走同一套格式化

**为什么不能显示成真正的工具卡片（宿主限制，已核实）**：

- 宿主对 `function_call` / `custom_tool_call` 输出项会**真的执行**，未注册的工具名报 `TOOL_NOT_FOUND`，
  且要求配对工具结果。运行时的工具是它自己执行的，宿主再执行一次会重复副作用，所以不能这么发。
- `web_search_call` 是唯一「只展示不执行」的卡片，但语义被硬绑成联网搜索，不能拿来冒充读文件/跑命令。
- 宿主 assistant 内容块只有 `text` / `thinking` / `toolCall` / `hostedSearch` 四种，没有通用只读卡片通道。

## 1.5.12

**根因（已用原始 ACP 探针证实）**：agent 发来的请求与客户端收到的响应共用同一个 id 数字空间。
运行时的 `session/request_permission` 从 id 0 开始递增，而我们的 `session/prompt` 通常是 id 4、5……
旧代码只按 id 匹配在途请求，一旦相同就把**权限请求当成 prompt 的返回值** `resolve(undefined)`：

- 该轮正文 0、`stopReason` 丢失（日志里就是 `stopReason=(missing)`）
- 那条权限请求再也没人回答，运行时从此阻塞 → 下一轮 180 秒零事件
- 探针复现：只读文件的任务（不需要权限）12 次全部成功；写文件任务到第 5 次权限即「空回合」，随后追问挂死

修复与调整：

- 只有**没有 `method` 字段**的报文才算响应；带 `method` 的一律按请求答复
- 取消后宽限 20 秒仍无回复，就放弃这次 RPC 并丢弃该会话，不再把串行锁挂到硬超时
- 空回合改为**同一会话**催答（最多 2 次，90 秒静默上限）：保留上下文与工具结果，不换会话、不重放副作用
- 新增 transport 回归测试（id 撞车）+ HTTP 行为测试（同会话催答）

验证：21/21 单元/集成、10/10 HTTP 行为测试；直连 ACP 探针（8 次写文件 + 8 次权限）拿到完整正文、
`stopReason=end_turn`、8 个文件全部创建、结果后无迟到事件。
安装后在宿主里跑 geminitest 十二步读取验收：**12/12 通过，SUM=68012**，单轮 `stopReason=end_turn`、正文 1959 字、
13 次工具，没有触发催答、也没有换会话。同一任务在 1.5.10/1.5.11 上是空答 + 180 秒停滞。

## 1.5.11

- 修复正文计数误放在 tool_call 分支导致的错误截断判断；删除自动关闭会话、仅凭工具标题换会话重放的逻辑。空答明确报错，不自动重复工具操作。
- 上下文占用按会话保存，不再使用全局兜底；输出 token 仍是估算，不标成精确计量。
- 保留流式工具进度的最终内容，对齐 Responses output_index；中断用 response.incomplete 收尾。
- 已断开的排队请求不再执行，也不取消其他请求拥有的 prompt。
- 修复 port 变量缺失，纠正 HTTP requestTimeout 的含义和初始化位置。
- Chat Completions 增加流中 usage；检查到的宿主 Responses 解析器只在终止事件读取 usage，因此尚不能实现该路径的实时占用刷新。
- 新增 9 项 HTTP/SSE 行为测试；原有 20 项测试通过。真实宿主验收另行记录，不能用离线测试代替。

**历史结论更正：** 下方旧版本关于“运行时步数上限”“从不发送思考”“百分比已修好”等绝对结论未获充分验证。尤其正文计数缺陷使旧版截断日志失去证明力；以 AUDIT-STREAMING.md 的证据和剩余限制为准。

## 1.5.8

上下文百分比不再因为「本轮没有 usage_update」而掉到 0%：

- 截图证据：面板显示 `输入 56 输出 781`——56 是「按文本估算」，说明这一轮运行时根本没发 `usage_update`，
  于是我退回了估算值，宿主把 56/1M 显示成 0%
- 现在：记住最近一次运行时上报的真实占用（`lastKnownContext`），本轮没有新数据就沿用它
- 这样即使某些轮次（例如续跑后的新会话首轮）拿不到 `usage_update`，百分比也不会归零

## 1.5.7

修好「上下文永远清零 / 每轮新会话」：

- 日志证实宿主**确实传**了稳定会话键：`responses 请求标识：… cache=5baed1b2-7b01-489e-9a61-…`
  （即 `prompt_cache_key`），所以 `keyFor` 本来就能复用——问题在续跑
- 真因：续跑换新会话时我把这条对话的映射**删掉却没重绑**，于是本轮修完、下一轮又找不到会话，
  上下文从零开始，宿主百分比只能停在 0–2%
- 现在：换新会话后把原会话键重新绑到新 `sessionId`，对话连续性得以保留
- 附带：诊断日志第一段误打了 Node 的 HTTP 请求对象键（`_events,_readableState,…`），
  下一版会把它改成只打可疑字段

## 1.5.6

「思考」面板里的文案收拾干净（那不是真思考，是我合成的工具进度）：

- 明确一点：运行时**从不发送** `agent_thought_chunk`（低/中/高档实测都是 0 字），
  所以「思考」里能出现的只有我合成的进度行。真正的答案在下面的正文气泡里
- 进度行改成可读动作：`运行命令 / 读文件 / 写文件 / 联网搜索 / 抓网页 / 子任务`，
  后面跟截断到 60 字的标题；不再把整条 PowerShell 命令原样倒进「思考」
- 去掉 `· 工具` 这种兜底词重复（`tool_call_update` 没有标题时不再刷一行）


## 1.5.5

诊断版：定位「上下文统计不动 / 每轮都新会话」。

- 日志新增 `chat/responses 请求标识：…`，把宿主请求里所有可能当会话标识的字段打出来
  （`body` 键集合、`prompt_cache_key`、`previous_response_id`、`metadata.conversation_id`、
  `x-session-id`、`x-conversation-id`）
- 背景：日志显示每一轮都是「新会话」，上下文因此每轮清零（实测 `上下文占用 26,910/1,048,576` ≈ 2.6%，
  宿主显示 0–2%）。若宿主确实不传稳定标识，就只能靠这行日志确认，再决定是改用
  「system + 首条 user」以外的启发式，还是要求宿主透传会话 id
- 无行为变更（除多一行日志）

## 1.5.4

`/v1/responses` 里终于能看到「思考 / 工具进度」：

- 根因：宿主（`openai-responses-shared` 474–486 行）只在收到
  `response.output_item.added`（`item.type = reasoning`）后，才会为
  `response.reasoning_summary_text.delta` 建「思考」槽位。我之前把工具进度写成了 SSE 注释帧，
  宿主直接丢弃——所以界面上什么都看不到
- 现在：`agent_thought_chunk` 与每次工具调用都以 reasoning 事件下发
  （`reasoning_summary_part.added` → `reasoning_summary_text.delta` → `…part.done` → `output_item.done`），
  正文仍是独立的 `output_item.added(type=message)`，两者不互相污染
- 实测帧序列：`created, in_progress, output_item.added, reasoning_summary_part.added,
  reasoning_summary_text.delta ×8, content_part.added, output_text.delta, …, completed`，
  delta 内容形如 `· echo REASON-OK`
- 顺带说明：`/v1/chat/completions` 走的是 `reasoning_content` 字段（宿主
  `openai-completions` 168 行），本来就可见；两条路径现在都能看到进度

## 1.5.3

自动续跑真正生效（1.5.0 的判断依据是错的）：

- **实测 `session/prompt` 的返回值是空的**（日志 `本轮 stopReason=(空)`），运行时不会告诉我们「被上限截断」；
  1.5.0 靠 `stopReason: max_turn_requests` 判断，永远不触发。改为行为判据：
  **这一轮跑过工具、却一个字正文都没有** → 判定被截断
- **同一条会话续跑没用**：撞上限后原会话不再产出任何事件（实测续跑 180 秒零更新，被看门狗取消）。
  改为 `session/close` 掉旧会话 + `freshSessionFor()` 新建会话续跑，并清掉会话映射避免下一轮 resume 到死会话
- **续跑会从头再跑一遍**：把已执行过的工具标题记进 `stats.toolLog`，续跑提示里带给新会话
  （实测第 1 轮 STEP-1…6，续跑 1 直接 STEP-8/9/10，续跑 2 到 STEP-12，没有重复）
- 续跑结束后若既无工具也无正文，补一次「请直接给出最终答复，不要再调用工具」
- 未完成时 `/v1/responses` 按 `status: incomplete` 收尾（不再是假装 completed）

**已知未解**：跑满多轮工具后（实测 ~15 次），运行时不再产出任何正文，连「只要最终答复」也不回。
这是运行时行为，非网关可修；建议把大任务拆小，或让模型先给结论再动手。

## 1.5.2

「第 10 分钟整轮被砍」与「Concurrent receive_steps」两处硬伤：

- **硬上限 10 分钟 → 60 分钟**：`promptTimeoutMs` 默认从 600000 改成 3600000。日志实锤：
  `02:08:16 新会话` → `02:18:16 流式中断（已保留 1185 字）：ACP session/prompt 超时（600000ms）`，
  正好 600 秒。活动看门狗没触发是对的（gemini 一直在报工具进展），真正砍掉它的是这个固定上限
- **新增「无进展判定」**：`promptIdleTimeoutMs` 默认 180 秒，面板可调（「无进展判定（秒）」）。
  只要运行时还在报 `session/update` 就永不触发；真卡死才 `session/cancel`
- **prompt 串行化**：运行时同一连接不支持并发 `receive_steps()`，宿主上一轮未收尾又发一轮就会报
  `Concurrent receive_steps() calls are not supported on this connection`。现在后来的 prompt 排队
  （日志会写「另一轮 prompt 尚未结束，本轮排队」），不再并行打到同一连接
- 撞到硬上限时先发 `session/cancel` 再结束本轮，避免把「还在跑的那一轮」留给下一次请求踩
- 面板「单次回答超时」上限从 60 分钟放宽到 120 分钟，并新增「无进展判定（秒）」输入

## 1.5.1

上下文百分比不再恒为 2%：

- PI-Desktop 的上下文标签读的是 `/v1/responses` 里 `response.usage.input_tokens`
  （宿主源码 `openai-responses-shared-*.js` 的 `finalizeResponse`）。旧实现把「本轮发给运行时的文本」
  估算成 `input_tokens`——会话复用后那只是一句增量（甚至就是「继续」），所以标签恒定停在 1–2%
- 现在只要运行时上报了 `usage_update.used`（真实累计上下文），就直接拿它当 `input_tokens`，
  `estimated` 相应变为 `false`；拿不到真实值才退回字符估算
- 实测（同一会话两轮）：`input_tokens 11,255 → 11,465`，与日志里的 `上下文占用` 完全一致且逐轮增长

顺带说明：这不是 Responses 协议的问题；Responses 路径只是让「截断」更安静（旧错误帧是 chat 端点格式，
Responses 客户端只认 `response.failed` / `response.completed`），1.5.0 起已按 Responses 语义收尾。

## 1.5.0

把「说到一半断掉」「每轮都从零重来」「段落粘连」的四个真凶一并修掉（不是再加心跳）：

- **会话键不再随轮次变化**：旧实现哈希 `messages.slice(0,-1)`，第 1 轮存 `hash([S])`、第 2 轮算
  `hash([S,U1,A1])` 必然不命中，于是**每轮都新建 ACP 会话**——实测日志里全是「新会话 · 首帧 7–11 秒」，
  还要把整段历史重新压平重发。现在优先用宿主给的 `prompt_cache_key` / `conversation_id` /
  `metadata.conversation_id`，否则用「系统提示 + 首条 user 消息」这种跨轮不变的标识。第 2 轮起命中
  `session/resume`，实测省掉每轮 7–11 秒预热
- **轮内步数上限自动续跑**：运行时的单次 `session/prompt` 到第 10 个工具调用就返回
  `stopReason: max_turn_requests`，旧代码直接 `response.completed` 关流——这就是「话说到一半没了」。
  现在识别 `max_turn_requests` / `max_tokens`，在同一条会话里自动续跑（最多 4 次，每次只发「继续」），
  增量照常流给客户端；仍然到顶才按未完成收尾并在日志标注
- **段落不再粘连**：工具调用前后的两段播报属于不同发言段，现在补 `\n\n` 分隔（`/v1/responses` 与
  `chat` 两条路径同一套逻辑）
- **活动看门狗取代固定总超时**：判据从「整轮最多 10 分钟」改成「120 秒完全没有进展」（可配
  `promptIdleTimeoutMs`）。持续有工具进展的长任务不会再被整轮超时误杀；真卡死时发 `session/cancel` 而不是干等
- **`http.Server` 显式放宽超时**：Node 默认 `requestTimeout = 300 s`，带工具的一轮轻松超过 5 分钟，
  默认值会在第 300 秒把长连接掐掉（客户端表现为断流）。现在 `requestTimeout = 0`、`headersTimeout` /
  `keepAliveTimeout` 各 120 s
- **模型探测不再泄漏 worker**：`discover()` 每 5 分钟 `session/new` 一次却从不 `session/close`，后台
  worker 会一直堆积；现在探测完立即关闭
- 自测 20/20（新增跨轮会话键、宿主会话标识优先、会话标识隔离三组断言）

## 1.4.2

把两个端点里重复的 SSE 样板合成一个 `openSse(res)`（行为不变）：

- 之前 `chat` 与 `responses` 各写了一遍 `writeHead` / `setNoDelay` / 心跳定时器 / 关闭清理 / 中断统计，
  约 40 行几乎相同；现在只有 `openSse()` 一处，端点只关心「发正文 / 发事件 / 发注释 / 收尾」
- 结构与参考实现 `dsh-antigravity-acp` 的 `#sseOpen` 对齐（那是最小可用形态：写头 → `: open` → 定时 ping → 关闭清理）
- 顺带把心跳、`socket.setTimeout(0)`、`sequence_number` 自增、帧数统计集中到一处，避免两个端点行为漂移
- 自测 20/20；三组流式实测（冷启动首字节 / 带命令心跳 / responses 事件序列）复跑通过

## 1.4.1

心跳加密 + 断开现场可诊断：

- 心跳从 10 秒改为 **5 秒**。日志显示客户端会在「完全没有字节」的窗口里断开，实测案例分别发生在
  起手 **1.7 s / 5.9 s / 7.4 s / 51 s**，10 秒间隔覆盖不到 5 秒级的空闲超时
- 新增中断现场日志：`流被客户端中断 <id>：历时 N ms · 已发 N 帧 · 正文 N 字 · 距最后一次写入 N ms`。
  以后半句被截断时，看这一行就能区分「客户端超时断开」「用户主动停止」「网关自己出错」
- 实测：主动 abort 后日志输出 `历时 12039 ms · 已发 2 帧 · 正文 0 字 · 距最后一次写入 2013 ms`
- 自测 20/20

## 1.4.0

流式与超时修复（对应「输出很怪 / 超级慢 / 说着说着就断」）：

- **首字节**：`chat` 与 `responses` 原来在 `writeHead` 之前就 `await acp.start()` + `discover()` +
  `session/new` + `set_model`，冷启动十几秒里客户端连响应头都拿不到。实测改前 **headers 10,455 ms**，
  改后 **53–59 ms**（首个正文字节仍取决于模型：冷启动约 33 s，热态约 7 s）
- **心跳**：prompt 期间每 10 秒写 `: ping`（SSE 注释帧），长工具链不再静默。实测 30 秒的一轮里 3 个心跳帧；
  做法与参考实现 `angusggsimid/dsh-antigravity-acp`（`index.js:1575-1577`）一致
- **工具进度可见**：`chat` 端点把 `tool_call` / `tool_call_update` 作为 `reasoning_content` 增量下发
  （形如 `· execute echo STREAM-OK`，不进正文、不进最终 message）；`responses` 端点用 SSE 注释帧，
  不污染 Responses 事件流。改前几十秒里前端一片死寂
- **断流不再吞掉已生成内容**：异常时若已吐过正文，`chat` 发 `finish_reason: length` + `[DONE]` 正常收尾，
  `responses` 发 `status: incomplete` + `incomplete_details.reason=stream_interrupted`；
  只有正文为空时才发错误帧。改前一条 error 帧会把已写出的半篇答案整个作废
- `responses` 端点补发 `response.in_progress`
- 实测：`chat` 正文 6 个增量帧、间隔约 300 ms；`responses` 事件序列
  `created → in_progress → output_item.added → content_part.added → output_text.delta → … → completed`
- 自测 20/20；另用独立端口跑仓库代码做三组流式实测

## 1.3.0

中断不再毁掉整个运行时 + 弹窗问题写进文档：

- **取消兜底改两步**：客户端断开后 20 秒仍未结束，先 `session/close` 这一路 worker（只影响这条会话），
  再等 15 秒仍在跑才结束整个运行时。旧版直接杀，所有会话一起丢、下次重新握手 15–20 秒
  （实测日志：`取消后 20 秒本轮仍未结束：结束运行时兜底` → `ACP 运行时退出 code=1`）
- README 新增「对话时闪出的控制台窗口」：窗口来自运行时为每条命令起的新控制台 + Win11 默认终端；
  报错来自 PowerShell profile 里无条件的 `conda init` 钩子（`0x800700e8`）；实测带 profile 1494 ms、
  不带 173 ms。给三种处置（调低工具权限 / 改 profile / 改默认终端）
- 面板「工具权限」提示补充：每多放行一档就多闪一个窗口，想彻底不弹窗选 `agent` / `search`
- 自测 20/20（取消路径未新增单测，靠日志与 e2e 复核）

## 1.2.1

文档修正（实测发现 `cwd` 只管文件工具，不管命令）：

- 项目话题下实测 `run_command` 仍能读取 `cwd` 之外的路径（`Get-Content C:\Users\sedirk\.codex\config.toml` → 行数=158），
  所以 `cwd` 是**文件工具的白名单根**，不是命令沙箱；面板与 README 文案改成这一说法
- 临时话题（宿主没项目）实测 `cwd` 回退主目录，`view_file` 与 `run_command` 都读得到 `~/.codex/config.toml`

## 1.2.0

工作目录跟随 PI-Desktop 项目：

- **`cwd` 留空 = 跟随宿主当前项目目录**（`pi.workspace.get()`），拿不到才回退用户主目录；
  之前留空是用户主目录，跟当前打开的项目无关
- 每次建会话（`session/new`）现问一次宿主，切换项目后不用重启网关；面板填了值则以面板为准
- 修掉 `session/new` 与附件目录在 `lib/server.js` 里还回退到「运行时所在目录」的旧逻辑
  （1.1.0 只改了模型发现那条路径，所以真实对话的 `cwd` 之前并不跟着改）
- 面板「工作目录」改为「留空 = 跟随 PI-Desktop 当前项目目录」，并提示留空时实时取值
- 自测 20/20（新增 `cwdFor` 优先级：面板值 → 项目目录 → 用户主目录）

## 1.1.0

权限默认值收口（针对「PI-Desktop 里给了全部权限，Gemini 却读不到文件 / 跑不了命令」）：

- **`toolPolicy` 默认从 `search` 改为 `all`**：本插件不再默认当第三道防火墙。
  真正的边界是运行时的工作区白名单与宿主审批；想收紧才主动调 `shell` / `agent` / `search` / `none`
- **`cwd` 默认从「运行时所在目录」改为用户主目录**：装好即可读写个人目录下的项目与配置，
  之前默认只允许读插件自己的 runtime 目录，所以连 `~/.codex` 都打不开
- 新增 `shell` 档：放行 `execute`（`run_command` 等），仍挡住写文件；面板可选，也可用请求级 `tool_policy` 指定
- 面板：选项重排（`all` 在最前并标「默认」），「工作目录」补一句「填得越宽，模型能动的东西越多」，
  保存时校验目录是否存在
- README 新增「三层权限」一节：宿主插件权限 / 本插件 toolPolicy / 运行时工作区，附实测对照与「为什么不等同原生 API」
- 自测 20/20（`shell` 档矩阵、`all` 默认值、`cwd` 默认与校验）

- 面板「查看状态」与命令「显示网关状态」显示工具权限与最近一轮（耗时 / 上下文）
- 新增 `CHANGELOG.md`、`TODO.md`；README 补兼容性与版本历史

## 0.9.0

- 请求级工具策略：`tool_policy` 字段；宿主声明 `web_search` 时临时放宽到 `search`
- 每次回答追加 `usage.jsonl`（5MB 轮转），`/health` 暴露 `lastRequest`
- README 记录两条做不到的路线（额度需 CLI、思考摘要不下发）

## 0.8.0

- `session/cancel` 改为**通知**形式发送：取消本轮且保留运行时与会话（旧版是杀进程）
- `session/close` 回收 worker（空闲 `idleSessionMinutes` 或超上限），`session/resume` 接回
- 修复单轮对话会话键碰撞（A 的上下文会带进 B）

## 0.7.0

- 新增 `agent` 工具档（放行子代理/后台任务/生图，仍挡写文件与执行命令）
- 接 `usage_update`：`context_used` / `context_size` 为运行时真实值
- 客户端断开 → 没有并发请求时结束运行时以中止 agent 循环（0.8.0 已改为取消通知）

## 0.6.0

- 正确回答 `session/request_permission`，agent 自带的 `search_web` / `read_url_content` 得以生效
- 面板新增「工具权限」（`search` / `all` / `none`）

## 0.5.0

- PDF / 文档输入：`input_file`、`file`、`document` → 落盘 + `resource_link`
- 实测内联 blob 的 `resource` 块运行时不认；放系统 temp 会被 `view_file` 白名单拒绝

## 0.4.x

- 0.4.0 图片输入（`image_url` / `input_image` → ACP `image` 块）
- 0.4.1 `usage` 估算 + 模型落点日志 + 被忽略参数提示 + `/v1/models` 能力元数据
- 0.4.2 README 更正：宿主只从模型行读 `contextWindow` / `maxTokens`，不读 `modalities`

## 0.3.x

- 修 `set_model` 失败时静默改用别的模型 → 改为重试一次后直接报错
- 结束整棵运行时进程树（`taskkill /T`）+ 清理父进程已退出的孤儿
- 代理三档（`auto` / `manual` / `direct`）、默认思考档位可配

## 0.1.0 – 0.2.0

- 首个可用版本：ACP→OpenAI 网关、虚拟模型 + `reasoning_effort`、并发限制、代理注入、
  面板下载并校验官方运行时
