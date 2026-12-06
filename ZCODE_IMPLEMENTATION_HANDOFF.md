# ClerkBox × ZCode 实现接力

更新日期为 2026-12-06。目标仓库为 ClerkBox，参考仓库是 `D:/ZCode`，参考版本为 ZCode `v4.0.0`（`a4b44451`）。以下沿用原始 18 项清单编号。

## 接手状态

- 第 1、2 项已在工作区实现。后台命令可显式启动、按等待预算转后台、读日志和按任务停止。前台命令实时输出。后台状态跟随原终端行，入口位于输入框工具栏。主要入口为 `electron/command-tasks.ts`、`src/lib/tool-registry.ts`、`src/components/chat/CommandTaskTray.tsx` 和 `src/components/chat/tool-renderers/ExecuteCommandRenderer.tsx`。之前那个真实模型误用 `computer_wait` 的原始场景还需实机复验。
- 第 3 项已在工作区实现。「立即发送」将直接派发的前台子 Agent 转到后台，保留 run ID、原进程和待审批请求。结果只送回所属会话。小纸箱行原位切换状态，工作台负责展开和单独停止。入口为 `src/agent-core/session-context.ts`、`src/agent-core/loop.ts`、`src/hooks/use-agent.ts`、`electron/agent-host.ts`、`src/components/chat/SubAgentRows.tsx`。
- 第 4 项本机工作流管理的交付状态见对应章节。第 15 项的桌面会话钩子已接入自建配置、组合插件、本机执行与审计，剩余兼容性和远程接入见对应章节。
- 接手时先看 `git status --short` 与对应模块的 diff，避免覆盖或混入当前检出中的其他工作。
- 项目按根目录 `AGENTS.md` 的需求确认、实施审批、全量检查、开发预览和验收顺序交付。提交及推送须等用户确认效果。界面复用 ClerkBox 的主题、Vibe 适配和工作台，小纸箱保持现有用法。状态与入口就近放在原记录或对应工具区，避免叠加到时间线顶部。

## 4. 工作流运行管理

### 入口与关键契约

- 桌面工作台 **＋ → 工作流**，按当前会话显示运行历史，按当前工作目录显示保存的脚本。聊天里的工作流行可跳到对应记录，待补输入也从同一处进入。组件位于 `src/components/workbench/WorkflowPanel.tsx`、`src/components/workbench/WorkbenchPanel.tsx` 和 `src/components/chat/tool-renderers/WorkflowRenderer.tsx`。
- `src/lib/workflow-control.ts` 是界面的宿主适配层。Renderer 模式通过 `useAgent` 的会话端口，主进程模式通过 `workflow.list`、`workflow.manage`。命令支持 `launch`、`resume`、`amend`、`configure` 和 `fill`，停止复用 `workflow.stop`。新管理入口在 Electron 本机使用。原配对端的卡片和停止走原通道。
- `src/lib/workflow-store.ts` 兼容 `.clerkbox/workflows/*.json` 的 v1 记录，新增可选的 `parameters`。字段类型为 `string | number | boolean | json`，可声明默认值和必填。点击启动时校验并复制参数，现有审批档位照常生效。
- `src/lib/workflow-runtime.ts` 处理进度、并发、暂停和修订。`input(id, label?, description?)` 有启动参数时直接读取，否则等待输入。`hole(id, …)` 等待用户补 JSON 数据，保持原运行 ID。`configure` 可改并发上限或给下一次真正派发的步骤追加指令。改脚本经审批启动新 ID，等待旧步骤收束并复用键匹配的已完成步骤。日记记录运行血缘和输入。
- `publishArtifact({ key, title, format, content })` 发布文本或 Markdown，同一次运行以相同 `key` 再发布会保留上一版。界面提供版本切换。若需要 ZCode 完整产物能力，另补文件／二进制引用、桌面文件预览、跨修订版本关联和体积策略。若需要 ZCode 的自动补代码，另设计显式审批后的补代码契约。当前待补交互接收数据，流程逻辑变更走修订。
- `electron/workflow-journal.ts` 按 run 串行、原子替换保存快照，合并同一 run 尚未写出的中间帧。重启后，历史里的失活运行以中止呈现，可从已完成步骤续跑。现有清扫规则为启动时保留最近 50 份且最长 30 天。

