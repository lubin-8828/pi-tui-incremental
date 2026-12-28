# pi-tui-incremental 设计文档

> 本文档是 pi-tui-incremental 的**唯一权威设计依据**。
> 任何 Agent 会话在任何任务动手前必须先完整阅读本文档；
> 修改功能必须先改本文档并保证逻辑自洽，再改代码；
> 代码完成后必须与本文档保持一致，不一致时以本文档为准修改代码。

---

## 1. 项目概述

pi-tui-incremental 是一个 pi coding agent 扩展，用于解决长会话在 fullscreen TUI 下越用越卡的问题。

原版 pi-tui 每一帧都会遍历并重渲染整个 transcript（`documentContainer -> chatContainer` 下的全部消息组件），再把所有行扁平化交给 layout。会话越长，组件和行数越多，每帧开销越大。本扩展把 transcript 改为“绿色窗口（green window）”虚拟渲染：

- 只渲染当前视口附近的目标高度约为 `3 × viewportHeight` 的连续消息块；
- 窗口外的历史消息保留按块缓存的渲染结果，滚动时按需取用/重建；
- 只对当前窗口及滚动条、搜索高亮、鼠标命中、复制选区提供与真实文档一致的虚拟视图；
- 借助 pi 扩展共享 `@earendil-works/pi-tui` 模块实例的机制，以运行时 monkey-patch 方式接入，不修改 pi 的安装文件。

目标用户：在 pi fullscreen TUI 中打开长会话、需要保持流式输出和滚动/搜索/复制交互流畅的用户。

### 1.1 运行环境

| 项 | 说明 |
| --- | --- |
| 宿主/平台 | pi coding agent 扩展（`pi` CLI，fullscreen TUI，TuiAltScreen） |
| 操作系统 | 跨平台（代码不依赖特定系统；当前主要验证环境为 Windows + Git Bash） |
| 技术栈 | TypeScript（由 pi 扩展加载器直接加载 `src/index.ts`）、ESM、Node.js |
| 宿主版本 | 当前验证于 `@earendil-works/pi-coding-agent` 1.12.0 |
| 外部文档 | Pi 扩展文档：`<pi-coding-agent>/docs/extensions.md`；Pi 包文档：`<pi-coding-agent>/docs/packages.md` |

---

## 2. 文件结构

```
pi-tui-incremental/
├── package.json       # Pi 包清单与 peerDependencies
├── DESIGN.md          # 本设计文档（唯一权威设计依据）
├── CLAUDE.md          # 面向 Agent 的项目说明与强制规则
└── src/
    └── index.ts       # 扩展全部实现（钩子、虚拟窗口控制器、滚动/搜索/滚动条、命令）
```

说明：验证脚本与历史会话副本目前位于项目外的临时目录，不属于仓库文件；不要在项目内提交任何真实会话内容。

---

## 3. 命名与约定（全项目统一，禁止擅自变更）

| 约定 | 值 | 用途 |
| --- | --- | --- |
| 扩展包名 | `pi-tui-incremental` | `package.json` 的 `name`，也是 Pi 包身份 |
| Pi 扩展入口 | `./src/index.ts` | `package.json` 的 `pi.extensions` 声明 |
| 命令名 | `tui-incremental` | 用户通过 `/tui-incremental` 查看状态或执行 `reset` |
| 全局调试对象 | `globalThis.__piTuiIncremental` | 暴露 `activeController`、`stats`、`snapshot()`、`ensureInstalled()` |
| 进程级运行时状态 | `globalThis.__piTuiIncrementalRuntime` | 跨扩展重载共享 hooks 状态、owner 映射、controller 映射 |
| 私有符号描述名 | `renderChildLines`、`renderedChildLines` | pi-tui `Container` 内部 Symbol，按 `Symbol.description` 查找 |
| 依赖声明 | `peerDependencies` 中 `@earendil-works/pi-tui: "*"`、`@earendil-works/pi-coding-agent: "*"` | 宿主提供的共享模块，禁止放入 `dependencies` 或打包物理副本 |
| 窗口目标高度 | `max(3 × H, H + 1)` | H 为有效视口高度（行） |
| 滚动条模式 | `"auto"` / `"always"` / `"hidden"` | 与原版 ScrollView 设置语义一致 |
| 自动隐藏延迟 | `scrollView.scrollbarHideDelayMs`（默认约 1000ms） | auto 模式下临时滚动条隐藏计时 |

---

## 4. 数据结构

核心状态都位于 `src/index.ts`，通过 `globalThis` 与 pi 内部 Symbol 接入。

