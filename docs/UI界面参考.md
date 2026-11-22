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
| `src/features/chat/ChatShell.tsx` | CopilotKit provider + 三栏骨架；把 `OrreryChatView` 与 `toolRowRenderer` 交进去 |
| `src/features/chat/Conversation.tsx` | **对话区本体**（原型 `newchat_and_chat.html` 落地）：会话头（线程标题 + 运行状态）、输入框、两条气泡；转录仍由 CopilotKit 拥有 |
| `src/features/chat/Welcome.tsx` | 空状态两行都是品牌语（「拨动星轨」/「让我们联结群星」），不承载说明。只接 `welcomeScreen.welcomeMessage`，输入框与建议词条仍由出厂屏渲染 |
| `src/features/chat/ToolRow.tsx` | 一次工具调用在卡片里的**一行**（`renderToolCalls` 的通配渲染器） |
| `src/features/chat/ReasoningHeader.tsx` | 只替换思考块的**标题**，不重写折叠逻辑 |
| `src/features/shell/LeftRail.tsx` | 导航（新任务 / 新建工作区 / 设置）+ 摘要面板 + 会话 + 时间线；**持有 `useSettings` 并把它交给摘要与表单两边**；打开设置窗口 |
| `src/features/shell/Dialog.tsx` | 居中小窗口（portal 到 body、遮罩、打开时 `#root` 置 `inert`、Escape / 遮罩 / × 关闭、焦点进出） |
| `src/features/shell/RightRail.tsx` | 座位板 + 上下文统计 |
| `src/features/shell/Disclosure.tsx` | 唯一的折叠容器（真 `<details>`），刷新按钮在 `<summary>` 里 |
| `src/features/threads/ThreadList.tsx` | 会话导航，**两级**：工作区行 → 点开才列该工作区的会话；行内删除确认 |
| `src/features/threads/CheckpointTimeline.tsx` | 检查点时间线 + 「从这里继续」 |
| `src/features/context/ContextStatsPanel.tsx` | 上下文管理器的账目 |
| `src/features/moa/BranchActivityRow.tsx` | 转录内的座位行 + **注册 activity 渲染器**（`moaBranchRenderer`） |
| `src/features/moa/SubagentBoard.tsx` | 右栏座位板 |
| `src/features/moa/activityStore.ts` | 把转录里的座位镜像到右栏（模块级 store + `useSyncExternalStore`） |
| `src/features/approvals/ApprovalHost.tsx` | 审批卡（`useInterrupt`），渲染在对话下方 |
| `src/features/settings/SettingsSections.tsx` | 拆两半：`SettingsSummaries` 留在栏里只报告，`SettingsForm` 进弹层只修改。**两边共用父级传入的 `settings`，不各自 `useSettings`** |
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

**Token（`:root`，app.css 顶部）** —— 深色"太阳系"调色板（原型 `newchat_and_chat.html`）：

