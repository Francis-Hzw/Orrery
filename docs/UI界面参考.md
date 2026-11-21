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

- **两条通道，别混用**：对话本身 = CopilotKit（`/copilotkit`）；会话列表、时间线、上下文统计、供应商 = 自己的 `/api/*`（Hono），带同一个 bearer token。
- 前端**不碰文件系统**，一切经 sidecar；原生能力只有文件夹选择器与读写设置文件（Tauri `invoke`）。
- 窗口在 Rust 侧创建：`apps/desktop/src-tauri/src/lib.rs:108`，`inner_size 1280×840`、`min_inner_size 900×600`。**最小宽度 900 决定了哪条 CSS 断点可达**（见 §3），也决定了 220px 栏宽是硬约束。

---

## 2. 文件地图（行数会漂，职责不会）

| 路径 | 职责 |
| --- | --- |
| `apps/desktop/index.html` | `lang="zh-CN"`、只有 `#root` |
| `src/main.tsx` | 挂 `App`，**开着 `StrictMode`**（dev 下 effect 跑两遍，见 §5.4） |
| `src/App.tsx` | boot 解析 + 两个兜底屏（`无法连接 harness：…` / `正在启动 harness…`） |
| `src/features/chat/ChatShell.tsx` | CopilotKit provider + 三栏骨架；reasoning header 的 slot 注入点 |
| `src/features/chat/ReasoningHeader.tsx` | 只替换思考块**标题**，不重写折叠逻辑 |
| `src/features/shell/LeftRail.tsx` | 导航（新任务 / 新建工作区 / 设置）+ 设置分节 + 会话 + 时间线 |
| `src/features/shell/RightRail.tsx` | 座位板 + 上下文统计 |
| `src/features/shell/Disclosure.tsx` | 唯一的折叠容器（真 `<details>`），刷新按钮在 `<summary>` 里 |
| `src/features/threads/ThreadList.tsx` | 会话列表，按工作区分组，行内删除确认 |
| `src/features/threads/CheckpointTimeline.tsx` | 检查点时间线 + 「从这里继续」 |
| `src/features/context/ContextStatsPanel.tsx` | 上下文管理器的账目 |
| `src/features/moa/BranchActivityRow.tsx` | 转录内的座位行 + **注册 activity 渲染器**（`moaBranchRenderer`） |
| `src/features/moa/SubagentBoard.tsx` | 右栏座位板 |
| `src/features/moa/activityStore.ts` | 把转录里的座位镜像到右栏（模块级 store + `useSyncExternalStore`） |
| `src/features/approvals/ApprovalHost.tsx` | 审批卡（`useInterrupt`），渲染在对话下方 |
| `src/features/settings/SettingsSections.tsx` | 两个配置分节（工作区 / 模型），摘要态 + 编辑态 |
| `src/lib/boot.ts` | `BootInfo{url,token}`；Tauri 走 `invoke("boot_info")`，否则用 `VITE_ORRERY_*` |
| `src/lib/threads.ts` | `/api/threads*` 全部调用 |
| `src/lib/settings.ts` | `invoke("get_settings"/"set_settings")` + `/api/providers` |
| `src/lib/useSettings.ts` | 设置状态与保存后重启的处理 |
| `src/lib/useRunNonce.ts` | **run 结束信号**，驱动各面板自动重读 |
| `src/lib/format.ts` | `when / counted / seconds` 三个格式化函数（多处共用，勿另写） |
| `src/styles/app.css` | 全部样式，1078 行，按节分隔（见 §3） |

---

## 3. 布局与 token（唯一的一套）

`src/styles/app.css` 顶部注释列了全部小节标题，按 `/* --- 节名 --- */` 分块：Shell / Panels / Buttons / Nav / Disclosure / Key-value / Fields / Notices / Conversations / Timeline / Model state and sub-agent seats / The model's working-out / Approval card / Context stats / Narrow windows。

**Token（`:root`，app.css:16-36）**

```
--bg #f5f5f5  --panel #f9f9fc  --panel-inset #efeff3
--line #dcdce0  --line-strong #c8c8cf
--ink #2a2a2e  --ink-muted #6b6b72  --ink-faint #9a9aa1
--accent #3860a8  --danger #b03a24  --ok #2f7d32
--radius 6px  --pad 10px  --gap 10px
--text 13px  --text-meta 12px  --text-hint 11px
--mono ui-monospace, "Cascadia Mono", Consolas
```

