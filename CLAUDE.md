# CLAUDE.md — pi-tui-incremental 项目说明

## 项目是什么

pi-tui-incremental 是一个 pi coding agent 扩展，为 fullscreen TUI 的长会话提供基于“绿色窗口”的虚拟化 transcript 渲染，解决会话越长每帧渲染越慢的问题。项目使用 TypeScript/ESM，由 pi 扩展加载器直接加载 `src/index.ts`，无构建步骤。

## 设计文档位置

本项目的权威设计文档为：**`E:/projects/workspace/pi-tui-incremental/DESIGN.md`**。

> 若项目已按规则 4 树状拆分，则根文档仍为 `E:/projects/workspace/pi-tui-incremental/DESIGN.md`（概述 + 全局约定 + 导航索引），
> 模块级细节在 `docs/design/` 下的子文档中；先读根文档，再按任务定位子文档，按需加载。

## 强制规则（任何 Agent 会话必须遵守）

### 规则 1：动手前必读设计文档

在任何任务动手之前，必须先完整阅读设计文档（见上方位置说明）。
不允许在未阅读设计文档的情况下修改任何文件。

### 规则 2：先改设计，再改代码

修改项目或新开发内容时，必须先修改设计文档，并保证设计文档逻辑自洽
（命名约定、数据结构、流程、接口约定前后一致、无矛盾），然后再修改代码。
不允许先写代码后补文档。

### 规则 3：代码必须与设计文档一致

代码开发或修改完成后，必须核对代码与设计文档的一致性；
如果不一致，必须以设计文档为标准修改代码。
若发现设计文档本身有误，应先在设计文档中修正设计并说明原因，再同步代码。

### 规则 4：树状拆分设计文档

项目内容逐渐庞大后，必须按照树状结构拆分设计文档，详细程度由粗到细，
以便 Agent 按需加载知识库：

- 根文档（`DESIGN.md`）保持精简：项目概述、全局约定、模块导航索引；
- 模块细节下沉到子文档（`docs/design/<module>.md`，可按需继续细分）；
- 每级文档双向导航：子文档注明父文档位置，父文档索引全部子文档；
- 拆分后更新本文件中的设计文档位置说明，拆分过程同样遵循规则 2（先改文档再改代码）。

## 开发速览

- 入口：`src/index.ts`（pi 包清单在 `package.json`，`pi.extensions` 指向 `./src/index.ts`）。
- 语法检查：`node --check src/index.ts`。
- 调试：运行中执行 `/tui-incremental` 查看状态（窗口、帧耗时、终端写入拆解、滚动输出优化与拒绝原因统计），`/tui-incremental reset` 清缓存重绘；代码中可访问 `globalThis.__piTuiIncremental.snapshot()`。
- 加载：`pi -e E:/projects/workspace/pi-tui-incremental`，或 `pi install E:/projects/workspace/pi-tui-incremental`。
- 无构建步骤，不要给宿主依赖打包副本（`peerDependencies` 已声明）。修改 `src/index.ts` 后可重启 pi 或执行 `/reload` 加载新代码；`/reload` 会先恢复上一代扩展 hook/controller，再安装新版本，不会继续使用旧 controller。
- 测试必须使用真实会话的副本，禁止直接拿活跃真实会话（如 RShell 原会话）做实验；历史验证脚本与会话副本位于临时目录 `C:/Users/Administrator/AppData/Local/Temp/pi-tui-bench-917/`。
