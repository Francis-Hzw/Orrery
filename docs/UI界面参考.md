# Orrery 界面参考（给 agent 的查询文档）

面向**要改这套 UI 的自动化 agent**。这里只写会改变你决策的事实：文件在哪、每个组件的契约是什么、和 CopilotKit 的接缝上哪里会静默失效、以及怎么验证。**不含教程、不含背景故事**；动机与取舍在 `docs/项目详细说明.md`（§13 是界面）。

所有路径相对仓库根 `D:\Program\Orrery`。

---

## 1. 三十秒拓扑

```
Tauri 窗口 (WebView2)                Node sidecar（同一台机器，127.0.0.1）
  apps/desktop/src/**        ──HTTP+SSE──▶  packages/harness/src/server/**
        │                                          │
        └── @copilotkit/react-core/v2  ──/copilotkit/agent/lead/{run,connect}
                    └── 其余读接口走自建 /api/*（不经过 CopilotKit）
```

- **两条通道，别混用**：对话本身 = CopilotKit（`/copilotkit`）；会话列表、时间线、上下文统计、供应商、团队 = 自己的 `/api/*`（Hono），带同一个 bearer token。
- 前端**不碰文件系统**，一切经 sidecar；原生能力只有文件夹选择器与读写设置文件（Tauri `invoke`）。
- 窗口在 Rust 侧创建：`apps/desktop/src-tauri/src/lib.rs:108`，`inner_size 1280×840`、`min_inner_size 900×600`。**最小宽度 900 决定了哪条 CSS 断点可达**（见 §3），默认三栏与最小窗口两种布局都需要验收。

---

## 2. 文件地图（行数会漂，职责不会）

| 路径 | 职责 |
| --- | --- |
| `apps/desktop/index.html` | `lang="zh-CN"`、只有 `#root` |
| src/features/shell/WorkspaceShell.tsx | 顶部、面板开关、专注模式、抽屉、统一设置；唯一 useSettings 持有者 |
| src/features/shell/SettingsDialog.tsx | 工作区 / 模型 / 协作设置，同次打开切换分类保留草稿，关闭不保存 |
| src/features/shell/Tabs.tsx | ARIA tabs，方向键/Home/End、roving focus、隐藏非活动面板 |
| src/features/chat/ChatComposer.tsx | 自动增高至 180px、长文本滚动、中文输入法确认防误发、发送/停止 |
| src/features/chat/ComposerDraft.tsx | 任务起点只传递草稿，不调用模型 |
| src/features/chat/MessageBubbles.tsx | 用户/助手气泡、Markdown、CopilotChatToolCallsView |
| src/features/context/ContextDashboard.tsx | 实报用量、上下文估算与蒸馏开销分账；未报告用量、预算跳过均保留 |
| src/lib/useMediaQuery.ts | 响应式断点订阅与卸载清理 |
| `src/main.tsx` | 挂 `App`，**开着 `StrictMode`**（dev 下 effect 跑两遍，见 §5.4） |
| `src/App.tsx` | boot 解析、品牌启动屏、连接失败提示与重新连接按钮（只重试 boot 解析） |
| `src/features/chat/ChatShell.tsx` | CopilotKit provider，注册工具与三个 activity 渲染器；布局交给 WorkspaceShell |
| `src/features/chat/Conversation.tsx` | 会话标题、运行状态与 CopilotChat.View；转录由 CopilotKit 拥有，欢迎内容滚动而输入框固定可见 |
| `src/features/chat/Welcome.tsx` | 星轨图形、品牌中英标语、三个任务起点；点击只填草稿，不提交 |
| `src/features/chat/ToolRow.tsx` | 一次工具调用在卡片里的**一行**（`renderToolCalls` 的通配渲染器） |
| `src/features/chat/ReasoningHeader.tsx` | 只替换思考块的**标题**，不重写折叠逻辑 |
| `src/features/shell/LeftRail.tsx` | 工作区、新任务、可搜索历史；团队协作与设置入口，共享父级 settings |
| `src/features/shell/Dialog.tsx` | 居中设置弹窗或左右抽屉；portal 到 body、背景 inert、Escape / 遮罩 / 关闭按钮、焦点恢复 |
| `src/features/shell/RightRail.tsx` | 仪表盘 / 协作 / 时间线标签；切换保留面板挂载 |
| `src/features/shell/Disclosure.tsx` | 唯一的折叠容器（真 `<details>`），刷新按钮在 `<summary>` 里 |
| `src/features/threads/ThreadList.tsx` | 工作区 → 会话两级导航，匹配标题和路径；搜索自动展开且可手动折叠、行内删除确认 |
| `src/features/threads/CheckpointTimeline.tsx` | 检查点时间线 + 「从这里继续」 |
| `src/features/context/ContextStatsPanel.tsx` | 统计请求：刷新保留旧数值、检查 abort、提示错误；展示交给 ContextDashboard |
| `src/features/moa/BranchActivityRow.tsx` | 转录内的座位行 + **注册 activity 渲染器**（`moaBranchRenderer`） |
| `src/features/moa/SubagentBoard.tsx` | 右栏座位板 |
| `src/features/moa/activityStore.ts` | 把转录里的座位镜像到右栏（模块级 store + `useSyncExternalStore`） |
| `src/features/team/AgentTaskRow.tsx` | **板子行**：一次派遣在转录里的一行（注册名 `agentTaskRenderer`，`activityType = orrery.agent.task`） |
| `src/features/team/ReviewRow.tsx` | **复核行**：交付闸门在作者回合之后重读文件的结果（`reviewRenderer`，`orrery.agent.review`） |
| `src/features/team/TeamForm.tsx` | 团队编辑窗：协作开关、lead 模型、每个专家一卡片；**保存成功后立刻重启 harness** |
| `src/features/approvals/ApprovalHost.tsx` | useInterrupt 审批卡，绑定生成时的 threadId，防止切换会话后残留；专家工具不在 lead 消息中，不能按 lead 的 callId 过滤 |
| `src/features/settings/SettingsSections.tsx` | 工作区与模型表单，共享父级 settings；凭据和 endpoint 不读回 DOM |
| `src/lib/boot.ts` | `BootInfo{url,token}`；Tauri 走 `invoke("boot_info")`，否则用 `VITE_ORRERY_*` |
| `src/lib/threads.ts` | `/api/threads*` 全部调用 |
| `src/lib/settings.ts` | `invoke("get_settings"/"set_settings")` + `/api/providers` |
| `src/lib/useSettings.ts` | 设置状态与保存后重启的处理 |
| `src/lib/useRunNonce.ts` | **run 结束信号**，驱动各面板自动重读 |
| `src/lib/format.ts` | `when / counted / seconds` 三个格式化函数（多处共用，勿另写） |
| `src/styles/app.css` | 全部样式、token、响应式抽屉、欢迎区、气泡、仪表盘与设置表单 |