```
--bg #060a15  --panel #0d1424  --panel-inset #141d33
--line #1e2a44  --line-strong #2f3f66
--ink #e7edfc  --ink-muted #9dabd3  --ink-faint #6270a0
--accent #8a7cf7  --glow #8a7cf7  --danger #e0574f  --ok #4fbf8b
--radius 6px  --pad 10px  --gap 10px
--text 13px  --text-meta 12px  --text-hint 11px
--text-display 40px  --text-display-sub 36px   （只给空状态两行）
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

**栅格**：`.app-body { grid-template-columns: 18fr 64fr 18fr }`（app.css:116）。两栏各约 220px——这就是"文案要短"的物理原因：220px 里一个带从句的句子会排成十几行锯齿。
断点 `@media (max-width: 1100px)` → `20fr 80fr`（右栏消失）、`760px` → `1fr`（只剩对话）。窗口最小 900px，所以**1100 那条在真实应用里可达**（900–1100 之间右栏会收起），而 **760 那条永不可达**——左栏不会在应用里消失，只会在浏览器调试时消失。别把"我在浏览器里看不到左栏"当成 bug。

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

`CopilotChat` → `chatView`（= `OrreryChatView`）→ `messageView` → `reasoningMessage` → `header`。折叠/自动展开/用户手动后不再干预，这些行为留给出厂组件；我们只提供标题（`ReasoningHeader.tsx`，在 `Conversation.tsx` 的 `messageView` 里接进去）。

不要用整个 `reasoningMessage` 组件替换——`SlotValue` 的类型要求你连它的 `Header/Content/Toggle` 静态命名空间一起提供，而折叠逻辑你会重写一遍。（气泡那两侧倒是真替换了，代价见 §5.8。）

### 5.6 数学公式**不要**指望渲染器

对话正文由 `streamdown@1.6.11` 渲染。它默认挂 `remark-math` + `rehype-katex`，但实测：KaTeX 产出的结构**类名全为空**（隔离渲染结果 `katex-classed nodes: 0 / classless spans: 29`），刚懒加载进来的 `katex.min.css` 无从附着，`$$\frac{1}{4}$$` 显示成 `14\frac{1}{4}`；且默认 `singleDollarTextMath:false`，行内 `$…$` 根本不解析。

结论：**别为了让公式好看去动前端**。现在由系统提示要求模型写纯文本数学（`1/4 + 1/6 = 5/12`）。上游修好类名丢失之前，任何前端改动只会让转录更差。

### 5.7 审批卡

`useInterrupt({render})`，真实参数在 `interrupt.metadata`（harness 的 `ApprovalRequest`，定义在 `packages/shared/src/permissions.ts:14`：`callId / toolName / level / gate / reason / summary / preview? / args`）。`summary` 是解析后的路径或命令行而不是模型的转述，`args` 全量展示——**审批不能是盲签**。两个按钮**都不设默认**，Enter 不能凭反射批准一次写入。`cancel()` 语义上等于拒绝，不要当"稍后再说"用。

### 5.8 工具调用行：注册 prop 不够，必须挂载视图

`AssistantBubble` 替换的是 CopilotKit 的 `CopilotChatAssistantMessage`，而**工具调用本来是由那个组件挂载的 `CopilotChatToolCallsView` 画的**。所以替换气泡 = 转录里看不见 agent 做了什么，那一轮只剩一张空卡。

两处都要做，缺一不可：

1. `ChatShell.tsx` 注册通配渲染器：`<CopilotKit renderToolCalls={[toolRowRenderer]}>`（`ToolRow.tsx`，`name:"*"`、`group:false`）。
2. `Conversation.tsx` 在我们自己的气泡里挂载 `<CopilotChatToolCallsView message={message} messages={messages} />`。

**只做 1 不会有任何显示**——没有挂载点，注册项永远不被调用。这条是实测出来的：改动落地后跑 `read_file`，DOM 里 `.conv-row-assistant` 内容为空、`main` 里 class 含 "tool" 的元素只有审批卡的 `.approval-tool`。

状态词用工具结果自己的标记（`NEEDS_APPROVAL / DENIED / REFUSED / ERROR`）而不是翻译成"完成"：这四件事来自四种不同决定，压成一个成功状态等于告诉用户他说的"不"成功了。

**恢复运行不重新流式参数**（曾经的缺陷，已修，但机制要记住）：走"审批→回答"那条路时，新一轮 run 不会重新流式上一轮那条 assistant 消息，所以 `tool_call_chunks` 的累积表是空的，`TOOL_CALL_ARGS` 会落到 `"{}"` —— 数据没丢（检查点与冷重放都带完整 `args`），只是当轮实时流没送到。修法是 `lead.ts` 在 `request.resume !== undefined` 时先读一次 `agent.getState()`，把状态里已有的调用按 id 存进 `seedFrom()` 的**兜底表**：流式到的参数仍然优先（所以不会重复计），空字符串也按"没收到"处理而不是当成"无参数"。

对 UI 的含义：`args` 可能为空是**有信息量的**——它只在该工具真的不带参数时为空。所以 `ToolRow` 的做法是"没有就不画这一段"，绝不画 `（无参数）`。实测两条恢复路径都带参数回来：拒绝那次 `write_file | path=… content=… createParents=true | DENIED`，批准那次 `shell | command=ls -la … | 完成`。

### 5.9 配置窗口（模态，居中）

「新建工作区」和「设置」开的是**屏幕正中的小窗口**，宽 420px、背后压一层 `rgba(0,0,0,.55)` 遮罩，打开期间 `#root` 被置 `inert`。四条实现约束，每条都对应一个会静默发生的坏结果：