### 验收

用保存的脚本进行一次可重复的测试。先声明 `topic`，执行 `const value = await hole('scope', '范围')`，再用 `await agent(...)` 产生结果，两次 `publishArtifact` 使用同一个 `key` 和不同内容。检查启动参数预填、拒绝脚本审批不启动、补值只接受一次、同一 run 继续、实时并发调整、产物两版可预览、重开工作台能读到历史。另用正在跑的脚本验证代码修订继承匹配步骤，拒绝或无效修订时原运行仍可完成。验收同时覆盖另一会话看不到该运行、待补中可停止和删除会话。实际验证记录见文末。

## 5–18 项交接

建议先形成相互独立的变更组。会话数据组按 5、6、8 顺序，共用会话身份与消息定位。第 9 项复用第 5 项的子会话建档责任和第 8 项的锚点处理。第 7 项可以先定服务契约，在分享后端确定后再联调。第 10 项可独立开展本机版本，第 16 项再接统一工作区目标。第 11、12、13、14、17、18 项可分别实现。第 15 项的远程钩子复用第 16 项的工作区身份和命令执行后端。

### 5. 会话分叉

- 使用入口：消息操作菜单中从指定用户或助手消息分叉，创建新会话后直接打开。原会话继续保留。复用 `src/components/chat/RewindActions.tsx` 的消息定位、`src/lib/chat-row.ts` 的行编解码和 `src/stores/chat-store.ts` 的导航刷新。参考 ZCode 的 `apps/zcode-cli/packages/bootstrap/src/zcode-protocol-v4/commands/handlers/fork-edit-retry.ts`。
- 建议契约：在宿主提供 `forkSession({ sessionId, anchorMessageId, expectedHistoryVersion? }) → { sessionId, anchorMessageId }`。读取有序持久消息前缀，拒绝不存在的锚点和正在生成的片段。锚点落在工具调用序列时，以完整调用与结果闭合的边界为准。聊天记录使用新消息 ID，按需重映射工具结果引用。继承工作目录、harness、可见消息和受管附件。运行控制器、排队、审批授权、撤回快照和后台任务都属于源会话。
- SQLite 和 JSON 存储各做一次原子批处理。前缀选择、附件引用和新会话记录全部成立后再公布新 ID。附件由现有受管存储共享引用或复制，删除源会话后分叉仍可读。
- 验收：同一锚点两次分叉独立，源会话截断或删除后分叉不变，工具历史能正常重放给模型，附件可预览，越权 ID、并发历史变动和失败写入没有半条会话。

### 6. 会话归档和恢复

- 使用入口：侧栏单会话操作增加归档。侧栏提供可搜索的归档列表和恢复。锚点为 `src/components/layout/Sidebar.tsx`、`src/types/ipc.ts` 的 `SessionRow`、`src/stores/chat-store.ts`、`electron/db.ts`。参考 ZCode 的 `packages/ui/src/project-sidebar/ArchiveManagement.tsx`。
- 存储增加 nullable `archived_at` 字段，旧记录视为活动。两种数据库统一增量更新、恢复和读口径。归档不调用会话删除流程。切走当前会话时选择同项目的有效会话，随后退回可用列表或新会话。标题、工作目录、消息和原有数据保持可读。同步调整快速切换、搜索、最近会话、远控列表和恢复后的排序。
- 产品默认方案：运行中先完成或停止再归档，防止任务入口突然隐没。若选择允许后台继续，归档页要能进入运行详情并控制。验收旧数据库、归档恢复、重复操作、空项目、同名会话、运行状态，以及刷新后恢复。