---

## 3. 布局与 token（唯一的一套）

`src/styles/app.css` 顶部注释列了全部小节标题，按 `/* --- 节名 --- */` 分块：Shell / Panels / Buttons / Nav / Disclosure / Key-value / Fields / Notices / Conversations / Timeline / Model state and sub-agent seats / The model's working-out / Approval card / Context stats / Narrow windows。

**Token（`:root`，app.css 顶部）** —— 深色"太阳系"调色板（原型 `newchat_and_chat.html`）：

```
--bg #060a15  --panel #0d1424  --panel-inset #141d33
--line #1e2a44  --line-strong #2f3f66
--ink #e7edfc  --ink-muted #9dabd3  --ink-faint #6270a0
--accent #8a7cf7  --glow #8a7cf7  --danger #e0574f  --ok #4fbf8b
--radius 10px  --pad 10px  --gap 10px
--text 13px  --text-meta 12px  --text-hint 11px
--text-display 34px  --text-display-sub 30px   （只给空状态两行）
--mono ui-monospace, "Cascadia Mono", Consolas
--sans "Orrery Sans", system-ui, "Segoe UI"   （Source Han Sans SC 的字形子集）
--script "Orrery Script", "Segoe Script", "Ink Free", cursive   （打包字体 + 兜底）
```

**字体全部随包分发，不引用本机安装的东西。** `apps/desktop/src/assets/fonts/` 里三个文件共 **13MB**：`OrrerySans-Regular.otf`(6.0MB)、`OrrerySans-Bold.otf`(6.1MB)、`WindSong-Regular.ttf`(240KB)。许可与修改说明在 `apps/desktop/public/licenses/`（`public/` 是唯一被 Vite 原样复制进产物的目录，放 `src/assets/` 旁边的许可不会被分发）。

界面字体是 **Source Han Sans SC v2.005 的字形子集**（`pyftsubset`，65,535→22,983 字形），范围见 `OrrerySans-NOTICE.txt`。要点三条：

- **改名是法律要求不是口味**：裁剪属于修改，OFL 的 Reserved Font Name 条款禁止修改版继续叫 `Source`，所以 CSS 族名必须是 `Orrery Sans`。
- **故意不含**：CJK 扩展 A 及以后（`𠮷`、`𬇕`）、韩文、emoji——这些走 `system-ui` 兜底。基本区 U+4E00–9FFF **20,992 个字形一个不少**，所以通用规范汉字表 8,105 字全部由本文件渲染。
- **验证方法（重要）**：CJK 是全角，"在子集"和"回退"的 `measureText` 宽度**相同**，宽度对照组在这里失效。正确的判据是**像素墨量**：画到 canvas 上数非透明像素，再用一个私有区码位（任何字体都没有）作"必然无字形"的基线。实测：`中` 2398、`𠮷` 1733、`한` 2407、`Ω` 1937，私有区基线 **0** —— 排除的字确实由系统兜底画出来了，不是豆腐块。

字重只打 400/700 两档，CSS 里 500/600/650 按字体匹配就近落到 400 或 700（**真实字重，不是伪粗**）。zlib 对 CFF 只降到 84–85%，所以安装包增量按压缩后算：约 **+10MB**（48MB → 约 58MB，仍未重新打包实测）。

正文覆盖还有一处非做不可：CopilotKit 在 `@layer theme` 里用自己的变量给 `[data-copilotkit]` 设字体，**只在 `body` 上设盖不住转录气泡**。我们在 `:root` 赋 `--cpk-font-sans: var(--sans)` 一条就够（不在 `@layer` 内，优先级天然更高）。`--cpk-font-mono` 故意不动：路径、参数、命令行继续等宽——思源黑体的数字不是为对齐设计的。

`--text-display` 只有一个用处：空状态的标语。加它是因为 4 个字的标语用 13px 会读成正文；除此之外不要拿它当标题字号用。

`.app-shell` 上带 `dark` 类，用来选中 CopilotKit 的暗色变量表；app.css 末尾的 `.dark [data-copilotkit]` 再把那套变量重新染成本调色板。**加了新组件却忘了这个继承关系，CopilotKit 的部分就会用 shadcn 的默认色**（历史踩过一次：live 点用的是 shadcn 蓝而不是 `--glow`）。

三条硬规则，改样式前先看：