- **必须 portal 到 `document.body`。** 两个理由：左栏是 `overflow: auto` 的滚动列会裁掉子元素；更关键的是打开时整个 `#root` 是 inert 的——**对话框若留在 `#root` 里，就会连自己一起被禁掉**，点什么都没反应。
- **焦点进入用 callback ref，不能在 effect 里读 `ref.current`。** 节点晚一次渲染才存在，effect 里读到的一直是 null，于是"窗口开着但焦点不在里面"，而注释会声称相反。这条是实测抓出来的（`focusedInside: false` → 修完 `true`）。
- **`inert` 顺手把焦点陷阱做完了。** 背景整棵子树不可聚焦，Tab 就走不出去，因此**不需要**自己写 trap——自己写的 trap 迟早和窗口里实际有什么脱节。卸载时**先摘 `inert` 再还原焦点**：给 inert 子树里的元素 focus 是空操作，键盘用户会失去光标。
- **dev 模式下这两个按钮是 disabled 的**（`inTauri()` 为 false → 没有 IPC → 配置只读）。所以**在浏览器里根本打不开这个窗口，任何"我在 vite 页面验证过对话框"的说法都不可信**——要验就得跑打包版：

  ```bash
  pnpm --filter @orrery/desktop exec tauri build --no-bundle
  cp -r apps/desktop/src-tauri/harness apps/desktop/src-tauri/target/release/   # --no-bundle 不复制资源
  (cd apps/desktop/src-tauri/target/release && WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222" ./orrery-desktop.exe &)
  node scripts/probe-dialog.mjs
  ```

  `scripts/probe-dialog.mjs` 走 WebView2 CDP，量：居中（X/Y 偏差 <2px）、在视口内、`role=dialog` + `aria-modal` + 标签、`#root` 的 inert 开时置上关时摘掉、焦点真的进了窗口、遮罩确实接住背后的点击（`elementFromPoint` 返回 backdrop）、取消/Escape/遮罩/× 四条出路各能关闭、取消后草稿不残留。**它先断言基线干净**：新页面不该已经有窗口开着——有一次我连到了上一个残留实例的页面，基线显示"设置窗口已开、焦点在 × 上"，那轮所有数字描述的都是别人家的状态。它**不点保存**：`set_settings` 会重启 harness 并改写用户的设置文件。

### 5.10 「自定义 endpoint」在表单里长什么样

`custom` 是唯一有**协议**下拉框的供应商，也是唯一两个字段"空着就等于没配"的供应商。四条约定：

- **字段来自 `ProviderSummary`，不是硬编码的变量名**：`protocolEnv` 决定写哪个变量，`protocols` 决定选项（**第一项 = 变量没设时 harness 用的那个**）。所以再加一家会说第三种方言时不用改这个组件。
- **没有的地方不渲染**：`protocolEnv: null` / `protocols: []` 的厂商（八家固定的）连下拉框都不出现。渲染一个写了也没人读的变量，是这个面板最难查的一类错。
- **保存比较的基准是"正在编辑的那一家"**：编辑当前供应商时和运行中的值比，编辑别的供应商时和那一家自己的默认比——照抄 `ORRERY_MODEL` 那条踩过的坑（和"现在的值"比，会把一个恰好等于上一家默认 id 的模型悄悄丢掉）。
- **必填字段用文字说，不用禁用按钮拦**：`endpointRequired` 的厂商，接口地址标签是（必填）、模型 id 标签是（必填），空着时给一句 warn。按钮**照常可点**：三个变量是各自独立写的，"先把 key 存了，地址回头再填"是正常操作，禁用保存等于不让它半成品。真正的拒绝在 harness 启动时发生，而且点名变量。
- Anthropic 选项下面常驻一句 note：base 是**前缀**，客户端自己追加 `/v1/messages`，所以结尾不要带 `/v1`（这是实测的 404，见 项目详细说明 §11.1）。这一句的价值在于它防的是唯一一个"看起来完全正确"的地址写法。

**这条没在 GUI 里验证过**：协议下拉框、两条 warn、note 文案都只过了类型检查和逻辑（`SettingsSections.tsx` 的派生值在浏览器里可以构造，但保存要真 IPC + 重启 harness）。要验仍走 §8 的打包 + CDP 路子，并且要先在设置文件里配上 `ORRERY_CUSTOM_*`。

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
- **`GET /api/providers` 报的是"问到了什么"，不是"能用的是什么"**：`active` 是请求的名字（未注册也照原样回，面板显示"未注册"），`protocol` 同理（不认识的值照原样回，选择框给它留一个标着「不认识」的 option）。**表单不修复配置**——把它归一成 `openai` 会让窗口显示一个"没坏"的值，而 harness 正在因为同一个值拒绝启动。`defaultModel: ""` 与 `endpointRequired: true` 成对出现：前者是"没有兜底"，后者是"这件事要告诉用户"，缺了后者表单就会承诺 留空不修改。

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