```ts
interface HookBlock {
  uid: number;                    // 块唯一编号
  active: boolean;                // 是否仍属于当前 chatContainer
  controller: IncrementalController;
  component: any;                 // chatContainer 的直接子组件
  index: number;                  // 在 chatContainer.children 中的逻辑序号
  width: number;                  // lines 缓存对应宽度
  lines?: string[];               // 该块最近一次渲染结果
  height: number;                 // lines.length（或估算值）
  dirty: boolean;                 // 内容变化，需要重新 render
  inWindow: boolean;              // 是否属于当前绿色窗口
  searchDirty: boolean;           // 搜索文本缓存失效
  searchLowerLines?: string[];    // 归一化后的可搜索行
  estWidth?: number;              // 高度估算缓存
  estHeight?: number;
}

interface HookRuntime {
  hooksInstalled: boolean;
  activeController: IncrementalController | null;
  ownerByComponent: WeakMap<object, HookBlock>; // 组件树 -> 所属聊天块
  suppressDepth: number;                        // 扩展内部渲染时抑制钩子递归
  modeControllers: WeakMap<object, IncrementalController>;
  nextUid: number;
  markOwnerDirty(node: unknown): void;
  assignOwnerTree(node: unknown, block: HookBlock): void;
}

type TopAnchor =
  | { kind: "prefix"; row: number }                              // header/loadedResources 等前缀行
  | { kind: "chat"; block: HookBlock; lineOffset: number };      // 聊天块内某一行

interface ChildLineEntry {         // 必须符合 pi-tui ChildLines entries 协议
  kind: "lines";
  component: any;                  // 与 WindowChildLines.children 一一对应
  lines: string[];
  height: number;
}

interface WindowEntry extends ChildLineEntry {
  block: HookBlock;                // 聊天块（WindowState.entries 只包含聊天块）
  startRow: number;                // 在窗口 lines 中的起始行
}

interface WindowState {
  width: number;
  height: number;                  // 窗口总行数
  lines: string[];                 // 窗口扁平行（前缀 + 聊天块）
  entries: WindowEntry[];          // 聊天块条目（不含前缀）
  prefixLines: string[];           // 前缀行副本
  includePrefix: boolean;
  startBlock: number;
  endBlock: number;
  childLines: WindowChildLines;    // 赋给 documentContainer.childLines
}

class WindowChildLines {           // documentContainer 的虚拟 ChildLines
  width: number;
  height: number;
  lines: string[];
  children: any[];                 // entries 对应的组件数组
  entries: ChildLineEntry[];       // 前缀条目 + 聊天块条目，均带 kind:"lines"
  joined: string[];
  joinLines(): string[];
  anchorAt(row: number): any;
  rowOf(anchor: any): number | undefined;
}
```

搜索状态：

```ts
interface SearchLogicalMatch { blockRef: HookBlock; lineIndex: number; col: number; key: string; }
interface SearchApi { query: string; version: number; matches: SearchLogicalMatch[]; }
```

`IncrementalController` 关键字段：`disabled`、`windowMode`、`width`、`viewportHeight`、`followingEnd`、`blocks`、`blockByComponent`、`topAnchor`、`window`、`contentVersion`、`searchApi`、`scrollbarMode`、`transientScrollbarVisible`、`scrollbarActive`、`stats`，以及 renderer patch 恢复表 `patchedMethodOriginals` 与 `inDoRender` 标记。

---

## 5. 架构与模块职责

全部逻辑在 `src/index.ts`，按职责分为以下层次：

1. **内部符号与运行时层**
   - `findTuiSymbols()`：从 `Container.prototype` 的 Symbol 中查找 `renderChildLines` / `renderedChildLines`；找不到时扩展只告警不启用。
   - `RT`（`__piTuiIncrementalRuntime`）：跨重载共享；`ownerByComponent` 记录组件所属块；`markOwnerDirty(node)` 找到 owner 后标记 `dirty/searchDirty` 并递增 `contentVersion`；`assignOwnerTree(node, block)` 递归把新加入组件的子树绑定到 owner 块（限制遍历字段，避免遍历消息 payload）。
2. **内容变更钩子层**
   - `installHooks()` 用 `wrapMethod` 包装核心组件的变更入口，把变化通知到所属块：
     - `Container`：`addChild`、`removeChild`、`clear`、`invalidate`；对 `chatContainer`/`documentContainer` 的结构修改调用 `markStructureDirty()`；
     - `Box`：`addChild`、`removeChild`、`clear`、`setBgFn`、`setPaddingX`、`invalidate`；
     - `Text`：`setText`、`setCustomBgFn`、`setPaddingX`、`invalidate`；
     - `Markdown`：`setText`、`invalidate`；
     - `MouseRegion`：`invalidate`；
     - `AssistantMessageComponent`：`updateContent`、`setHideThinkingBlock`、`setHiddenThinkingLabel`、`setOutputPad`、`invalidate`；
     - `ToolExecutionComponent`：`updateArgs`、`updateResult`、`updateDisplay`、`setExpanded`、`setOutputPad`、`setShowImages`、`setImageWidthCells`、`markExecutionStarted`、`setArgsComplete`、`invalidate`。
   - 扩展内部通过 `RT.suppressDepth++/--` 渲染块，避免钩子递归把缓存块重新标脏。
   - `installStreamingFastPaths()` 针对活跃流式节点做低风险加速：
     - `ToolExecutionComponent.updateResult(isPartial=true)` 无论组件是否已登记 owner 都只记录最新 result 并设置 `__piTuiPendingResultUpdate=true`，合并到下一帧 `render()`/`updateDisplay()` 执行，避免同一帧重复重建结果展示（新 tool 组件在首次 `syncStructure` 前尚无 owner，不能因此退回逐条重建；其 render 若在结构同步前被调用同样会应用 pending）。
     - 对非自定义渲染器的 tool 尾部预览，在参数/结果未变化且宽度不变时复用上次预览行；自尾向头收集 `maxVisualLines` 条可见行后，对更早的行只计算视觉行数而不构造换行结果：简单单行 SGR/ASCII 行用轻量宽度计数模拟 `wrapTextWithAnsi` 的 word wrap 规则，非 ASCII 或复杂 ANSI 仍回退 `wrapTextWithAnsi`，保证 skipped hint 与原生预览一致；
     - `Markdown.setText` 在所属块内文本未变且已有缓存时直接跳过重复设置；
     - 流式中的长代码块临时以纯色 `mdCodeBlock` 渲染（跳过每帧 `highlightCode`），并记录 `__piTuiPlainCode`；消息结束后丢弃这些纯色 block 缓存并强制重渲染，最终输出与原生高亮逐行一致。