1. **只有这三种字号**，只有**一个强调色**。`--accent` 只花在「可交互」或「当前生效」上——它一旦被用来装饰，就不能再用来表达状态。
2. **状态绝不只靠颜色**：active 行同时加粗、警告同时换文案、每个状态点旁边都有文字。新增任何"红=坏"式表达都是回归。
3. 全局只有一条 `:focus-visible` 规则（`app.css` 的 `:where(button, input, select, summary, a, [tabindex])`）和一条细滚动条规则；**不要**再给单个组件写 focus ring。

**栅格**：默认左 232px / 右 288px，中间 minmax(0, 1fr)，间距 14px。1181–1350px 为左 212px / 右 264px。
≤1180px 右栏变为抽屉，顶部仍可打开；≤780px 左栏也变抽屉。真实桌面最小 900×600，必须验右抽屉与短窗口；左抽屉在浏览器验收。
顶部有左右面板开关与专注模式。输入框固定可见，欢迎内容与历史各自滚动；≤700px 高时隐藏星轨图形并压缩欢迎留白。CopilotKit.View 必须 flex:1 / min-height:0 / height:auto，不能在会话头之外再占整屏高度。

---

## 4. 组件契约（谁喂数据、什么时候刷新）

| 组件 | 数据 | 刷新触发 |
| --- | --- | --- |
| `ThreadList` | `fetchThreads` → `{threads, durable, workspace}` | `runNonce` 变化 + 手动刷新；删除后本地摘除 |

**`ThreadList` 的展开状态归用户，只有"当前会话换了工作区"才自动展开**（effect 键在 `active?.key` 上，且 `active` 为空时**什么都不做**）。后半条是这次实现里真写错又改掉的：无条件同步会让点「新任务」把用户刚打开的工作区收回去。前半条是**推理出的风险、尚未踩到**——键在列表上时，每次 `runNonce` 变化都可能弹开用户刚关上的那格；改这块时别把 effect 的键换成列表或 threads。
| `CheckpointTimeline` | `fetchCheckpoints` + `fetchResumePoint`（**一次并发取两者**，否则横幅与按钮会互相矛盾） | `runNonce` |
| `ContextStatsPanel` | `fetchContextStats(threadId)` | `runNonce`，且刷新期间**保留旧数字**（不能看起来清空） |
| `SubagentBoard` | `useSubagentPanel()`（由转录里的行镜像而来） | 无轮询——它是事件驱动 |
| `ApprovalHost` | `useInterrupt({render})` | CopilotKit 生命周期 |
| `SettingsSections` | `useSettings`（`get_settings` + `/api/providers` **一次并发取两者**） | 保存 → Rust `set_settings` 写文件并 `supervisor.restart()`；重启成功后 Rust 先更新 `BootInfo` 状态再 `reload()` 页面（`apps/desktop/src-tauri/src/harness.rs:411`）。**前端不重试握手、不轮询新端口**，所以别在这里加"连接失败请重试"的逻辑 |

**`runNonce` 是唯一的"这轮跑完了"信号**（`lib/useRunNonce.ts`）。它订阅 `agent.subscribe({onRunFinalized})`，用 `isReady` 做守卫。任何"面板显示的是上一轮的数字"的 bug，先查这里而不是加轮询。

**格式化只有一份**：`when()`（今天显示时分，否则月日）、`counted()`（≥1000 → `x.y k 字`）、`seconds()`。转录行和座位板共用它们，**这是刻意的**——两个表面显示同一个数却各写一遍格式化，迟早长得不一样。

---

## 5. 与 CopilotKit 的接缝（这里的东西会静默失效）

版本：`@copilotkit/react-core@1.87`（v2 API）、`@ag-ui/core@1.0.2`。

### 5.1 选 agent 用 `agent`，不是 `agentId`

`<CopilotKit agent="lead">`。写 `agentId="lead"` **类型合法、被接受、然后完全忽略**，UI 静默绑回 `default`（一个逐字复读的探针 agent）。判据不是 tsc，是**回复长得像 echo**。见 `features/chat/ChatShell.tsx`。

### 5.2 activity 通道是所有"进度"的唯一活路（座位 / 派遣 / 复核）

`@ag-ui/core` 有原生 `SUBAGENT_*` / `subagentRunId`，但**在 1.87 的 dist 里 grep 到 0 处**（`ACTIVITY_*` 147 处）。所以三类进度都走 `ACTIVITY_SNAPSHOT`，注册在 `ChatShell.tsx` 的 `renderActivityMessages` 数组里（**顺序无关**，按 `activityType` 匹配）：

| `activityType` | 渲染器 | 折叠用的 `messageId` |
| --- | --- | --- |
| `orrery.moa.branch` | `features/moa/BranchActivityRow.tsx` | `branchId`（座位） |
| `orrery.agent.task` | `features/team/AgentTaskRow.tsx` | `hop-<hopId>`（一次派遣一行） |
| `orrery.agent.review` | `features/team/ReviewRow.tsx` | `recheck-<round>`（一轮复核一行，**不折叠进上一轮**） |

四条都必须知道的：