### 7. 对话与交付物分享

- 参考 `D:/ZCode/docs/conversation-share-v1.md`。从消息选择与 `src/components/workbench/FilesPanel.tsx` 组成明确的发布选集。通过 `src/lib/chat-row.ts` 投影可分享内容。预览页复用安全的 Markdown 文本渲染和非执行附件预览。
- 独立定义分享服务的所有者授权与只读访问。创建时写不可变选集、随机访问令牌的摘要、过期时间、分享模式以及附件清单。每次拉取内容或附件都校验有效期和撤销状态。收件人可查看，或在允许导入的模式下，经本人确认创建新会话。导入内容始终作为历史数据，权限、远程设备身份和原本机路径均不随分享迁移。
- 确认界面预览实际将发布的消息和文件。工具数据默认排除或显式选择，剥离本机路径、密钥、隐藏上下文及内部权限状态。配对服务 `electron/remote-access.ts` 和 `workers/remote-gateway` 用于私有远控，分享部署单独确定。限制内容、文件数量和大小，失败上传回收未公开对象。
- 验收：链接只含选中内容，到期和撤销会同时关闭附件访问，两种权限模式明确，导入失败无部分会话，HTML 或脚本附件以受控静态方式处理。

### 8. 聊天正文、工作区搜索和会话目录

- 在 `src/components/ui/CommandPalette.tsx` 增加聊天正文与工作区文件结果。宿主按页搜索有效会话，维护追加、改写、压缩、撤回和删除后的索引。中文子串和大小写策略显式验证。SQLite 可用索引加候选扫描，JSON 使用有界扫描。文件项沿用工作区的文件查找能力与路径边界。
- 搜索命中返回 `sessionId`、`messageId`（文件项返回逻辑路径与行号）和短摘录。切会话、完成历史水合后，复用 `MessageList.tsx` 的 `groupIntoTurns`、`message-list-virtual.ts` 及 `session-scroll-memory.ts` 两段定位。目录按用户提问分组，点击走同一定位 API，从会话工具区打开。
- 参考 ZCode 的 `packages/ui/src/command-center/CommandCenterDialog.tsx` 及 `packages/ui/src/v4/ConversationTurnNavigator.tsx`。验收 200+ 轮、中文、跨会话、编辑撤回后的旧命中、归档筛选、切换关键词取消旧请求、键盘上下键和 Escape。

### 9. 划词追问与批注

- 对用户和助手的稳定正文监听选区。保存 `sessionId + messageId + 引文 + 前后文`，可加字符偏移作快速定位。入口靠近有效选区，进入独立侧栏对话，不遮挡原文且能正常复制。复用 `MessageItem.tsx`、现有 Markdown 渲染、`workbench-store.ts`、`WorkbenchPanel.tsx` 和 `use-agent.ts` 的会话路由。参考 ZCode 的 `docs/ui/conversation-selection-side-chat.md`。
- 独立持久化侧聊，第一轮把原文作为引用数据注入。回到主会话须用户显式选择提交批注或插入草稿。源消息被撤回或压缩后，仍显示保存的引文并标明链接失效。侧聊停止只影响侧聊，项目权限沿正常宿主流程确认。
- 验收：跨多个正文节点、代码块和长选区；普通复制、键盘打开、快速连续选区、侧栏流式时切换会话、删原消息、恢复历史、明确控制批注回流。

### 10. 每任务独立 Git worktree