3. **接入层**
   - `installInteractivePatches()` 包装 `InteractiveMode.prototype.init` 与 `mountInteractiveTui`：在原始初始化前后尝试 `attachToMode`，并在 viewport 创建后 `attachViewport`。
   - `attachToMode(mode)`：按 mode 复用/创建 `IncrementalController`，调用 `installDocumentOverride()`。
   - `installDocumentOverride()`：在 `documentContainer` 实例上覆盖私有 Symbol 方法 `renderChildLines` 与 `renderedChildLines`，**不覆盖 `Container.prototype.render`**（避免破坏 pi-tui 的 `isPlainContainer()` 身份判断）。
   - `attachViewport(mode, renderer)`：仅当 `renderer.mode === "fullscreen"` 且存在 `transcriptScrollView` 时启用窗口模式；在 `ScrollView` 实例上覆盖 `scrollBy/scrollTo/scrollToStart/scrollToEnd/updateLayout` 与滚动条相关方法；调用 `patchRenderer(renderer)`。
4. **窗口渲染控制器（`IncrementalController`）**
   - 结构同步 `syncStructure()`：比较 `chatContainer.children` 与 `blocks`，创建/回收 `HookBlock`，用 `blockByComponent` 复用已有块。
   - 块渲染 `ensureBlockLines(block, width)`：宽度变化或 `dirty` 时调用 `block.component.render(width)` 并缓存；渲染期间抑制钩子递归。
   - 窗口构建 `buildTailWindow` / `buildWindowForAnchor` / `finalizeWindow`：按 `topAnchor` 向上下扩展到目标高度；`finalizeWindow` 生成 `WindowChildLines` 并赋给 `documentContainer.childLines`。锚点窗口必须满足两条上下文预算：锚点上方至少 `H` 行（`above >= H`）、锚点下方至少 `H` 行（`window.height - anchorRow >= H`，文档行数不足时以文档末尾为界）；只满足“总高度 >= 3H”是不够的（见 §7 第 12 条）。
   - 文档渲染 `renderDocument(width)`：每帧入口；检查宽度变化、同步结构、根据 `followingEnd` 或 `topAnchor` 构建窗口，设置 `scrollView.contentHeight = window.height`、当前本地 `currentScrollTop`，更新统计并返回 `window.childLines`；异常时 `restoreNative()` 并回退原生渲染。
   - 逻辑滚动坐标：`logicalTotalHeight`、`getPrefixHeight`、`anchorForLogicalRow`、`logicalTopOfAnchor`、`scrollByLines`、`scrollToLogical`、`scrollToStartLogical`、`scrollToEndLogical`；对外的 `scrollTop` 是逻辑文档行号，窗口内部 `currentScrollTop` 是窗口本地行号。
   - 布局更新 `handleUpdateLayout`：不再走原版 `ScrollView.updateLayout`，根据窗口高度/视口高度和当前本地偏移维护；视口高度变化或滚动接近窗口上下边缘时请求内容重建。
   - 搜索：`extractComponentSearchText` 把组件文本提取为纯文本；`ensureSearchMatches` 只在全部逻辑块中搜索并缓存匹配；`refreshSearch` 计算选中项并在切换时调用 `revealAnchor` 跳转；高亮只针对当前绿色窗口生成。
   - 滚动条：覆盖 ScrollView/渲染器的滚动条交互方法，自行维护 `auto/always/hidden`、hover/拖拽状态，并在 `doRender` 内通过 `applyLineResets` 后绘制滚动条（`paintScrollbarOnLines`）。
5. **扩展入口与命令**
   - 默认导出 `piTuiIncrementalExtension(pi)`：调用 `ensureInstalled()` 并注册 `tui-incremental` 命令。
   - `/tui-incremental`：输出窗口模式、blocks/cached、窗口块数/行数、frames/rendered/rebuilds、viewport/scrollTop/lastFrame，以及整帧 doRender 耗时（最近/最大/慢帧数）、frameParts 拆解、滚动输出优化帧数/节省字节等状态。
   - `/tui-incremental reset`：清空窗口/宽度/搜索等缓存并重绘。

---

## 6. 核心流程

### 6.1 扩展加载与接入

```text
pi 加载 package.json -> pi.extensions 指向 ./src/index.ts
  -> 默认导出函数执行 ensureInstalled()
    -> 查找 pi-tui 私有 Symbols（失败则告警退出）
    -> installHooks() 包装组件变更方法
    -> installInteractivePatches() 包装 InteractiveMode.init / mountInteractiveTui
  -> 注册 /tui-incremental 命令
```