三条硬规则，改样式前先看：

1. **只有这三种字号**，只有**一个强调色**。`--accent` 只花在「可交互」或「当前生效」上——它一旦被用来装饰，就不能再用来表达状态。
2. **状态绝不只靠颜色**：active 行同时加粗、警告同时换文案、每个状态点旁边都有文字。新增任何"红=坏"式表达都是回归。
3. 全局只有一条 `:focus-visible` 规则（`app.css` 的 `:where(button, input, select, summary, a, [tabindex])`）和一条细滚动条规则；**不要**再给单个组件写 focus ring。

**栅格**：`.app-body { grid-template-columns: 18fr 64fr 18fr }`（app.css:116）。两栏各约 220px——这就是"文案要短"的物理原因：220px 里一个带从句的句子会排成十几行锯齿。
断点 `@media (max-width: 1100px)` → `20fr 80fr`（右栏消失）、`760px` → `1fr`（只剩对话）。窗口最小 900px，所以**1100 那条在真实应用里可达**（900–1100 之间右栏会收起），而 **760 那条永不可达**——左栏不会在应用里消失，只会在浏览器调试时消失。别把"我在浏览器里看不到左栏"当成 bug。

---

## 4. 组件契约（谁喂数据、什么时候刷新）

| 组件 | 数据 | 刷新触发 |
| --- | --- | --- |
| `ThreadList` | `fetchThreads` → `{threads, durable, workspace}` | `runNonce` 变化 + 手动刷新；删除后本地摘除 |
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

### 5.2 activity 通道是 MoA 进度的唯一活路

`@ag-ui/core` 有原生 `SUBAGENT_*` / `subagentRunId`，但**在 1.87 的 dist 里 grep 到 0 处**（`ACTIVITY_*` 147 处）。所以座位进度走 `ACTIVITY_SNAPSHOT`：

- 注册点：`<CopilotKit renderActivityMessages={[moaBranchRenderer]}>`，`activityType = "orrery.moa.branch"`（常量在 `@orrery/shared`）。
- **每个座位一个稳定 `messageId`**，快照按 id 折叠成一行；`replace:true`。
- 协议有字段 ≠ 渲染层认。任何"能不能显示"的结论必须**grep 消费方产物**，最后还要开浏览器看那一行有没有变。

### 5.3 历史会话的回放来自 `connect`，不是本地缓存

`chat.setActiveThreadId(id)` 之后，屏幕上有没有字**只取决于** `POST /copilotkit/agent/lead/connect` 返回的事件。sidecar 侧 `CheckpointBackedRunner`（`packages/harness/src/server/runner.ts`）在内存没东西可回放时补发 `MESSAGES_SNAPSHOT`，并在有挂起审批时补 `RUN_STARTED` + `RUN_FINISHED{outcome:interrupt}`。

对 UI 的含义：**不要在客户端自己攒历史**，也不要因为"切过去是空的"就去前端加缓存——那是服务端回放路径没接上，症状在这里，根因在 runner。

### 5.4 `StrictMode` 开着

dev 下 effect 双跑。任何"把转录里的数据镜像到别处"的组件必须**幂等**（`activityStore.recordBranch` 按 `branchId` 覆盖，不按次追加）。写新的镜像 store 时照这个形状，否则右栏会出现重复行。

### 5.5 思考块：只换 header，三层 slot

`CopilotChat` → `chatView` → `messageView` → `reasoningMessage` → `header`。折叠/自动展开/用户手动后不再干预，这些行为留给出厂组件；我们只提供标题（`ReasoningHeader.tsx`）。

不要用整个 `reasoningMessage` 组件替换——`SlotValue` 的类型要求你连它的 `Header/Content/Toggle` 静态命名空间一起提供，而折叠逻辑你会重写一遍。

### 5.6 数学公式**不要**指望渲染器