- 在新建任务和分叉入口引入起始分支、提交与「独立工作目录」。复用 `electron/git-service.ts`、`src/components/git/BranchSwitcher.tsx`、`src/components/workbench/GitPanel.tsx` 和会话工作目录绑定。参考 ZCode 的 `packages/services/src/managed-worktree-tasks/service.ts` 与 `removal-gate.ts`。
- 宿主保存 `sessionId/repoRoot/worktreeRoot/baseRef/branch/state`。以真实仓库路径及参数数组调用 Git，验证目标路径、分支占用和并行创建冲突。先完整创建，再绑定会话。支持带限定的未提交改动分叉时，区分 staged、unstaged、untracked，不覆盖目标已有改动，文件冲突明确展示。失败只清理本次创建且已验证属于本次操作的目录。恢复时核实 Git 登记和磁盘路径。
- 区分关闭会话与归档或移除目录。移除前要检查脏内容、在跑的 shell、其他会话和链接工作树。
- 验收：空格中文路径、已有分支冲突、并行创建、目标部分失败、原工作树暂存状态、重启后绑定、移除脏或仍在使用的目录。

### 11. AI 生成 Git 提交说明

- `src/components/workbench/GitPanel.tsx` 的提交弹窗新增「生成说明」，读取当前选中文件。通过 `electron/git-service.ts` 生成与现有 `gitCommit` 实际会提交的内容一致的 diff。复用已有模型配置和调用能力，独立短请求，用户可取消。输出填回可编辑字段，用户仍主动点击提交。参考 ZCode 的 `packages/ui/src/GitActionMenu.tsx`。
- 流程建议携带选中路径及 diff 指纹，切目录、改文件选择或发起下一次生成时作废旧结果。限量截取文本 diff，二进制只提供变更摘要。按现有凭据与项目约定过滤敏感内容，说明生成不落进对话。明确处理模型失败、空 diff、无配置和已有手写内容。
- 验收：部分选中、混合暂存与未暂存、二进制、空 diff、重复点击、慢响应回填拦截、生成失败后照常手填并提交。

### 12. 一次性定时、按间隔运行和任务模板

- 当前锚点为 `src/types/scheduled-task.ts`、`src/lib/scheduled-task.ts` 的 `previousTriggerAt/nextTriggerAt`、`src/stores/scheduled-tasks-store.ts`、`src/components/scheduled/TaskRunHost.tsx`、`ScheduledTasksPage.tsx` 和 `src/lib/scheduled-task-tool.ts`。参考 ZCode 的 `packages/services/src/session/automationService.ts` 与 `packages/ui/src/settings/automationTemplateCatalog.ts`。
- 新增 `once(at)` 和 `interval(everyMs, anchorAt)` 判别分支，旧日历模式按本地日历计算，间隔按时间戳差计算。按「任务 ID＋计划触发时间」幂等认领。先确定权威调度端、睡眠后是否只补最近一次、一次性作业失败是否可重试、手动执行是否消费一次性触发。模板复制为草稿，保存前可编辑时间、提示词、模型与目录。
- 验收：时间推进、时钟回拨、夏令时、睡眠或重启、旧日历规则、双端在线去重、失败重试、停用和编辑后取消旧触发、模板内容完整。

### 13. 内置浏览器设备预览和导出

- 入口放在浏览器标签工具栏。桌面、手机预设和自定义尺寸按标签保存。复用 `src/components/workbench/BrowserPanel.tsx`、`AgentBrowserPanel.tsx`、`electron/agent-browser.ts` 与 `electron/main.ts` 的 guest 绑定。参考 ZCode 的 `packages/ui/src/browser-use/BrowserViewportToolbar.tsx` 与 `useBrowserPageExport.ts`。
- 主进程只操作调用窗口已登记的 guest，接口只暴露视口、PNG 截图和 PDF 导出动作。区分 CSS 视口、设备像素比、页面缩放和页面打印布局。用桌面保存对话框取得目标路径。访客页面继续沿用现有 sandbox、导航和 preload 限制。
- 验收：用 CSS 断点校验实际视口，恢复桌面、切标签和会话、页面导航、guest 销毁、取消保存、导出的 PNG 和 PDF 可正常打开。

### 14. 文档工具管理器