### 6.2 首次进入 fullscreen TUI

```text
InteractiveMode.init / mountInteractiveTui
  -> attachToMode(mode) 创建 controller 并在 documentContainer 上覆盖私有渲染 Symbol
  -> 创建 transcript ScrollView 后 attachViewport(mode, renderer)
    -> 校验 renderer.mode === "fullscreen"
    -> 保存 scrollView/renderer，windowMode = true，followingEnd = true
    -> 覆盖 ScrollView 滚动方法与滚动条钩子，patchRenderer()
    -> requestContentRender()
  -> 首次 layout:
    -> ScrollView layout node 调 documentContainer.renderChildLines(width)
    -> controller.renderDocument(width)
      -> syncStructure() 为 chatContainer 每个直接子组件建立 HookBlock
      -> followingEnd=true -> buildTailWindow(width) 只渲染尾部窗口
      -> 返回 WindowChildLines（赋给 documentContainer.childLines）
    -> layout 在 documentContainer 窗口盒上用虚拟高度排版并绘制可见行
```

### 6.3 流式消息/工具更新

```text
AssistantMessageComponent.updateContent / ToolExecutionComponent.updateArgs/updateResult...
  -> 钩子 markOwnerDirty(组件)
    -> 找到所属 HookBlock，标 dirty=true/searchDirty=true，contentVersion++
  -> 后续渲染帧 renderDocument:
    -> syncStructure()（结构未变则 O(n) 比对后返回）
    -> 重新构建尾部/锚点窗口
    -> ensureBlockLines() 仅对 dirty 的块重新 render(width)，其余块复用 lines
    -> 窗口 childLines 变化 -> layout 重绘可见区域
```

活跃流式块的额外约束：

- 流式 partial 更新只渲染当前活跃块；结论/思考/代码块按其 Markdown 文本逐帧重排，帧耗时随该条消息长度增长，但不随历史消息总数增长（历史块全部缓存）。
- 流式期间若代码块超过阈值则跳过语法高亮，使用纯色代码样式；`message_end`（`isStreaming=false`）必须清除 `Markdown.blocks` 缓存后重新渲染一次，确保最终画面与原生 `highlightCode` 结果逐行相等；不能用 `cachedLines` 或 `blocks` 复用流式阶段的纯色行。
- partial tool result 更新合并到下一帧，尾部预览缓存命中时不得跳过 `updateDisplay` 对内容/展开状态变更的失效。
- 无 renderer 工具（pi 通用 fallback）在 `expanded=false` 时使用折叠预览：调用参数按字段摘要（长字符串标出字符数并截断），结果显示前 4 行（每行最多 120 字符）并附 `... (N more lines)`；点击展开（`expanded=true`）仍由 pi 原逻辑输出完整参数与结果。`formatToolExecution` 的包装通过临时替换 `args`/`result` 调用原方法，保留原主题配色后再恢复字段，不修改 pi 源码。
- `patchRenderer` 包装 `renderer.doRender` 时记录整帧耗时（包含布局、绘制和终端写入）到 `stats.lastDoRenderMs` / `stats.maxDoRenderMs` / `stats.slowDoRenderFrames`（单帧 >= 8ms 计为慢帧），并包装 `renderer.terminal.write` 记录 `stats.lastWriteMs` / `stats.maxWriteMs`，派生 `lastOtherMs = doRender - docRender - writeMs` 与 `maxOtherMs`（布局、绘制、diff、其他 hook 与 GC 的总和）；最近的慢帧（最多 8 条：{ms, doc, write, other, bytes}）保存在 controller 内存供 `/tui-incremental` 显示，用于区分卡顿发生在扩展字节码、布局绘制还是终端写入。
- 终端输出滚动优化：在 `doRender` 期间先捕获 `terminal.write` 的整帧输出（不立即发送），`doRender` 结束且 `renderer.previousScreen` / `currentLayout` 更新后，在扩展内检查新旧屏幕是否属于“滚动视口内整体上移 k 行”：对每个候选 k，滚动后行 r 的期望内容是 `oldScreen[r + k]`；视口内与期望不一致的稀疏行和底部 k 个新增行都需重写，选择重写行数最少的候选方案（不再把首个不匹配行之后的整段尾带全部重写；这样视口顶部少量行变化或滚动条导致少量行不一致时，中间仍能通过滚动复用）。满足时不再发送原版整帧 diff（视口滚动会让几十行全部变化，每帧重写十几 KB），改为只向终端发送滚动视口区域（`CSI top;bottom r` + `CSI k S` + 恢复滚动区域）、上述稀疏重写行以及视口外发生变化的少量行，随后按原帧尾部恢复光标/同步输出结束序列；帧内只要出现图片行、无法解析原帧尾部或无法为任意候选 k 保留至少一行精确平移匹配就原样发送捕获到的原始输出。优化确实减少字节时才使用，并累计 `stats.optimizedWriteFrames` / `stats.optimizedSavedBytes` 供 `/tui-incremental` 查看。优化未命中时按拒绝原因分类计数（`controller.optRejects` / `optRejectsBig`，后者只统计原始输出 >=4KB 的大帧；原因包括 `multiWrite`、`notString`、`clearOrImageSeq`、`envelope`、`noOld`、`size`、`noNewScreen`、`noBox`、`region`、`imageRow`、`noDiff`、`noShift`、`suffix`、`notSmaller`），`/tui-incremental` 在存在拒绝记录时额外显示 `outputOptRejects` 行，用于定位真实慢帧为何回退整帧写入。

