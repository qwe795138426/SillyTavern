> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# 消息总线 v1 与 Bun 切换记录

安装后台调度器后（含 Anima 状态托管），`st.server.tasks` 和后台状态查询共用本页账户的 `interactive` 读队列，默认同时执行两次读取。每次请求独立保留页码、响应、取消信号和请求头，不合并结果。入队失败不等于网络失败，不能据此发起自动重查；原有只读重查不得跨调度器替换、账户或会话边界。未安装时仍直接读取。健康检查、模型调用、保存、取消、核对和恢复不经过这条读队列。

本页可信插件通过 `SillyTavern.getContext().bus` 通信。每个标签页单独创建实例，刷新后清空。`st.server` 使用已登录会话访问两个只读 HTTP 接口。当前没有跨标签页广播、通用进程间路由或 D-Bus 协议兼容层。

```js
const { bus } = SillyTavern.getContext();
const endpoints = bus.list();
const health = await bus.call('st.server', 'health', undefined, { timeout: 5000 });
const page = await bus.call('st.server', 'tasks', { page: 0 });
const off = bus.subscribe('st.generation', 'save', ({ id, body }) => console.info(id, body.code));
// 停止订阅
 off();
```

## 发布接口

```js
const lifetime = new AbortController();
const service = bus.expose('example.counter', 1, {
    read(_, { signal }) {
        signal.throwIfAborted();
        return { count: 1 };
    },
}, { signals: ['changed'], signal: lifetime.signal });
const offCounter = bus.subscribe('example.counter', 'changed', ({ body }) => console.info(body.count));
service.emit('changed', { count: 1 });
await bus.call('example.counter', 'read');
offCounter();
lifetime.abort();
```

总线使用精确版本匹配，默认版本 1。`st.` 前缀由宿主保留。`st.bus.ownerChanged` 通知注册和撤销。`st.generation` 提供 `save`、`provider` 和 `effect` 三类信号。任务管理面板保存最近 32 条阶段记录。HTTP 200 只表示收到响应，流式完成和写盘需要分别核对。

实验服务在激活时可调用 `scope.bus.expose(methods, signals)`，自动沿用服务名、版本和生命周期。撤销时清理该作用域的接口与订阅，并结束调用方等待。直接使用全局总线的插件应自行注销。总线面向同页可信代码，服务名不能证明调用方身份。敏感服务仍需执行原授权和目标检查。

请求和应答采用 JSON 数据，单份序列化结果最多 262144 个 UTF-16 单元。每页最多 64 个服务、128 个订阅、64 个执行中请求，每个服务最多 16 个执行中请求。每个订阅按顺序处理，等待队列满 32 条时丢弃新通知。可用 `bus.diagnostics()` 检查丢弃计数、订阅异常和最近 64 条已派发请求的编号、结果类别及耗时。通知无持久性，恢复状态请重新查询。

默认超时 15 秒。超时或取消会触发处理器的 AbortSignal，已发生的副作用不会回滚。未结束的处理器继续占用容量。总线不自动重发。收费、工具执行、保存和人工确认沿用业务回执，未知结果先核对。

## 部署与复核

2026-12-20 本机 Linux 切换至 Bun 1.5.0。`npm start` 或 `./start.sh` 优先 Bun，找不到时回退 Node。显式回退使用 `npm run start:node`。切换前先排空并停止旧进程，避免两个后端写同一数据目录。保持服务端插件自动更新关闭。实验服务开关和 Anima 托管模式未变。

切换前两次维护检查均为零请求、零后台作业。切换后首页、总线脚本、任务查询、Anima-RAG 列表和协议检查通过。聊天和回执共五份文件与备份逐字节一致。

隔离测试使用合成账号和模拟上游。`node --test tests/runtime-bus.test.mjs` 验证服务发现、复制、超时、撤销、队列和脱敏。`bash experiments/runtime/generation-routes.sh --plugins` 验证 Chrome 在 APP_READY 后可以查询服务、打开任务面板并看到模型和保存记录。默认脚本用 Node。另在临时沙盒用 Bun 启动后端并启用 Anima-RAG，验证四插件、工具、流式响应和 11 组适配器。未调用真实模型或复发历史请求。

## 同页只读计算 v1：世界书小写原文

`SillyTavern.getContext().bus` v1 可选提供冻结的 `compute` v1。`compute.lower(text)` 只接受原始字符串，对应 JS `text.toLowerCase()`，不做本地化、正规化或宏替换。结果为不可变字符串。它是同步本地函数，不是 `bus.call` 方法：无需异步挂起扫描、复制 JSON、解析扩展服务或申请新权限。没有自定义处理器、结果枚举、命中日志或计费操作。不改变服务开关、生成路径、候选校验、legacy/active、超时及未知结果禁止重放的约定。

- 每个页面总线仅两个 FIFO 槽；源文 1,024–65,536 个 UTF-16 单元且结果不超过 65,536 才存。覆盖第三种文本时淘汰最早插入项。原文逐字相同才复用；不是按用户、楼层、深度或哈希命中。已在队列中的其他微任务可能先运行，不能假定一次生成独占缓存。首个插入排入清空微任务，即使调用者随后抛错也清理；不等待生成、网络或计时器。`CHAT_CHANGED` 同步重置，旧句柄只直接计算，换页创建独立实例。没有跨页共享或持久化。
- 宿主 `WorldInfoBuffer.matchKeys` 和模板 `selectActivatedEntries` 的 `matchKeys` 只在本地单槽未命中、非正则且不区分大小写时使用。模板按次查版本，缺失、异常或非字符串结果时走本地小写。原有关键词、全词、分组与激活逻辑不共享。不能把分隔符不同的聊天或异步分开的选择算作同一输入。

从 host 执行，需 [扫描实验](SCAN-BASELINE.md) 所列工作树的宿主、同级 ST-Prompt-Template 源码、宿主 lodash 和 Node 26.15.1；不需要 RAG、Git 历史或旧快照。最后一条额外构建命令才需要模板构建依赖：

```sh
export TMPDIR="$(realpath ../scratch)" npm_config_offline=true
node --test experiments/runtime/shared-compute.test.mjs
node experiments/runtime/shared-compute-bench.mjs
npm --prefix ../ST-Prompt-Template run build
```

`scan-fixture.mjs` 提取工作树实际宿主类和模板选择/评分函数；上下文只返回总线，宏替换和排序为桩。独立组不提供能力（仍保留前缀及两端本地小写复用），共享组用真实总线；测试分别断言相同长输入跨两端原生小写为 2 次、1 次；每对调用后让清空微任务执行。预热 3 次、交替先后采样 9 次，每轮核对返回值汇总。原始毫秒数组按 `[独立, 共享]` 输出，本轮见 `test-results/t3/bench-final.log`、`tests-final.log` 和 `commands.log`。

| 合成批次 | 中位 ms 独立 → 共享 |
| --- | ---: |
| 宿主扫描值直接作模板输入，40 对，原生小写每对 2 → 1 次 | 23.13 → 12.65 |
| 同两条消息，模板自行以双换行拼接，40 对 | 23.04 → 22.95 |
| 短文本，40 对 | 0.098 → 0.112 |
| 仅宿主，深度 2/3 交替，2,000 条评分，原生长文本小写 2 次 | 382.44 → 42.06 |

长消息各 14,000 字符。第一行刻意使用完全相同的扫描值，不代表实际生成必有交叠；第二、三行无明显收益。以上均非浏览器或整轮生成计时，未测完整上下文构造与真实使用中的命中率。