- 在设置或帮助页增加工具列表，展示平台、版本、状态和禁用选项。对接现有 `resources/preset-skills/docx/scripts/doctor.py`、`resources/preset-skills/xlsx/scripts/recalc.py` 和 `resources/preset-skills/pdf/SKILL.md`。参考 ZCode 的 `packages/ui/src/preinstalled-tools/PreinstalledToolsDialog.tsx`。
- 用固定版本的 OS/架构清单记录来源、许可、校验和签名。用户主动下载和更新，主进程校验后暂存解包，检查路径及文件大小，再原子切换已启用的版本。保留可用旧版本以便恢复。对 Agent 管理的工具以稳定绝对路径提供能力，前后台命令一致，系统环境路径照常。界面需区分检测到已有工具、官方管理版本和不可用架构。
- 验收：真实 DOCX 转换、XLSX 公式重算、PDF 文本抽取，断网、校验不通过、更新后旧版本仍可恢复、权限关闭及安装包无受支持构建时的提示。

### 15. 组合插件和会话钩子

#### 本机实现

- 桌面「设置 → 会话钩子」沿用设置页控件和窄屏入口。通过 `src/components/settings/SessionHooksSection.tsx` 管理钩子、目录信任、授权、启停和运行记录。`src/stores/session-hooks-store.ts` 持久化定义和同意状态，运行记录由两端运行时在内存中保留。手工钩子可选单目录或所有已信任目录，目录信任按精确目录匹配。修改命令、参数、变量、事件、执行模式或匹配范围会使已有同意失效。停用、删除或撤销相应同意和目录信任会取消相关执行。
- `src/lib/plugin-manifest.ts`、`src/lib/plugin-bundle.ts` 与 `src/lib/plugin-host.ts` 管理组合插件的 Skill、MCP、命令、子 Agent 和钩子组件。`kind: 'hook'` 要求插件声明 `commands` 权限。安装审阅展示事件、命令、参数、执行方式和匹配范围。插件钩子采用通知模式，带包命名空间和来源标签，由包管理定义。安装后再逐条授权启用。停用或卸载插件会注销其钩子。冷启动等本次插件注册全部完成后再把已登记定义送入两端运行时。恢复成功且定义一致时保留已有授权，恢复失败移除该包所有存量钩子。
- `src/types/session-hooks.ts` 定义八个事件。`session.start`、`user.message.submitted` 和 `session.end` 从本机桌面的会话生命周期接入。`src/agent-core/loop.ts` 统一发出 `assistant.turn.finished`、`tool.before`、`tool.permission.requested`、`tool.after` 和 `tool.failed`。`tool.permission.requested` 来自工具审批询问，`tool.before` 的普通通知在工具获批后派发。工具过滤支持精确名称、`|` 分隔的名称列表、`*` 和受限正则，同时设置 `toolNames` 时取交集。
- `src/lib/session-hooks.ts` 执行变量替换、匹配、超时、门控和审计。配置缺省或指定 `execution: 'shell'` 时按平台引用每个参数。`execution: 'process'` 把命令和逐个参数直接交给 `electron/command-tasks.ts`。stdin 是仅含显式勾选变量的 UTF-8 JSON 对象，末尾有换行。调整命令本身或执行方式需重新授权。
- `tool.before` 可显式配置 `mode: 'gate'`。退出码 `2` 或退出码 `0` 且 stdout 为 `{"decision":"block"}` 时拦截，JSON 可附带字符串 `reason`。其他失败记入诊断，工具按原权限流程执行。拦截原因保留在本地审计，模型收到统一提示。其余事件和默认 `notify` 模式用于通知。
- Renderer 入口是 `src/lib/session-hook-emit.ts` 与 `src/lib/session-hook-host.ts`。主进程入口是 `electron/agent-host.ts` 与 `electron/session-hook-host.ts`。`electron/main.ts` 通过 `session-hooks:sync` 同步定义和目录信任，通过 `session-hooks:list-audit` 与 `session-hooks:audit` 返回审计。经过校验的桌面快照直接接收源授权，撤销、停用或变更定义会取消旧执行。可信窗口的快照被校验拒绝时清除主进程旧配置。同步失败时本轮消息照常发送，主进程跳过钩子，设置页提供重试。两端执行链绑定本机桌面会话。