### 6.4 滚动（滚轮/键盘/滚动条拖拽/跳转）

```text
ScrollView.scrollBy / scrollTo / scrollToStart / scrollToEnd
  -> controller 对应逻辑方法
    -> 在逻辑文档坐标（prefix + 全部聊天块）中计算目标和 TopAnchor
    -> 目标接近尾部且非禁用 follow 时 followingEnd=true，构建尾部窗口
    -> 否则以目标块的 lineOffset 构建锚点窗口，设置本地 currentScrollTop 使锚点处于视口顶部
    -> 更新 scrollView.contentHeight/currentViewportHeight，标记滚动条活动并请求内容渲染
```

**“到底”的判定必须以文档末尾为准，而不是窗口底部**（见 §7 第 11 条）：

- 窗口内 `currentScrollTop` 的上限是 `maxLocal = window.height - viewportHeight`，它只代表“本窗口滚完了”，不代表文档到底；
- `scrollByLines` 在 `targetLocal >= maxLocal` 时：
  - 若已处于 `followingEnd`（窗口即尾部窗口、视口贴住窗口底）且方向向下 ⇒ 直接吞掉 delta（`return d`），既不动视口也不重建窗口；
  - 否则**必须继续走文档锚点（walk）**，用 `walkAnchorByLines` + `buildWindowForAnchor` 把窗口推到有下文的位置，禁止 clamp 后停在非尾部窗口底部；
  - walk 落点若已越过“文档末尾可停的最顶一行”（`local > maxLocal2` 且 `window.endBlock >= blocks.length`），直接 `scrollToEndLogical()` 把视口钉在末尾并置 `followingEnd`，不能让 clamp 把锚点拉回原位（否则下一次滚动重复同一小步，视口永远推不动）；
  - 窗口内分支先于 walk：`targetLocal <= maxLocal` 且（窗口覆盖末尾 或 未撞到窗口底）时只改本地偏移，`targetLocal === maxLocal` 且窗口覆盖末尾才置 `followingEnd`；
- 锚点窗口的上下文预算：锚点块可能是数百行的大块（长回答、大工具输出），`buildWindowForAnchor` 必须保证锚点下方至少 `H` 行在窗口内，否则窗口底部止于锚点块末尾，`renderDocument` 的 clamp 会把视口顶端拉高到 `window.height - H`，形成“推不动”的循环；
- 自愈兜底：任何一次窗口重建后（`renderDocument` / `handleUpdateLayout` 末尾）都调用 `syncFollowingFromWindow()`：当 `followEnd === true`、未被 `followSuppressedAtEnd` 抑制、`window.endBlock >= blocks.length` 且 `currentScrollTop === maxLocal` 时，把 `followingEnd`/`scrollView.followingEnd` 重新置真。这与原版 `ScrollView.updateLayout` 的“只置真、不置假”语义一致；
- 后果：提示条（`↓ Jump to latest message`）只在“确实还有下文却不在跟随末尾”时出现。

滚动条拖拽由 `handleScrollbarMouseEvent` 接管：命中轨道/滑块后按逻辑总高度计算目标 scrollTop 并调用 `scrollToLogical`。

### 6.5 搜索、复制、鼠标

```text
搜索输入/上下跳转:
  renderer.updateSearchQuery / navigateSearch / refreshSearch
    -> controller.refreshSearch:
      -> 归一化 query，ensureSearchMatches 扫描全部逻辑块（按 contentVersion 缓存）
      -> 选择 current/next/previous 匹配
      -> revealAnchor 将匹配滚动到视口上方约 H/3 处
      -> 只为当前绿色窗口生成高亮 segments 并交给原生渲染器

复制选区/鼠标命中:
  TuiAltScreen 使用 layout 的行坐标与 box.scrollContentLines:
    -> layout 的 scrollContentLines 来自 documentContainer 的 WindowChildLines
    -> 复制/选择/鼠标坐标映射到当前窗口行，再通过 TopAnchor 逻辑坐标换算
    -> WindowChildLines 必须提供与原生 ChildLines 一致的 entries/children 协议
```

### 6.6 恢复/异常路径

- 宽度变化：`renderDocument` 检测 `width !== this.width`，递增 `contentVersion`，清空搜索缓存；`ensureBlockLines` 因 `block.width !== width` 重新渲染所需块。
- 结构变化（新消息、切换会话、清空 transcript）：`Container` 钩子或 `syncStructure()` 检测 `chatContainer.children` 变化，回收旧块并建立新块。
- 运行异常：`renderDocument` 捕获异常后调用 `restoreNative()`，删除实例级覆盖并恢复 renderer 原方法，回退到原生 `Container.renderChildLines`。
- TUI 非 fullscreen：`attachViewport` 把 `windowMode=false`，不接管渲染。

