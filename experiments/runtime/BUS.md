> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# 消息总线 v1 与 Bun 切换记录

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