- **协议有字段 ≠ 渲染层认**。任何"能不能显示"的结论必须 grep 消费方产物，最后开浏览器看那一行有没有变。
- **activity 载荷与持久消息是两半，schema 只跑在 activity 这一半**。闸门给模型的是一段 `SystemMessage` 文本（没人解析它），给界面的是一条 chunk（要过 `reviewActivityContentSchema` 的 refine）。**chunk 被拒时界面上什么都不出现，也不报错**——而转录、探针、单测可以全绿，因为它们读的都是消息。改计数/字段时，测试必须解析**生产者的输出**：`team/review.test.ts` 那条直接对 `recheckFindings` 的返回值跑 schema（三种计数变异各让它变红），`graph/reviewGate.test.ts` 那条保证**真图 stream 出来的 chunk** 过得了 `reviewActivityProgress`（它管的是"这一半有没有走到解析"，不再靠手写 fixture 自证）。
- **三行都从记录里重建**：座位行来自 `consult_panel` 的工具结果，板子行来自 hop 结束时贴在 `ToolMessage` 上的记录，复核行来自贴在复核 `SystemMessage` 上的记录（`server/history.ts` 的 `recordRows`，键名是 `orreryHop` / `orreryReview`）。**为什么是消息上的 kwargs 而不是结果正文**：正文是给 lead 读的自有工具输出，为了一个渲染器把它包成 JSON 就是让模型替界面解读数据；而 kwargs 对模型不可见、随检查点一起持久（这条持久性有测试打在真正写字节的那一层：`persistence/checkpointer.test.ts`）。**无新发现也有回执**（2026-11-29）：审查者原有的 ToolMessage 仍被丢弃，但每轮都会持久化 SystemMessage 回执，其 kwargs 保存同一个 `orreryHop` 终态记录。没有新发现、发现未通过核验或审查失败时也能回放；不增加作者回合。关闭并重新打开 SQLite 的测试已覆盖，新增路径尚未做打包窗口截图验证。
- **闸门在界面上的可见面就是复核行**。`【交付闸门】` / `【交付闸门 · 复核】` 那两段是 SystemMessage，**写给模型而不是写给人的**。打包窗口实测：`body.innerText` 里搜不到复核段那句计数（`采纳 N 条 · 驳回 N 条`），而同一段在 sidecar 的 sqlite 转录里读得到；`交付闸门` 四个字倒是能搜到，命中的是复核行的标题。**所以判"闸门跑没跑"读转录，判"人看没看见"读 `.review-row`**，两者不能互相替代——也别为了可见性把系统消息塞进气泡。

### 5.3 历史会话的回放来自 `connect`，不是本地缓存

`chat.setActiveThreadId(id)` 之后，屏幕上有没有字**只取决于** `POST /copilotkit/agent/lead/connect` 返回的事件。sidecar 侧 `CheckpointBackedRunner`（`packages/harness/src/server/runner.ts`）在内存没东西可回放时补发 `MESSAGES_SNAPSHOT`，并在有挂起审批时补 `RUN_STARTED` + `RUN_FINISHED{outcome:interrupt}`。

对 UI 的含义：**不要在客户端自己攒历史**，也不要因为"切过去是空的"就去前端加缓存——那是服务端回放路径没接上，症状在这里，根因在 runner。

### 5.4 `StrictMode` 开着

dev 下 effect 双跑。任何"把转录里的数据镜像到别处"的组件必须**幂等**（`activityStore.recordBranch` 按 `branchId` 覆盖，不按次追加）。写新的镜像 store 时照这个形状，否则右栏会出现重复行。

### 5.5 思考块：只换 header，三层 slot

`CopilotChat` → `chatView`（= `OrreryChatView`）→ `messageView` → `reasoningMessage` → `header`。折叠/自动展开/用户手动后不再干预，这些行为留给出厂组件；我们只提供标题（`ReasoningHeader.tsx`，在 `Conversation.tsx` 的 `messageView` 里接进去）。

不要用整个 `reasoningMessage` 组件替换——`SlotValue` 的类型要求你连它的 `Header/Content/Toggle` 静态命名空间一起提供，而折叠逻辑你会重写一遍。（气泡那两侧倒是真替换了，代价见 §5.8。）

### 5.6 数学公式**不要**指望渲染器

对话正文由 `streamdown@1.6.11` 渲染。它默认挂 `remark-math` + `rehype-katex`，但实测：KaTeX 产出的结构**类名全为空**（隔离渲染结果 `katex-classed nodes: 0 / classless spans: 29`），刚懒加载进来的 `katex.min.css` 无从附着，`$$\frac{1}{4}$$` 显示成 `14\frac{1}{4}`；且默认 `singleDollarTextMath:false`，行内 `$…$` 根本不解析。

结论：**别为了让公式好看去动前端**。现在由系统提示要求模型写纯文本数学（`1/4 + 1/6 = 5/12`）。上游修好类名丢失之前，任何前端改动只会让转录更差。

### 5.7 审批卡

`useInterrupt({render})`，真实参数在 `interrupt.metadata`（harness 的 `ApprovalRequest`，定义在 `packages/shared/src/permissions.ts:14`：`callId / toolName / level / gate / reason / summary / preview? / args / agent?`）。`summary` 是解析后的路径或命令行而不是模型的转述，`args` 全量展示——**审批不能是盲签**。两个按钮**都不设默认**，Enter 不能凭反射批准一次写入。`cancel()` 语义上等于拒绝，不要当"稍后再说"用。

**`agent` 是"这一问来自谁"**：只在专家那一侧存在，lead 那一侧是**没有这个键**。所以渲染条件是 `request?.agent ? <p className="approval-agent">来自专家：{agent}</p> : null`（`ApprovalHost.tsx:35`）——**不要写"来自 lead"补位**：一个凭"没设值"就断言谁在说话的表情，正是让专家的请求看起来像用户自己那个 agent 在说话的东西。这里显示的是 **id（`terra`）而不是面板上的显示名（`Terra`）**，因为这个组件手上没有 team 配置，现造显示名会让卡和设置窗各说一套。**打包窗口实测（S6c）**：一次跑里 4 张卡，只有 terra 发起 `shell` 的那张带这一行。`callId` 与 `gate` 在卡上不显示（前者是协议内部用的，后者已经反映在按钮语义里）。