---

## 7. 关键设计决策与原因（含踩坑记录）

1. **不修改 pi 安装文件，做成运行时扩展 monkey-patch**
   - 原因：pi 更新会覆盖 `dist/bundle/cli.js` 等文件，直接改源不可持续，且本地修改升级即失效。
   - 通过扩展共享 `@earendil-works/pi-tui` 模块实例并 patch 原型/实例；`package.json` 将宿主包放入 `peerDependencies`，不打包副本，避免类身份不一致。
2. **用绿色窗口虚拟化，而不是只做“脏块缓存”**
   - 原因：`layout` 每帧仍需要完整的扁平行数组；即使只重渲染脏块，每帧复制/扫描全部历史行仍是 O(总行数)，会话增长后仍会越来越卡。
   - 窗口高度取 `3 × H`（至少 H+1）：既覆盖视口和上下预取缓冲，又避免保存全部文档行。
3. **只覆盖 `documentContainer` 的私有 Symbol，不改 `Container.prototype.render`**
   - 原因：pi-tui `isPlainContainer()` 会比较组件 `render` 是否为原始 `Container.prototype.render`；修改原型会让所有容器被判为非普通容器，破坏布局/渲染路径。
   - 改为在实例上覆盖 `renderChildLines`/`renderedChildLines`，保留 `Container.prototype.render` 身份。
4. **ScrollView 也做虚拟滚动接管，而非只缩小 documentContainer 内容**
   - 原因：原版 `ScrollView` 的 `contentHeight`、`scrollTop`、`contentLines` 都基于完整文档；若只缩 document 行数，滚动范围、搜索跳转、复制映射会错位。
   - 对外暴露逻辑文档滚动坐标，内部把 `scrollView.contentHeight` 设为窗口高度并维护本地偏移；所有滚动 API 都换算到逻辑坐标。
5. **WindowChildLines 必须严格复刻原生 ChildLines 协议**
   - 踩坑：初版 `entries` 只有 `{ block, lines, startRow, height }`，缺少 `kind:"lines"`，且没有把 header 等前缀组件放入 entries/children 对齐。`/resume` 后鼠标事件进入 `dispatchMouseToChildLines -> entryHeight` 时读取不存在的 `entry.childLines.height`，抛 `Cannot read properties of undefined (reading 'height')`。
   - 决策：entries 统一为 `{ kind:"lines", component, lines, height }`，`children` 与 entries 一一对应，前缀组件也作为条目纳入 `WindowChildLines`；由回归测试覆盖真实的 `handleResumeSession` 切换与 2400 次鼠标事件。
6. **扩展内部渲染必须抑制钩子递归**
   - 原因：`ensureBlockLines` 调 `component.render()` 时会触发组件内部 `Container.addChild/clear/invalidate` 等钩子；若不抑制，会把正在渲染的块重新标脏甚至无限循环。
   - 通过 `RT.suppressDepth` 在块渲染和前缀渲染期间临时屏蔽 `markOwnerDirty` 的副作用。
7. **搜索全部逻辑块，但只给当前窗口加高亮**
   - 原因：用户期望搜索能命中整个会话；但若给全部历史块生成高亮数据，会重新带来 O(总行数) 开销。
   - 决策：逻辑匹配用每块缓存的纯文本行计算，命中数量/选中项在逻辑层维护；`refreshSearch` 只把当前窗口内的匹配交给渲染器，并在跳转时通过 anchor 定位。
8. **滚动条由扩展自己模拟逻辑几何并绘制**
   - 原因：原版滚动条基于 `scrollContentLines` 和完整 `contentHeight`，窗口模式下文档高度只是窗口高度，原版滑块比例/拖拽目标都会错误。
   - 决策：覆盖 renderer 的滚动条命中、hover、拖拽、绘制方法；在 `doRender` 标记内通过 `applyLineResets` 之后用 `compositeTuiLine` 画到最终帧上，保证不被后续重置覆盖；`setScrollbarMode` 同值直接返回，避免原版初始化重复设置导致的可见性/计时异常。
9. **仅接管 fullscreen TUI**
   - 原因：绿色窗口依赖 `TuiAltScreen` 的 layout/scroll/mouse/search/selection 结构；regular 模式下不承诺行为，直接回退原生渲染。
10. **运行时能力检测与异常回退**
    - 找不到私有 Symbol、非 fullscreen、render 异常等情况均不强行启用；异常计数记录在 stats.fallbackErrors 并恢复原生渲染。原因：扩展依赖 pi 内部实现，升级可能变化，必须宁可不生效也不能拖垮 TUI。
11. **`followingEnd` 只在窗口覆盖文档末尾时才算“到底”**
    - 踩坑：早期 `scrollByLines` 用 `window.endBlock >= blocks.length` 判断 `atDocEnd`，但滚到**非尾部窗口**底部时 `atDocEnd === false`，走 else 分支把 `followingEnd` 置假；此后没有任何路径重新评估（`renderDocument` 只按旧值建窗口，`handleUpdateLayout` else 分支还无条件置假），导致 `scrollView.followingEnd` 永久为 false，原版 composite 的 `↓ Jump to latest message` 条每帧都画在滚动区最后一行、挡住内容。
    - 原因：窗口底部 `maxLocal = window.height - viewportHeight` 是“窗口内位移上限”，与“文档是否到底”无关；把二者混用会让状态卡死。
    - 决策：触底且窗口未覆盖文档末尾时继续 walk 文档锚点；窗口重建后用 `syncFollowingFromWindow()` 按“已贴底 + 窗口覆盖末尾”自愈置真，不对半路滚动做任何强制跳转。