1. **判据用 DOM 计数**，不用"看起来对"：`.conv-row`（一轮）、`.tool-row`（一次工具调用）、`.reasoning-head` 的 `aria-expanded`、`.moa-branch-name` 的条数、`body.innerText` 里不该出现的英文串。两条气泡现在都带 `data-message-id`，但**别拿它当轮数**（思考块也带，会多算）。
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
| 工具调用那一轮是一张**空卡** | 替换了 assistant 气泡却没挂载 `CopilotChatToolCallsView`（§5.8） |
| 审批之后工具行没有参数 | 恢复的 run 不重新流式参数，靠 `lead.ts` 的 `seedFrom` 兜底（§5.8）；UI 侧永远不要写"（无参数）" |
| 提示消息指向一个不存在的按钮 | 改了导航项名字却没同步 `SETUP_MESSAGES`（`packages/harness/src/server/app.ts`）——文案与控件名是**两处**，改一处必查另一处 |
| 新加的组件颜色不对（偏蓝/偏灰） | 忘了 `.app-shell.dark` 与 `.dark [data-copilotkit]` 的变量覆写关系（§3），CopilotKit 在用 shadcn 默认色 |
| 改了 `body` 字体但转录没变 | 转录在 `[data-copilotkit]` 下，它读 `--cpk-font-sans`（§3）。另外 CopilotKit 还会从远端拉 Plus Jakarta Sans——桌面应用离线时那请求必然失败，赋了这个变量就不依赖它 |
| 字体"用了"但其实是回退 | 别信 CSS 写没写，量：`performance.getEntriesByType("resource")` 里要有那个 `.otf`，且同一段文字在目标字体与 `system-ui`/等宽下测出**不同宽度** |
| 用宽度验证 CJK 字体是否生效 | **无效**：汉字全角，回退与真字体都是 1em。改用像素墨量（画 canvas 数非透明像素）+ 一个私有区码位作"必然无字形"基线，见 §3 |

---

## 10. 别做的事

- **不要动 `UI.html` / `newchat_and_chat.html`**（仓库根）。那是设计模板，不是产物，也不进版本库。
- 不引入 UI 组件库 / 路由 / 状态管理库。这套界面是 `apps/desktop/src` 下的 29 个文件（25 个 TS/TSX + `app.css` + 三个打包字体）、一个模块级 store，够了。
- **字体/图片这类第三方资产：随包分发，不要引用系统安装的东西。** 任何被复制进发布物的资产都必须带上它的许可——字体放 `src/assets/fonts/`，许可文本放 **`public/licenses/`**（否则不进 dist）。
- 不在 `app.css` 之外写样式，不加新 token；要新颜色先问"它表达状态还是装饰"。
- 不为了"看起来更满"往栏里加解释性句子（§7）。
- 对话气泡、输入框、会话头、空状态标语**都已经是我们的了**（`Conversation.tsx` / `Welcome.tsx`）。
- 屏幕上的**英文 UI 措辞已经清零**：`How can I help you today?` 被 `welcomeScreen.welcomeMessage` 换掉，`AI can make mistakes…` 那句是 `CopilotChatInput.Disclaimer`——我们替换了输入框，它随之消失（不是刻意删的，是换输入框的副作用，别以为是配置项）。仍剩的拉丁文字只有产品名 `Orrery` 和**内容自带**的（工具名 `shell`、`command=…`、风险等级 `execute`、模型用英文思考的 reasoning 正文）。
- **但无障碍文本还是英文**：`chatConnectingLabel`（"Loading conversation"）等是 `sr-only` 里的文字，肉眼看不见、读屏能读到。要清就在 `CopilotChat` 上传 `labels={{…}}`，别自己画一层。
- 查英文残留**不要用"元素只有一个文本子节点"那种式子**——它会漏掉页脚和 sr-only，我就是这样在本文档里写错过一句"欢迎语是唯一剩下的英文"。正确做法是走文本节点并排除不可见元素：

  ```js
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
  // 收集 /[A-Za-z]{3,}/ 且 parentElement.offsetParent !== null 的文本
  ```