### 5.8 工具调用行：注册 prop 不够，必须挂载视图

`AssistantBubble` 替换的是 CopilotKit 的 `CopilotChatAssistantMessage`，而**工具调用本来是由那个组件挂载的 `CopilotChatToolCallsView` 画的**。所以替换气泡 = 转录里看不见 agent 做了什么，那一轮只剩一张空卡。

两处都要做，缺一不可：

1. `ChatShell.tsx` 注册通配渲染器：`<CopilotKit renderToolCalls={[toolRowRenderer]}>`（`ToolRow.tsx`，`name:"*"`、`group:false`）。
2. `MessageBubbles.tsx` 在我们自己的气泡里挂载 `<CopilotChatToolCallsView message={message} messages={messages} />`。

**只做 1 不会有任何显示**——没有挂载点，注册项永远不被调用。这条是实测出来的：改动落地后跑 `read_file`，DOM 里 `.conv-row-assistant` 内容为空、`main` 里 class 含 "tool" 的元素只有审批卡的 `.approval-tool`。

状态词用工具结果自己的标记（`NEEDS_APPROVAL / DENIED / REFUSED / ERROR`）而不是翻译成"完成"：这四件事来自四种不同决定，压成一个成功状态等于告诉用户他说的"不"成功了。

**恢复运行不重新流式参数**（曾经的缺陷，已修，但机制要记住）：走"审批→回答"那条路时，新一轮 run 不会重新流式上一轮那条 assistant 消息，所以 `tool_call_chunks` 的累积表是空的，`TOOL_CALL_ARGS` 会落到 `"{}"` —— 数据没丢（检查点与冷重放都带完整 `args`），只是当轮实时流没送到。修法是 `lead.ts` 在 `request.resume !== undefined` 时先读一次 `agent.getState()`，把状态里已有的调用按 id 存进 `seedFrom()` 的**兜底表**：流式到的参数仍然优先（所以不会重复计），空字符串也按"没收到"处理而不是当成"无参数"。

对 UI 的含义：`args` 可能为空是**有信息量的**——它只在该工具真的不带参数时为空。所以 `ToolRow` 的做法是"没有就不画这一段"，绝不画 `（无参数）`。实测两条恢复路径都带参数回来：拒绝那次 `write_file | path=… content=… createParents=true | DENIED`，批准那次 `shell | command=ls -la … | 完成`。

### 5.9 配置窗口（模态，居中）

「工作台设置」统一为居中弹窗，最大 680px、最大高度 88vh；工作区 / 模型 / 协作三个标签。左栏工作区与团队入口可直接定位分类。

- 必须 portal 到 document.body。背景 #root 置 inert，关闭时先移除 inert 再恢复焦点。
- 挂载后设置 ready 再聚焦。支持 Escape、关闭按钮和遮罩关闭。Dialog 的 onClose 应保持稳定。
- 标签隐藏面板而非卸载，同次打开期间保留草稿；关闭丢弃未保存修改，保存沿用原生写配置和重启路径。
- 浏览器可打开只读设置提示、切换分类；真正工作区/模型/协作表单需要 Tauri IPC。
- 抽屉复用 Dialog，选择会话或新任务后关闭导航抽屉。

旧 scripts/probe-dialog.mjs / probe-window-s6c.mjs 依赖旧导航和弹窗选择器，使用前需更新；不要直接运行会改真实 AppData 的旧探针。原生验收使用 orrery-desktop.exe --smoke-test <全新绝对测试目录>，300 秒自动退出，或写入该目录的 smoke-stop 提前停止。

### 5.10 「自定义 endpoint」在表单里长什么样

`custom` 是唯一有**协议**下拉框的供应商，也是唯一两个字段"空着就等于没配"的供应商。四条约定：

- **字段来自 `ProviderSummary`，不是硬编码的变量名**：`protocolEnv` 决定写哪个变量，`protocols` 决定选项（**第一项 = 变量没设时 harness 用的那个**）。所以再加一家会说第三种方言时不用改这个组件。
- **没有的地方不渲染**：`protocolEnv: null` / `protocols: []` 的厂商（八家固定的）连下拉框都不出现。渲染一个写了也没人读的变量，是这个面板最难查的一类错。
- **保存比较的基准是"正在编辑的那一家"**：编辑当前供应商时和运行中的值比，编辑别的供应商时和那一家自己的默认比——照抄 `ORRERY_MODEL` 那条踩过的坑（和"现在的值"比，会把一个恰好等于上一家默认 id 的模型悄悄丢掉）。
- **必填字段用文字说，不用禁用按钮拦**：`endpointRequired` 的厂商，接口地址标签是（必填）、模型 id 标签是（必填），空着时给一句 warn。按钮**照常可点**：三个变量是各自独立写的，"先把 key 存了，地址回头再填"是正常操作，禁用保存等于不让它半成品。真正的拒绝在 harness 启动时发生，而且点名变量。
- Anthropic 选项下面常驻一句 note：base 是**前缀**，客户端自己追加 `/v1/messages`，所以结尾不要带 `/v1`（这是实测的 404，见 项目详细说明 §11.1）。这一句的价值在于它防的是唯一一个"看起来完全正确"的地址写法。

**这条没在 GUI 里验证过**：协议下拉框、两条 warn、note 文案都只过了类型检查和逻辑（`SettingsSections.tsx` 的派生值在浏览器里可以构造，但保存要真 IPC + 重启 harness）。要验仍走 §8 的打包 + CDP 路子，并且要先在设置文件里配上 `ORRERY_CUSTOM_*`。