12. **锚点窗口必须保证锚点上下各有 H 行上下文（否则滚轮会卡死）**
    - 踩坑：`buildWindowForAnchor` 原本只按“窗口总高度 >= 3H”收集前序/后续块。当锚点块自身高度就 >= 3H（长回答、大工具输出、首条超长消息等）时，`after` 一个块都不收，窗口 = 锚点块本身、底部止于该块末尾；`renderDocument`/`handleUpdateLayout` 再把 `currentScrollTop` clamp 到 `window.height - H`（锚点行被拉高最多数百行），下一次滚动又从被 clamp 的位置取 `anchorAtLocal` → 走 3 行又被 clamp 回同一位置，**视口一格都推不动**，表现为“有时滚轮滚不到会话最下面”（是否能复现取决于滚动过程中锚点是否落进这类大块：从尾部窗口上移、再向下滚时命中概率很高）。
    - 原因：视口顶端锚点的语义要求“锚点 = 视口首行”，因此窗口必须在锚点上方留 H 行（已有 `above >= H`）、下方也留 H 行；缺了下方的预算，`window.height - maxLocal = H` 这条等式会把锚点顶出可停范围，clamp 就成了必然且无法自愈（`syncFollowingFromWindow` 只修 `followingEnd`，不修位置）。
    - 决策：`buildWindowForAnchor` 的 `after` 循环条件改为 `while ((total < targetTotal || total - anchorRow < H) && j < blocks.length)`，即“总高度够 3H”**且**“锚点下方至少 H 行”；同时补两条对称约束：已 `followingEnd` 时向下滚直接吞 delta 不做 walk；walk 落点越过末尾可停位置时 `scrollToEndLogical()` 饱和到底，而不是 clamp 后留在半路。
    - 验证：用 fake controller（伪造 renderer/scrollView/documentContainer，`renderDocument` + `handleUpdateLayout` + 滚轮序列）对随机块高度做模糊测试：修复前 400 组随机高度中 124 组滚轮无法到底（如 `[300,2,1]`、`[120,1,8]`、`[5,1000,1]` 停在 `top=260/80/960` 且 `follow=false` 不再变化），修复后 0 组失败。

---

## 8. 外部依赖与 API 清单

| 依赖/API | 用途 | 文档地址 |
| --- | --- | --- |
| `@earendil-works/pi-tui`（宿主共享） | 提供 `Container`、`Box`、`Text`、`Markdown`、`MouseRegion`、`ScrollView`、`visibleWidth`、`stripTerminalSequences`、`compositeTuiLine` 等 | `<pi-coding-agent>/docs/extensions.md` |
| `@earendil-works/pi-coding-agent`（宿主共享） | 提供 `InteractiveMode`、`AssistantMessageComponent`、`ToolExecutionComponent`、`UserMessageComponent` | 同上 |
| pi 私有 Symbols | `Container[renderChildLines]` / `Container[renderedChildLines]`，按 `Symbol.description` 查找 | pi-tui 内部实现，无公开文档 |
| pi `ExtensionAPI` | `pi.registerCommand(name, { description, handler })` | `<pi-coding-agent>/docs/extensions.md` |
| pi-tui layout/scrollbar | `ScrollView` 实例方法、`TuiAltScreen` renderer 方法（`refreshSearch`、`scrollToPrompt`、`applyLineResets` 等） | pi-tui 内部实现，版本依赖 |
| Node.js | `performance.now()`、`setTimeout`/`clearTimeout`、ESM 与原生 TypeScript 类型擦除加载 | https://nodejs.org/ |

---

## 9. 开发与调试

### 环境准备
- 安装可用的 `pi` CLI（当前验证版本 `1.12.0`）。
- 本包无构建步骤，pi 加载器直接执行 `src/index.ts`；修改后无需 `npm install`/打包。
- 项目没有本地测试依赖；根目录没有 node_modules 要求。

### 加载方式
- 单次尝试：`pi -e E:/projects/workspace/pi-tui-incremental`（或指向 `./src/index.ts`）。
- 持久安装（本地路径）：`pi install E:/projects/workspace/pi-tui-incremental`（按 Pi packages 规则本地路径加载）。

### 调试命令
- 语法检查：`node --check src/index.ts`
- 运行中查看状态：`/tui-incremental`
- 清空缓存并重绘：`/tui-incremental reset`
- 代码内调试：`globalThis.__piTuiIncremental.snapshot()` 返回块数、缓存块数、窗口高度/块数、视口、scrollTop、stats 等。