对话正文由 `streamdown@1.6.11` 渲染。它默认挂 `remark-math` + `rehype-katex`，但实测：KaTeX 产出的结构**类名全为空**（隔离渲染结果 `katex-classed nodes: 0 / classless spans: 29`），刚懒加载进来的 `katex.min.css` 无从附着，`$$\frac{1}{4}$$` 显示成 `14\frac{1}{4}`；且默认 `singleDollarTextMath:false`，行内 `$…$` 根本不解析。

结论：**别为了让公式好看去动前端**。现在由系统提示要求模型写纯文本数学（`1/4 + 1/6 = 5/12`）。上游修好类名丢失之前，任何前端改动只会让转录更差。

### 5.7 审批卡

`useInterrupt({render})`，真实参数在 `interrupt.metadata`（harness 的 `ApprovalRequest`，定义在 `packages/shared/src/permissions.ts:14`：`callId / toolName / level / gate / reason / summary / preview? / args`）。`summary` 是解析后的路径或命令行而不是模型的转述，`args` 全量展示——**审批不能是盲签**。两个按钮**都不设默认**，Enter 不能凭反射批准一次写入。`cancel()` 语义上等于拒绝，不要当"稍后再说"用。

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
| `GET /health` | Rust 侧握手轮询，**不鉴权**（拿到 token 之前就要能用） |

两个必须知道的字段语义：

- **`durable` 与列表分开返回**：空数组表达不出"你还没有会话"和"历史库没打开"的区别，而这两件事对担心丢工作的人完全不同。
- **`ThreadSummary.workspace` 可以缺失**：缺失 = 早于该记录的历史，UI 归入「未分类」，**不要猜一个当前目录填上去**。

---

## 7. 文案规则（这个 app 有过一次专门的删减）

- 只保留"**删掉会让人误读**"的句子：`按字符估算`（否则估算值被当测量值）、删除前的 `会清掉检查点与缓存正文，不可恢复`、`保存会重启 harness`、每个输入框下面的变量名（那是发现自己在配错供应商的唯一线索）。
- **数字要么测量、要么标估算**；零状态只报数、不解释原因（它区分不了原因）。
- 屏幕上**不留英文**（`Thought for …` 这类出厂文案就是因此被换掉的）。
- 220px 的栏里不写从句。状态块要能被竖着扫，而不是读成一段话。

---

## 8. 怎么验证（不看截图不算验证）

```bash
pnpm dev                      # harness:127.0.0.1:4000 + vite:127.0.0.1:1420
```

浏览器打开 **`http://localhost:1420/`**（`localhost` 与 `127.0.0.1` 两个 origin 都已在 `allowedOrigins` 里，实测用前者；`tauri://localhost` 那两个只在打包版里出现）。用 browser-use 时：

1. **判据用 DOM 计数**，不用"看起来对"：`document.querySelectorAll('main [data-message-id]').length`、`.reasoning-head` 的 `aria-expanded`、`body.innerText.includes("Thought for")` 之类。
2. **服务端事实用 curl 直读**，比看 UI 快且不含糊：SSE 事件数、`GET /api/threads` 的 JSON。
3. 涉及"跨重启"的行为必须**真的重启 sidecar**（`touch packages/harness/src/index.ts` 让 tsx watch 重启即可），否则你验的是进程内存。
4. 最后**截图**，并说清哪些部分仍未肉眼验证。

`pnpm -r typecheck && pnpm -r test && pnpm -r build` 是底线，不是证据——它们证明代码能编译，不证明界面变了。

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
| 提示消息指向一个不存在的按钮 | 改了导航项名字却没同步 `SETUP_MESSAGES`（`packages/harness/src/server/app.ts`）——文案与控件名是**两处**，改一处必查另一处 |

---

## 10. 别做的事

- **不要动 `UI.html`**（仓库根）。那是设计模板，不是产物，也不进版本库。
- 不引入 UI 组件库 / 路由 / 状态管理库。这套界面是 `apps/desktop/src` 下的 23 个文件（22 个 TS/TSX + 一个 `app.css`）、一个模块级 store，够了。
- 不在 `app.css` 之外写样式，不加新 token；要新颜色先问"它表达状态还是装饰"。
- 不为了"看起来更满"往栏里加解释性句子（§7）。
- 不碰 CopilotKit 自带对话外壳的样式（欢迎语、气泡、输入框）——目前只包了容器；要对齐调色板是一次独立的工作。