### 5.11 板子行：一次派遣在转录里的一行

`orrery.agent.task`，组件 `features/team/AgentTaskRow.tsx:16-24`。一行代表**一次派遣**（`messageId = hop-<hopId>`），状态从 `running → done / failed` 原地折叠，不是每来一块加一行。

- 类名：`.agent-task` + `.agent-task-{running|done|failed}`，子元素 `.agent-task-dot / -name / -state`，容器 `role="status"`。
- 文案：running `工作中 N 字`、done `N 字`、failed `失败：{error ?? "未知原因"}`。字数走 `lib/format.ts` 的 `counted()`（≥1000 → `1.2k 字`）；**这三个格式化函数别另写一份**。
- 载荷里 **`agentId` 不显示**，显示的是 `label`（截 40 字，`team.ts:110`），`error` 截 400。名字超长靠 CSS 省略号（`app.css:1479-1485`），圆点颜色与脉冲在 `app.css:1466-1478`，failed 用 danger（`:1492`）。
- 进度节流是 harness 侧的 `PROGRESS_CHARS = 200`（`team/runtime.ts:49`），所以字数是"每 200 字一跳"的近似节奏，不是实时计数——别在 UI 上再做平滑。
- 打包窗口实测：一次跑里同时出现 `Terra 1.2k 字` 与 `Saturn 614 字` 两行（派遣行 + 审查者那一跳），**同一条 custom 通道，两种行**——解析按载荷的 `type` 字段分流，不靠 schema 相似。

### 5.12 复核行：交付闸门重读文件之后

`orrery.agent.review`，组件 `features/team/ReviewRow.tsx:21-45`，一行代表**一轮复核**（`messageId = recheck-<round>`）。**故意不折叠进上一轮**：有意义的数字是轮与轮之间的变化，两行各说各的比一行"最新的"更能说明闸门在动。

- 标题 `交付闸门复核 · 第 {round} 轮`；三桶 `仍然成立 X · 行已改动 Y · 读不到 Z`；表态 `采纳 a · 驳回 b · 未表态 c`，**只在 `offList > 0` 时**追加 ` · 另有 N 条针对清单外的行`。
- 两个视觉状态由 `still > 0` 决定：`.review-row-open`（此时计数文字用 danger 色，`app.css:1522`）/ `.review-row-clear`。**分色是有意的**：`仍然成立 0` 与 `行已改动 3` 对读者是两件事——后者只说"这行我看不见了"，不说"问题解决了"。
- 逐条列表**只列 `bucket === "still"`** 的行，格式 `{file}:{line} · {detail}`，未表态的追加 ` · 未表态`。
- **不显示的字段**：`checked`、`unansweredBlockers`、每条的 `severity`。这三个是刻意的（前者与行数同义，后两者分别由颜色和追问行为体现），**不要当遗漏补上**。
- 载荷约束：`detail` ≤160、清单 ≤20 且 still 优先；**计数与清单加起来不等于长度就整条被拒**（见 §5.2 第二条）。窗口实测文本：`交付闸门复核 · 第 1 轮 仍然成立 3 · 行已改动 0 · 读不到 0 / 采纳 0 · 驳回 3 · 未表态 0`。

### 5.13 团队编辑窗，以及"保存之后为什么窗口闪一下"

TeamForm.tsx 位于统一设置的「协作」标签。开发模式入口可打开只读提示，真正编辑与保存仍需要 Tauri IPC。

- 头部：`开启多专家协作` 开关 + lead 的模型（lead 用 `model: null` 是"用会话正在跑的那个"，不是没填完）。
- `新建专家`（`TeamForm.tsx:68-85`）追加一张**带默认值的空卡片**：id `agent-xxxx`、label `新专家`、`persona` 空、能力只有 `read_file`、`可被派遣` 打开。所以开着协作直接保存会被拒（"每个启用专家的模型与职责提示词非空"）——**这是有意的**：一个没有职责提示词的专家等于用同一个提示词多问一次。每卡片另有 `删除`（`:188`）。
- 每个专家一卡片：代号 `id`、显示名 `label`、启用、删除、职责提示词 `persona`（textarea）、供应商 + 模型 id、能力勾选（来自 `AGENT_CAPABILITIES`）、触发方式 `可被派遣` / `交付前审查`。
- 卡片下面那句 note（`会写盘 → 串行执行` / `只读 → 可与其他只读专家并行`，`.is-serial`）是**从能力清单推导的**，不是第二个可配的字段——存储里出现"并发类别"这种字段就是下一个 bug。
- **校验错误不禁用保存**：`POST /api/team` 逐条回显在 `<ul className="team-errors">`（`:132-140`），错误文案形如 `experts[2] (saturn)：模型未指定`，因为屏幕上是五行卡片而不是一个能标红的字段。`beforeDelivery` 只能有一个也是这么报的。
- **保存 = 重启**：`saveTeam` 成功 → `await restartHarness()` → `onClose()`（`:47-51`），按钮文案 `保存中… / 保存并重启`，note `保存会重启 harness。`。图拓扑在 harness 启动时定（项目详细说明 §8.1），不重启就还是旧队伍。
- **没有 spinner**：Rust 侧 `restart_harness` 只置一个标志位（`harness.rs:330-332`），worker 在 `wait_for_exit` 里重启 sidecar、写新的 `BootInfo`，然后 `window.reload()`（`:414-421,489-496`）。**窗口闪一下／白一下就是重启的全部可见信号**，不要为此加假进度条；要改这个体验就得连 `BootInfo` 的读回一起做，别只动 UI。

---

