# SillyTavern · 统一运行时整合版 1.20.1

基于官方 [1.20.1](https://github.com/SillyTavern/SillyTavern/releases/tag/1.20.1)（`591f1ebe6`），并合入了 [staging 至 b48ed9ad1](https://github.com/SillyTavern/SillyTavern/commit/b48ed9ad108d8c54d52da7fdb8b84cd16d2d38b7)，保留整合版的 Bun 启动、Express 5 适配、后台生成及未知结果保护。升级前请备份数据和配置；本版沿用上游的私网请求过滤、可信代理与上传大小配置迁移。

这个分支把后台生成、聊天保存、插件服务、调度和运行诊断接入同一套宿主接口，让任务有明确的归属、阶段和回执。它基于 SillyTavern，保留现有聊天格式、事件与插件接口，并逐步引入可撤销、可观察的服务生命周期。

**分支：[`maintenance/integration`](https://github.com/qwe795138426/SillyTavern/tree/maintenance/integration)**。这是个人维护的整合分支，包含完整的运行时源码和配套可靠性修复，不是 SillyTavern 官方发行版。小范围上游 PR 与本分支独立维护。

## 能做什么

### 后台生成与保存保护

普通角色单聊可启用“关闭页面后继续生成”，由服务器继续接收回复并尝试保存，重新打开页面后查看结果。生成与保存绑定账号、聊天、消息、候选和已确认版本；切换聊天、改写消息、重抽或另一页面写入后，迟到结果不能直接覆盖当前内容。

- 保存观察超时与实际写入锁分开，避免观察者超时后抢占仍在进行的写入。
- 流式草稿有独立标记，已完成回复、手工编辑和迟到短草稿分别处理。
- 保存冲突保留核对或恢复入口；HTTP 成功、流式结束和写盘成功分别记录。
- 已派发但结果未知的请求保留回执，重启、重连和通知都不会自动重发收费请求。

这套后台续跑能力以普通单聊为主要范围。群聊、工具调用和各种模型适配器有对应回归，但不代表所有生成路径都具备同等后台恢复能力。服务器进程重启后，也不保证找回尚未落盘的完整回复。

### 插件消息总线

可信页面插件可以通过 `SillyTavern.getContext().bus` 发布接口、发现服务、发起请求和订阅阶段通知。

- 接口有服务名与精确版本，请求有编号、超时和取消信号。
- 服务与订阅可以撤销；队列、并发数和消息大小都有上限。
- 任务面板展示近期阶段记录，便于分辨模型响应、保存提交和插件处理。
- `st.server` 通过当前登录会话提供健康状态和任务列表的只读桥接；`st.generation` 提供保存、模型和插件处理信号。

```js
const { bus } = SillyTavern.getContext();

const health = await bus.call('st.server', 'health');
const tasks = await bus.call('st.server', 'tasks', { page: 0 });

const unsubscribe = bus.subscribe('st.generation', 'save', ({ id, body }) => {
    console.info(id, body.code);
});

// 插件停用或视图销毁时清理订阅。
unsubscribe();
```

总线是**每个标签页独立的可信 JS 通信接口**，不兼容 D-Bus，也不是通用跨标签页或跨进程 IPC。超时和取消不能撤回已经发生的外部副作用，总线不会自动重发请求。

### 服务生命周期与按需激活

实验服务接口支持声明必需依赖、可选依赖、版本和激活顺序，首次解析时按需启动。停用、卸载或撤销时，宿主清理登记过的监听器、定时器和总线接口，并使旧句柄失效。

服务激活有截止时间和有限重试；并发解析共享一次启动。插件仍需在异步操作结束、尤其是写入前检查自身的取消信号和目标归属。未登记的资源与旧插件回调不会自动变成托管资源。

**这部分默认关闭。** 当前页可通过开发接口显式启用：

```js
const { setExtensionServicesEnabled } = await import('/scripts/extensions.js');
await setExtensionServicesEnabled(true);

const services = SillyTavern.getContext().services;
console.table(services.list());

// 关闭本页实验服务入口并撤销句柄。
await setExtensionServicesEnabled(false);
```

仅打开页面入口不会启用服务器实验调度，也不会把 Anima 自动切换为主动托管。完整试点需要配套前后端和插件，并按实验文档验证。

要为一个账户启用 Anima 自动状态托管，设置服务器环境变量 `ST_ANIMA_HOSTED_ACCOUNT` 为账户 handle，或者在默认目录创建空文件 `data/.anima-hosted` 后用 `start.sh` 启动（仅 default-user）。环境变量优先。排空请求后重启并刷新页面，服务中心应显示 anima.status 已授权。每次新页面会按服务器配置授权；页面内撤销仅对本页生效。持久关闭需删除标记并取消环境变量后重启。此设置不打开插件自身的状态或总结开关，不迁移旧任务，不切换主聊天的生成调度。

### 双端调度与插件回执

可选调度器按账号区分 CPU、磁盘、模型和交互任务，并控制目标顺序、模型渠道、并发上限、取消和依赖等待。等待模型响应时不持有聊天写锁；可合并符合条件的只读刷新，收费操作不合并。

插件处理沿用业务回执：状态更新核对目标消息及候选，总结核对消息区间，索引更新核对内容版本。Anima 试点提供：

| 模式 | 行为 |
| --- | --- |
| `legacy` | 默认兼容路径，保留原插件处理器 |
| `shadow` | 比较新旧选择结果，原处理器仍是唯一执行方 |
| `active` | 在已部署的实验服务和派发入口下，由宿主队列托管状态操作 |
| `disabled` | 停用自动状态试点，不等于卸载整个插件 |

Anima 的总结、检索和所有其他插件尚未全部迁入统一调度。当前页的服务授权、权限原型和生命周期归属也不能充当恶意插件安全沙箱。

### 任务管理与运行诊断

从输入框左侧菜单打开“任务管理”，查看后台生成、插件处理阶段、取消结果和需要人工核对的任务。面板隐藏或关闭时减少轮询并清理订阅；“本页运行时诊断”显示最近 32 条阶段记录。

Anima 自动状态独立显示首包耗时、最后阶段和 HTTP 错误。已通过插件校验但写入未确认的状态仅暂存于服务端内存（最多 30 分钟、单条 256 KiB、全局 64 条），不保存模型原文。仅当原聊天、候选、版本和回执仍匹配时，打开原聊天后可在任务管理手动恢复；恢复只提交状态，不调用模型。重启、过期、容量淘汰或版本变化后无法恢复。旧任务没有暂存结果，不能事后补回。

实验托管模式下，已消费一次性票据的状态请求可在浏览器断开后继续接收。服务器仅接受完整 JSON 或带完成标记的兼容流，响应上限 512 KiB，保留结构化 updates 供用户回到原聊天手动校验。此功能默认关闭。聊天版本变化、响应截断和服务重启都可能使恢复不可用。

任务管理还提供服务器请求诊断，每账户最多展示最近 30 分钟内的 32 条记录。编号对应本地 HTTP 请求，向量和重排的时间计至上游响应头。诊断不记录完整提示词、模型响应或凭据，但不能用本地回执证明供应商是否计费。遇到未知结果，应先核对记录和用量，再决定后续操作。

## 结构

```mermaid
flowchart LR
    UI[聊天页面与任务管理] --> Host[宿主归属与版本检查]
    Plugins[可信页面插件] --> Bus[页内消息总线]
    Plugins -. 可选 .-> Services[服务生命周期与调度]
    Services --> Bus
    Host --> Server[会话认证的服务端接口]
    Bus --> ReadOnly[健康与任务只读桥接]
    ReadOnly --> Server
    Server --> Receipts[派发及插件回执]
    Server --> Provider[模型适配器]
    Provider --> Commit[重新核对归属并提交]
    Commit --> Store[聊天 JSONL 与持久状态]
    Receipts --> Store
```

| 代码入口 | 职责 |
| --- | --- |
| `public/scripts/background-generation.js` | 页面后台生成、归属和恢复 |
| `public/scripts/util/runtime-bus.js` | 请求、通知、撤销与有界诊断 |
| `public/scripts/extension-services.js` | 实验服务注册、依赖与生命周期 |
| `public/scripts/util/runtime-scheduler.js` | 任务分类、排队与取消 |
| `public/scripts/task-panel.js` | 任务与本页运行时诊断 |
| `src/background-generation.js` | 派发检查、流式处理和后台提交 |
| `src/background-{jobs,effects,tasks,store,runtime}.js` | 回执、状态查询、持久写入与可选调度 |

## 安装与配套分支

使用新目录或先备份现有数据，再检出整合分支：

```bash
git clone --branch maintenance/integration https://github.com/qwe795138426/SillyTavern.git
cd SillyTavern
npm ci --omit=dev --ignore-scripts
./start.sh
```

本分支默认优先使用 Bun，找不到时回退 Node。已验证 Bun 1.5.0 和 Node 26.15.1；安装依赖和 Node 回退要求 **Node >=26**。启动脚本保留服务端插件自动更新关闭的设置。

```bash
npm start                         # 默认 Bun；不可用时回退 Node
ST_RUNTIME=node ./start.sh        # 显式使用 Node
```

Bun 是执行 JavaScript 的运行时；本项目的“统一运行时”是宿主服务、调度、归属和回执机制，两者不是同一个开关。使用 Bun 不会自动启用实验服务或 Anima `active` 模式。

酒馆助手整合版沿用原有的自动渲染恢复，默认开启。若与其他插件冲突，可在酒馆助手的渲染器实验功能中关闭「启用渲染恢复」。

配套插件分别存放在个人 Fork 的 `maintenance/integration` 分支。本体仓库不打包插件源码、用户数据或 `node_modules`：

| 插件 | 分支 |
| --- | --- |
| Anima-Memory-System | [maintenance/integration](https://github.com/qwe795138426/Anima-Memory-System/tree/maintenance/integration) |
| Anima-RAG 服务端插件 | [maintenance/integration](https://github.com/qwe795138426/anima-rag/tree/maintenance/integration) |
| JS-Slash-Runner | [maintenance/integration](https://github.com/qwe795138426/JS-Slash-Runner/tree/maintenance/integration) |
| ST-Prompt-Template | [maintenance/integration](https://github.com/qwe795138426/ST-Prompt-Template/tree/maintenance/integration) |
| Advanced Preset | [maintenance/integration](https://github.com/qwe795138426/advanced-preset/tree/maintenance/integration) |
| WebSearch | [maintenance/integration](https://github.com/qwe795138426/Extension-WebSearch/tree/maintenance/integration) |
| Vertex Custom Models | [maintenance/integration](https://github.com/qwe795138426/Vertex-Custom-Models/tree/maintenance/integration) |

按各插件的安装要求选择相同分支。Anima-RAG 需要安装自己的依赖并成功应用 Vectra 补丁；前端插件的构建产物随对应维护分支提供。精确配套提交见 [`runtime-integration.json`](runtime-integration.json)。ST-Memory-Context 不属于当前验证组合。

## 新版依赖适配

这个整合分支使用 Express 5、Archiver 8、Jimp 2、Vectra 0.15、Chevrotain 13 等运行库，并适配路由、ZIP、图片和向量查询接口。模板构建使用 Babel 8、TypeScript 7 与 Monaco 0.58，Vue 插件使用当前工具链支持的 TypeScript 6。

“新版”遵守项目的发布等待规则和 peer 依赖要求，不包含强行安装的不兼容版本。图片编解码及旧 JSON 向量索引已有回归测试；没有为了升级依赖而主动重写历史聊天或用户索引。

## 验证与边界

1.20.1 主机升级时通过 817 项 Jest 测试、382 项运行时与可靠性测试及 25 项流式恢复测试。配套插件更新后，JS-Slash-Runner 4.13.1 通过 2 项 Vitest 测试并重新构建，WebSearch 通过 14 项回归，Anima 通过 29 项测试。在隔离的 Bun 和 Chrome 环境中，验证了状态注入位置、消息角色、插件联动以及 95 次模拟上游请求。各组覆盖存在重叠，不合并为独立总数。

Node/Bun、真实 Chrome 和本地模拟上游验证了插件加载、生成与工具调用、保存归属、未知结果不重放、旧索引查询、图片编解码和任务诊断。没有调用真实收费模型。脚本中的历史实验数据只说明相应夹具与环境的结果，不代表所有平台或长期生产负载。

进一步的限制：

- 普通单聊的后台保证不能直接推广到所有群聊、工具或供应商路径。
- 模型请求、聊天文件与世界书写入没有跨系统事务；已经发生的副作用无法仅靠取消信号回滚。
- 页内服务与总线面向可信插件，不提供强身份隔离或任意代码沙箱。
- 共享 SSE、权限原型和主动托管需要显式部署；默认兼容路径仍保留。
- 本机 Linux 验证不能代替 Windows、网络文件系统、跨主机锁、真实反代和长时运行验证。
- Rust/WASM/Worker 加速实验没有证明稳定优于现有 JS，因此 JS 仍是默认实现。

## 进一步阅读

- [页内消息总线](experiments/runtime/BUS.md)
- [服务契约与生命周期](experiments/runtime/SERVICES.md)
- [双端调度与回执](experiments/runtime/SCHEDULING.md)
- [Anima 状态试点](experiments/runtime/ANIMA.md)
- [权限原型与边界](experiments/runtime/PERMISSIONS.md)
- [后台生成和插件隔离测试入口](experiments/runtime/generation-routes.sh)

`experiments/runtime/` 中的文档保留阶段性设计与验证历史，当前默认状态以本 README 为准。更新或回退前应暂停新任务、排空在途操作，并保留聊天和业务回执；不要删除未知回执来强行重试。

本项目基于 [SillyTavern](https://github.com/SillyTavern/SillyTavern)，继续遵循仓库中的 [LICENSE](LICENSE)。