### 性能/回归验证方法（重要）
- **禁止直接对活跃的真实会话做实验**；先复制会话 JSONL 到临时目录再测试。
- 可在临时目录复用/编写 fake TTY 测试脚本：通过替换 `ProcessTerminal.prototype`（columns/rows、start/write 等）并包装 `InteractiveMode.prototype.init`，用 unbundled CLI `dist/cli.js` + `--no-extensions`（可选 `-e 本扩展`，或加载完整扩展）运行；对副本会话分别验证：
  - 窗口行数与逻辑内容对比；
  - 滚动、滚动条 hover/拖拽、搜索、复制选区；
  - 流式更新帧耗时；
  - 宽度变化与 `/resume`（`handleResumeSession`）后鼠标事件不得抛错。
- 已有验证用例覆盖：`verify-window`（窗口/滚动/搜索/复制/宽度）、`verify-scrollbar`（auto/always/hidden、hover/拖拽）、`verify-mouse` / `verify-resume`（真实 `/resume` 切换后鼠标事件扫描）、`verify-output-opt`（滚动输出优化与模拟终端逐行比对）、`replay-rshell-stream`（真实长会话逐帧流式回放、终端屏幕比对与帧写入统计）；临时脚本位于 `C:/Users/Administrator/AppData/Local/Temp/pi-tui-bench-917/`，如临时目录被清理需按上述方法重建。

### 常见注意事项
- 修改 `src/index.ts` 后需重启 pi 或 `/reload` 才能生效；符合当前生命周期时 `/reload` 会先恢复上一代扩展 hook/controller，再安装新版本代码，不会继续使用旧 controller。
- 不要在 `package.json` 中添加宿主包到 `dependencies`，否则会加载物理副本导致模块身份分裂。
- 修改 `HookBlock`/Window 结构时，同步检查 `WindowChildLines.entries` 的 `kind` 字段、`children` 对齐和 `startRow`，避免破坏鼠标/选区协议。

---

## 10. 验收清单

| # | 场景 | 预期 |
| --- | --- | --- |
| 1 | 启动 fullscreen TUI 并加载本扩展 | 不报错；`/tui-incremental` 显示 green-window active |
| 2 | 打开长会话（如万级组件） | 绿色窗口高度约为 3×视口高，不随会话总行数线性增长 |
| 3 | 流式输出 assistant/thinking/tool 更新 | 帧耗时稳定在毫秒级，画面内容与原生一致；视口滚动帧触发滚动输出优化并显著减少写入字节 |
| 4 | 滚轮/键盘/PgUp/PgDn/Home/End | 滚动平滑，无内容错位；滚动到尾部后 follow 模式恢复 |
| 5 | 滚动条 auto/always/hidden | 自动隐藏/常驻/隐藏符合设置；拖拽、hover 状态正常 |
| 6 | 搜索关键词、下一个/上一个 | 能命中窗口外历史内容并跳转，当前窗口高亮正确 |
| 7 | 复制选区、鼠标点击/移动 | 选中的文本与逻辑文档一致，点击命中正确 |
| 8 | 窗口宽度变化 | 重新渲染后内容/布局正确，无残留旧宽度缓存 |
| 9 | `/resume` 切换会话 | 正常重建 transcript；随后移动/点击鼠标无异常 |
| 10 | 非 fullscreen TUI 模式 | 不启用窗口模式，回退原生渲染且功能正常 |
| 11 | 渲染抛异常 | stats.fallbackErrors 增加，恢复原生渲染，不崩溃 |
| 12 | 加载其他扩展（statusline、billion-context 等） | 不冲突，交互/渲染验证通过 |
| 13 | 无 renderer 工具（如 compress）的折叠/展开 | 默认显示参数摘要与 4 行结果预览，点击展开后与原生完整显示一致 |

---

## 11. 已知限制

- 仅支持 fullscreen TUI（`renderer.mode === "fullscreen"`）；regular 模式不接管。
- 依赖 pi-tui 私有 Symbol 与内部组件/渲染器方法（当前验证版本 1.12.0）；pi 升级结构变化时可能自动降级为原生渲染或需要适配。
- 首次加载/打开超长会话、窗口宽度变化、以及跳转到未缓存窗口时需要重新渲染相关块或整个窗口，可能产生一次性较高耗时；不承诺首帧零成本。
- 搜索首次构建需要在全部逻辑块上扫描文本，复杂度 O(会话总文本量)（缓存失效后才会重建）。
- 当前只处理 `documentContainer`/`chatContainer` 的 transcript 渲染；其他 TUI 区域（editor、statusline、footer、widgets）保持原版渲染。
- 扩展不做错误自动恢复之外的持久化/配置管理；窗口模式状态由 `/tui-incremental reset` 或重启重置。
- 终端滚动输出优化仅在视口整体平移且非图片帧生效；终端尺寸变化、包含图片序列、可稀疏重写的行数与整屏相比没有字节优势、或帧尾格式不符合预期时会回退为原生整帧输出（正确性优先）。

---

## 12. 文档-代码一致性约束

本文档描述的设计与代码必须保持双向一致：

- 任何功能修改：**先改本文档**（保证逻辑自洽），**再改代码**；
- 代码完成后：核对与本文档一致，不一致时**以本文档为准修改代码**；
- 若实践中发现本文档的设计有误，应先在本文档中修正设计并说明原因，再同步代码；
- 项目庞大后按 CLAUDE.md 规则 4 树状拆分本文档，拆分后本文档保留为根文档（概述 + 全局约定 + 导航索引）。