## 6. 数据契约（`/api/*`，全部带 `Authorization: Bearer <token>`）

| 端点 | 消费者 |
| --- | --- |
| `GET /api/threads` → `{threads, durable, workspace}` | ThreadList |
| `DELETE /api/threads/:id` → 先停 run 再清两个库 | ThreadList 的删除 |
| `GET /api/threads/:id/context` | ContextStatsPanel |
| `GET /api/threads/:id/checkpoints[/:cid]` | CheckpointTimeline |
| `GET/POST /api/threads/:id/resume-point` | 「从这里继续」/「取消」 |
| `GET /api/providers` | SettingsSections |
| `GET /api/team` → 队伍 + 可能的错误说明；`POST /api/team` → 逐条问题 | TeamForm（保存后紧接 `invoke("restart_harness")`） |
| `GET /health` | Rust 侧握手轮询，**不鉴权**（拿到 token 之前就要能用） |

几条必须知道的字段语义：

- **`durable` 与列表分开返回**：空数组表达不出"你还没有会话"和"历史库没打开"的区别，而这两件事对担心丢工作的人完全不同。
- **`ThreadSummary.workspace` 可以缺失**：缺失 = 早于该记录的历史，UI 归入「未分类」，**不要猜一个当前目录填上去**。
- **`GET /api/providers` 报的是"问到了什么"，不是"能用的是什么"**：`active` 是请求的名字（未注册也照原样回，面板显示"未注册"），`protocol` 同理（不认识的值照原样回，选择框给它留一个标着「不认识」的 option）。**表单不修复配置**——把它归一成 `openai` 会让窗口显示一个"没坏"的值，而 harness 正在因为同一个值拒绝启动。`defaultModel: ""` 与 `endpointRequired: true` 成对出现：前者是"没有兜底"，后者是"这件事要告诉用户"，缺了后者表单就会承诺 留空不修改。
- **`GET /api/team` 把"没配好"当一种可显示的状态**，而不是一个 4xx：损坏、版本不认识、结构不符，都返回"未配置 + 一句错误说明"，**磁盘字节原样保留**。这条决定了面板的行为——界面可以在读完之后立刻显示错误，但**不能因此替用户"重置成默认值"**（看一眼界面就丢了队伍是不可接受的）。`POST` 的返回是**一行一个问题**，面板原样列出，不做汇总。

---

## 7. 文案规则（这个 app 有过一次专门的删减）

- 只保留"**删掉会让人误读**"的句子：`按字符估算`（否则估算值被当测量值）、删除前的 `会清掉检查点与缓存正文，不可恢复`、`保存会重启 harness`、每个输入框下面的变量名（那是发现自己在配错供应商的唯一线索）。
- **数字要么测量、要么标估算**；零状态只报数、不解释原因（它区分不了原因）。
- 屏幕上**不留英文**（`Thought for …` 这类出厂文案就是因此被换掉的）。**唯一例外是刻意的**：空状态副行是主标语的英文译文，用花体（`--script`）排，读作"声音"而不是"信息"。规则针对的是**没人选择的出厂文案**，不是设计选择的译文——别把它当残留清掉。
- 220px 的栏里不写从句。状态块要能被竖着扫，而不是读成一段话。

---

## 8. 怎么验证（不看截图不算验证）

```bash
pnpm dev                      # harness:127.0.0.1:4000 + vite:127.0.0.1:1420
```

浏览器打开 **`http://localhost:1420/`**（`localhost` 与 `127.0.0.1` 两个 origin 都已在 `allowedOrigins` 里，实测用前者；`tauri://localhost` 那两个只在打包版里出现）。用 browser-use 时：

1. **判据用 DOM 计数**，不用"看起来对"：`.conv-row`（一轮）、`.tool-row`（一次工具调用）、`.reasoning-head` 的 `aria-expanded`、`.moa-branch-name` 的条数、`.agent-task`（派遣行）、`.review-row`（复核行）、`.approval` + `.approval-agent`（审批卡与其"来自谁"那一行）、`body.innerText` 里不该出现的英文串。两条气泡现在都带 `data-message-id`，但**别拿它当轮数**（思考块也带，会多算）。
2. **区分浏览器与原生验收**：隔离测试库可在浏览器回放 Markdown、工具、思考、活动与审批记录，这些不依赖 Tauri IPC。工作区/模型/团队表单与保存需要原生窗口。种子回放不代表真实模型全流程。
3. **服务端事实用 curl 直读**，比看 UI 快且不含糊：SSE 事件数、`GET /api/threads` 的 JSON。闸门这类"持久消息 + 活动行"双产物尤其要看两半：转录里有没有 `【交付闸门】`/`【交付闸门 · 复核】` 说明**跑没跑**，`.review-row` 在不在说明**画面有没有**——这两件事不一致时，问题在 chunk 的 schema 那一半（§5.2）。
4. 涉及"跨重启"的行为必须**真的重启 sidecar**（`touch packages/harness/src/index.ts` 让 tsx watch 重启即可），否则你验的是进程内存。
5. 最后**截图**，并说清哪些部分仍未肉眼验证。

类型检查、构建之外要验实际界面；按变更范围跑回归。至少检查 1280×840、900×600、小屏抽屉、键盘、草稿、搜索与历史回放。

---

## 9. 已知陷阱（症状 → 原因）