#### 续接 ZCode 兼容差异

按 `D:/ZCode/docs/hooks-runtime-contract.md` 的 HK-01 至 HK-10 验收矩阵与 `D:/ZCode/docs/workspace-hook-trust-user-guide.md` 的信任规则继续。

1. 增加工作区配置发现和声明审查。从目标工作区读取原生配置与 Claude/Agents 兼容来源。兼容来源提供只读展示和显式导入。统一定义用户、工作区、插件来源的合并顺序、禁用和加载错误状态。工作区声明应以工作区身份、声明摘要和可绑定入口脚本摘要作为授权依据，覆盖普通目录、链接 worktree、入口替换和撤销。沿用现有逐条同意、快照与取消接口。
2. 增加 Claude 兼容 stdin 和 transcript 适配。用独立序列化层补齐 `hook_event_name`、`session_id`、`cwd`、`transcript_path` 和各事件字段。涉及 `prompt`、`tool_input`、完整 `tool_response`、失败信息及最后助手文本时，将对应披露范围纳入授权。按会话管理 transcript 写入、删除和宿主路径。
3. 扩展同步事件输出。把提交拦截、工具的 allow/deny/ask、`updatedInput`、权限更新、`additionalContext`、`suppressOutput` 和 `onError` 映射为按事件验证的结果。修改输入后重新执行工具 schema 和权限校验。将注入内容接入模型上下文附件，覆盖审批拒绝、工具失败等提前返回，维持原始工具结果和本地诊断各自的记录位置。为 Stop 接入有限次续跑并防止递归。
4. 补齐命令钩子的 `async` 和 `statusMessage` 契约。异步运行只产生生命周期记录，保留父级取消和超时。完善 WebUI 钩子设置及本机配对端权限策略。SSH、WSL 和其他远程工作区由目标宿主解析配置、执行和记录，以第 16 项的工作区身份隔离数据和异步请求。

#### 验收入口

- 运行 `npx vitest run tests/session-hooks.test.ts tests/session-hook-emission.test.ts tests/desktop-session-hooks.test.ts tests/command-tasks.test.ts tests/agent-core.test.ts tests/agent-interaction-lifecycle.test.ts tests/plugin-bundle.test.ts`，再按文末命令做全量检查。
- 在隔离的桌面开发会话中信任测试目录，创建一条只输出已选变量的通知钩子，授权启用后确认事件和审计记录。创建一条仅匹配指定工具的执行前拦截钩子，确认工具未运行、本地记录原因、其他工具照常执行。撤销同意及目录信任，分别核对在途取消和后续跳过。以本机 Renderer、Electron 主进程两种 Agent 宿主各验一遍，另查插件的安装审阅、停用注销和重启恢复。

### 16. SSH / WSL 工作区

- 数据新增 `WorkspaceTarget`，用 `local | ssh | wsl` 区分，保存连接或发行版身份与目标环境自己的路径。主要入口为 `src/agent-core/ports.ts`、`electron/agent-host.ts`、`electron/command-tasks.ts`、`electron/terminal.ts`、`electron/git-service.ts` 和 `electron/remote-host-dispatcher.ts`。参考 ZCode README 的远程工作区章节。
- 第一阶段抽取文件、shell、终端和 Git 的工作区后端，将所有权、路径解析、审批预览和回滚绑定在同一目标。WSL 通过用户选中的发行版；SSH 通过用户已有 OpenSSH 配置、已授权目标和主机密钥验证。敏感凭据由系统管理。中止、断连和重连要显式传递状态，避免在本机错误重试。
- 设备配对定义由谁操控宿主，SSH／WSL 定义任务在哪里运行。授权需要各自验证。第二阶段按能力上线远端文件预览、撤回快照及受管 worktree，明确不支持的动作。
- 验收：在获授权测试机上传、编辑、运行、取消、断连重连，主机身份变更能拒绝，Windows 到 Linux 路径及编码正确，两个相同路径的不同目标状态互相隔离。