| 症状 | 原因 / 位置 |
| --- | --- |
| 回复像复读机 | 绑到了 `default` agent，见 §5.1 |
| 切历史会话是空白 | `connect` 没回放，见 §5.3；**不是**前端缓存问题 |
| 刷新按钮一点就把整节收起 | 忘了 `preventDefault()+stopPropagation()`（`Disclosure.tsx:40`） |
| 面板在 run 结束后不更新 | 没接 `runNonce` |
| 右栏出现重复座位 | 镜像 store 不幂等 + StrictMode 双跑（§5.4） |
| 侧栏某行点了没反应 / 嵌套按钮无效 | 行必须是"外壳 + 兄弟按钮"，不能按钮套按钮 |
| 长路径把面板撑成六行 | 用 `.kv-path`（两行等宽 + `title` 看全文），不要新写换行规则 |
| 公式显示成 `14\frac{1}{4}` | §5.6，别在前端修 |
| 工具调用那一轮是一张**空卡** | 替换了 assistant 气泡却没挂载 `CopilotChatToolCallsView`（§5.8） |
| 审批之后工具行没有参数 | 恢复的 run 不重新流式参数，靠 `lead.ts` 的 `seedFrom` 兜底（§5.8）；UI 侧永远不要写"（无参数）" |
| 提示消息指向一个不存在的按钮 | 改了导航项名字却没同步 `SETUP_MESSAGES`（`packages/harness/src/server/app.ts`）——文案与控件名是**两处**，改一处必查另一处 |
| 新加的组件颜色不对（偏蓝/偏灰） | 忘了 `.app-shell.dark` 与 `.dark [data-copilotkit]` 的变量覆写关系（§3），CopilotKit 在用 shadcn 默认色 |
| 改了 `body` 字体但转录没变 | 转录在 `[data-copilotkit]` 下，它读 `--cpk-font-sans`（§3）。另外 CopilotKit 还会从远端拉 Plus Jakarta Sans——桌面应用离线时那请求必然失败，赋了这个变量就不依赖它 |
| 字体"用了"但其实是回退 | 别信 CSS 写没写，量：`performance.getEntriesByType("resource")` 里要有那个 `.otf`，且同一段文字在目标字体与 `system-ui`/等宽下测出**不同宽度** |
| 用宽度验证 CJK 字体是否生效 | **无效**：汉字全角，回退与真字体都是 1em。改用像素墨量（画 canvas 数非透明像素）+ 一个私有区码位作"必然无字形"基线，见 §3 |
| 重开旧会话后板子行/复核行没了 | 先查记录在不在：hop 的 `ToolMessage.additional_kwargs.orreryHop`、复核 `SystemMessage` 的 `orreryReview`（§5.2）。**审查者每轮都有 SystemMessage 回执**，即使没有新发现，`additional_kwargs.orreryHop` 也应存在并可回放。别在前端"缓存一下再补" |
| 界面行与直播时看到的数字不一样 | 记录与 chunk 出自两处推导。今天它们是同一个对象（`emit` 写 chunk 时顺手写记录），改这里必须保持"只有一个答案"（`runtime.test.ts` 与 `reviewGate.test.ts` 各断一条相等） |
| 闸门明明跑了（转录里有复核段），界面上一个复核行都没有 | activity chunk 过不了 `reviewActivityContentSchema` 的 refine（计数与清单不一致就整条丢，且不报错）。查生产者：`team/review.ts` 的 `recheckFindings`。这条真中过一次——单测与探针全绿，因为它们读的都是消息那一半（§5.2） |
| 离开会话后旧审批残留 | CopilotKit 保留 interrupt element；ApprovalHost 必须绑定原 threadId；专家工具不在 lead 消息里，不可只按 lead 的 callId 过滤 |
| 存了团队但行为没变 | 拓扑在 harness 启动时读一次；保存路径已经替你 `restart_harness`，**手工改 team.json 不会**。可见信号是窗口 reload，没有 spinner（§5.13） |

---

## 10. 别做的事

- **不要动 `UI.html` / `newchat_and_chat.html`**（仓库根）。它们是已跟踪的历史设计模板，不是应用构建产物。
- 不引入 UI 组件库 / 路由 / 状态管理库，沿用 React 组件、activity store 与 app.css。
- **字体/图片这类第三方资产：随包分发，不要引用系统安装的东西。** 任何被复制进发布物的资产都必须带上它的许可——字体放 `src/assets/fonts/`，许可文本放 **`public/licenses/`**（否则不进 dist）。
- 不在 `app.css` 之外写样式，不加新 token；要新颜色先问"它表达状态还是装饰"。
- 不为了"看起来更满"往栏里加解释性句子（§7）。
- 对话气泡、输入框、会话头、空状态标语**都已经是我们的了**（`Conversation.tsx` / `Welcome.tsx`）。
- 欢迎区和输入框的出厂英文已替换：`How can I help you today?` 被 `welcomeScreen.welcomeMessage` 换掉，`AI can make mistakes…` 那句是 `CopilotChatInput.Disclaimer`——我们替换了输入框，它随之消失（不是刻意删的，是换输入框的副作用，别以为是配置项）。拉丁文字还包括品牌副标、Markdown 操作名称、产品名 `Orrery` 和**内容自带**的（工具名 `shell`、`command=…`、风险等级 `execute`、模型用英文思考的 reasoning 正文）。
- 连接读屏提示已通过 chatConnectingLabel 本地化。第三方 Markdown 的代码块/表格操作仍有英文辅助名称，不能宣称全部英文清零。
- 查英文残留**不要用"元素只有一个文本子节点"那种式子**——它会漏掉页脚和 sr-only，我就是这样在本文档里写错过一句"欢迎语是唯一剩下的英文"。正确做法是走文本节点并排除不可见元素：

  ```js
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  // 收集 /[A-Za-z]{3,}/ 且 parentElement.offsetParent !== null 的文本
  ```