### 17. 自定义快捷键

- 在 `src/lib/commands.ts` 以稳定 command ID 合并默认值与 override。设置页提供录制、冲突提示、清除和恢复。`src/hooks/use-global-shortcuts.ts`、命令面板和菜单都读取同一解析结果。接 `VoiceInputButton.tsx` 的开始和结束录音动作，遵守当前焦点、录音状态和麦克风授权。参考 ZCode 的 `packages/ui/src/settings/ShortcutSettingsSection.tsx`。
- 区分窗口内、系统全局、编辑器和输入框作用域。按平台处理主修饰键，屏蔽输入法组合和重复 keydown，保留退出控制等已占用按键的优先级。将改键定义存进 settings 并兼容旧配置。
- 验收 Windows 和 macOS 修饰键、输入法、窄屏设置、多个快捷键冲突、恢复默认、重启与只在应用可处理范围内触发语音。

### 18. 崩溃后重启和退出时的任务确认

- `electron/logger.ts` 已监听 `render-process-gone`，`electron/main.ts` 管理 `before-quit` 和窗口销毁，`electron/terminal.ts` 管理终端清理。参考 ZCode 的 `packages/desktop/src/main/index.ts`。
- 主进程仅对主工作台 renderer 的异常退出给原生操作入口，区分重开窗口与完整重启。浏览器 guest 崩溃留给对应标签恢复。区分主动退出、托盘、系统关机和异常循环，确保恢复对话不会重复闪出。
- 真正退出前，从宿主读取活跃会话、子 Agent、后台命令、终端和工作流，按会话去重且另计无归属任务。取消退出后任务继续。确认后沿既有流程停止、持久化、退出，每份资源只回收一次。
- 验收故意触发开发版主窗口和 guest 的异常、无任务退出、取消退出、宿主重启后的原会话和日志、系统退出事件、托盘关窗和二次启动。

## 检查与开发预览

- 全新检出先运行 `npm run build:voice-credentials`，生成开发用配置。
- `npx tsc --noEmit`
- `npm test`
- `npm run build:electron`
- `npx vite build`
- `npm run build:webui`
- `git diff --check`
- `npm run dev` 默认 `127.0.0.1:5175`。主进程变更后要从本次编译重新启动 Electron。开发预览与生产安装包是不同的验收步骤。

### 本轮记录

- 2026-12-04 全量 Vitest 检查通过：128 个测试文件，1,983 项通过，2 项跳过。TypeScript、Electron、桌面前端、WebUI 构建及 Git 差异检查通过。
- Windows 桌面开发版已启动，Vite `http://127.0.0.1:5175/` 返回 200，Electron 主窗口正常打开。第 4 项的运行时、日记和界面专项检查通过。真实桌面使用模型完成一次「带参数启动 → 审批 → 补值 → 切换产物版本」及脚本修订流程，仍待实机确认。
- 2026-12-04 第 4 项验收范围为本机工作流管理和文本／Markdown 产物。二进制产物、配对端管理与自动补代码的扩展边界见第 4 项。
- 2026-12-06 第 15 项全量 Vitest 检查通过，153 个测试文件共 2,539 项通过、2 项跳过。TypeScript、Electron 编译、桌面前端构建、WebUI 构建和 Git 差异检查通过。
- Windows Electron 生产前端产物在隔离配置和临时工作区实测通过。使用本地模拟模型驱动主进程会话，验证设置页新建、工作区信任、逐条授权、启用、直接执行的参数边界、仅包含勾选字段的 stdin、工具拦截、审计可见以及撤销授权后恢复读取文件。431 px 窄屏下验证设置入口、表单、执行方式和审计，无横向溢出。Renderer 执行入口与插件恢复由自动化测试覆盖。
