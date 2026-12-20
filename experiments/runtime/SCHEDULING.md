> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# M3 双端调度、回执和断线恢复

2026-12-17 · [计划](../../README.md) · [M2 服务契约](SERVICES.md) · [原有可靠性机制](../../README.md)

## 决策和范围

保留默认轮询与原有后台入口。隔离宿主显式调用 `installBackgroundRuntime(createBackgroundRuntime())`，页面通过 M2 服务的激活函数安装 `installBackgroundScheduling({scheduler, getAccount, subscribe})` 并登记返回的清理函数。传入 `shareBackgroundEvents` 才打开 SSE。浏览器实验入口只对现有可托管的普通单聊发出 `runtime: 1`。新服务端未开启或暂停时对该标记返回 503，不自动重发。两端均未接到正式启动或持久配置。

本轮主仓 `release`，HEAD `b51bb5c568488fff5201bad79ac3954ba901c6a8`。已有工作树的 `src/endpoints/chats.js` 带版本协议和增量保存，`src/background-*.js`、`public/scripts/background-generation.js`、`public/scripts/task-panel.js` 及相关回归均为本地未跟踪文件。以下为 M3 修改前 SHA-256 前 12 位，便于区别同一提交上的本地版本。未改动嵌套仓、分词代码、旧事件总线或聊天格式。ST-Memory-Context 未复制、未加载、未计入负载。

| 原文件 | SHA-256 前缀 | 增量改动 |
| --- | --- | --- |
| `public/scripts/background-generation.js` | `5f8aba6ddad3` | 可选调度绑定、回合摘要、身份检查、状态读取和排队停止 |
| `public/scripts/task-panel.js` | `9899f164aedf` | 排队和不明结果提示、人工核对 |
| `src/background-generation.js` | `87a297c10f84` | 复用生成包装器、流式响应、取消、版本写回和旧路由，增加排队与排空控制 |
| `src/background-effects.js` | `2bff74048cd6` | 成功保存后通知宿主已有租约期限，排空时等待在途认领 |
| `src/background-jobs.js` | `cfbe027b3fc9` | 在原回执上增加可选阶段和核对状态，沿用原子写及启动对账 |
| `src/background-tasks.js` | `08a55fcf6a16` | 仅返回当前账号可取消、可核对的任务和一次性操作标识 |
| `src/endpoints/chats.js` | `efc88c8c604c` | 普通单聊写回成功后发出失效通知 |

新增 `public/scripts/util/runtime-scheduler.js`、`public/scripts/util/background-events.js` 和 `src/background-runtime.js`。完整入口示例在 `experiments/runtime/runtime-child.mjs`、`runtime-events.test.mjs`。

## Q01、Q02 队列与等待

调度以宿主提供的账号分组。服务端从 `req.user` 取账号与聊天目录，客户端绑定启动时的账号。`read` 只读，`transform` 顺序变换，`write` 持久写入，`charge` 可能收费。变换和写入按目标 FIFO。模型请求只占渠道名额。读取聊天和模型返回后的持久写回分别申请磁盘名额，等待模型时无聊天写锁。前台 Save 与 Stop 保留原来的直接入口。后台生成读盘、模型派发、后台提交以及页面状态查询走可选调度。纯 CPU、通用依赖以及刷新合并在调度器测试中验证，未迁移全部应用调用。

- 默认每账号 CPU 1、磁盘 2、模型 2、交互 2，每类最多等待 16 项。模型渠道按服务器路由分组，同一渠道同时 1 项。生成包装器原有每账号最多 4 个活动任务和 16 个短期任务的限制仍有效。测试子进程将每类等待上限设为 2。模型渠道划分较保守，后续有可信渠道映射时再细分。
- `depends` 使用本调度器同账号的先前 Promise。默认等待 5 秒，必需依赖超时或失效会拒绝派发，可选依赖降级为 `undefined`。`maxAge` 在实际取得执行名额时按完成时间复核，默认无限，聊天写入和费用边界仍用实际版本、令牌及内容摘要复核。超时不取消其他调用方共享的依赖。测试用 5 ms 超时和 10 ms 时效，模拟时间推进 20 ms。跨账号依赖拒绝。
- 优先级 0 至 3，等待每秒加一，依赖继承调用方优先级。CPU 分段返回 `resume` 会先让出名额，下一轮再排队。取消排队立即释放位置，正在执行的回调须协作响应信号。只替换同账号、同队列、同键、同版本、无依赖且新字段完整覆盖旧字段的待执行只读刷新。旧等待者收到 `SUPERSEDED`。不同版本、部分覆盖、在途调用及收费操作不合并。

`experiments/runtime/scheduler.test.mjs` 以两个合成账号、三个并行模型任务、三个等待位和额外 64 个突发请求验证边界。64 个均被拒绝，取消一个等待者后新任务入队。单次顺序为 `A1 → A2 → B1 → Stop → Save → A3 → A4 → A5`，总计 8.84 ms。模型等待依次为 0.66、0.08、0.04、7.63、7.56、0.90 ms，完成顺序 `A1 → A2 → B1 → A3 → A4 → A5`。模拟等待 4 秒的后台项先于六个新高优先级项。分段任务顺序为开始、同队列其他任务、继续、同目标保存。真实回环 HTTP 用例将提供商响应挂起，另一聊天保存用时 7.63 ms，旧版本重复提交得到 409。以上为受控样本，不能推断长期吞吐或生产延迟。

### 第二轮 Q01、Q02 假值结算

2026-12-17，同一主仓 HEAD。原工作树的 [runtime-scheduler.js](../../public/scripts/util/runtime-scheduler.js) 以 `if (failure)` 决定 Promise 结算。回调抛出 `false` 或排队任务收到 `abort(null)` 时，调度器会误报成功，放行必需依赖。现在 `finish()` 只在 `succeeded` 时兑现，`failed` 和 `cancelled` 均拒绝。回调异常、依赖拒绝、信号取消和刷新替换分别显式传入状态，拒绝原因原样传播。清理和重新调度仍共用一个出口。可选依赖收到拒绝时继续以 `undefined` 降级。

在改实现前先扩充 [scheduler.test.mjs](scheduler.test.mjs)，用相同测试文件在两个隔离副本运行 `node --test experiments/runtime/scheduler.test.mjs`。测试文件 SHA-256 前缀 `249ec1c34999`，调度器 `dd444179d14b` → `8994d276c809`。原调度器为未跟踪文件，单独检出 HEAD 无法还原修复前副本。修复前 **12 通过、14 失败**，修复后 **26/26 通过**。下表计数依次为读取、写入、模拟收费、写后回调。写入与收费都直接依赖读取，写后回调再依赖写入。

| 输入 | 修复前 | 修复后 |
| --- | --- | --- |
| `throw false` | 四项均成功，`1/1/1/1` | 四项均拒绝，`1/0/0/0` |
| 排队时 `abort(null)` | 四项均成功，`0/1/1/1` | 四项均拒绝，`0/0/0/0` |
| 抛出 `0`、`''`、`NaN`、`0n`，或排队时以这些值及 `false` 取消 | 每例写入、收费各 1 次 | 每例各 0 次，拒绝原因保留 |
| 抛出 `null`、`undefined` | 已阻断，但原因被替换为 `FAILED`，两例原因断言失败 | 仍阻断，原值传到第二级。`abort(undefined)` 两版均使用平台的 `AbortError` |
| 正常返回以上七种假值 | 各例 `1/1/1/1` | 各例 `1/1/1/1`，必需和可选依赖保留返回值 |
| 运行中 `abort(false)`，回调稍后返回 | 读取误报成功并触发写回调 | 读取与写入均拒绝，等待原回调结束才释放 CPU 槽 |

排队组用未兑现的 Promise 占住唯一 CPU 槽，等待上限为 1。取消前确认池中两项、目标读取启动 0 次，取消后先提交替补任务再释放占位。复测确认替补完成，失败和取消的可选链都取得 `undefined`，随后同账号 CPU、同目标写入及同渠道模型任务能继续，前后 `size()` 均为 0。这些是进程内回调计数，无法撤回已经送达外部的请求。真实后台和开关用例分别验证请求、磁盘与回执，未将这组假值注入每条 HTTP 路由。

### 第三轮 Q01、Q02 入队前拒绝

2026-12-18，主仓 `b51bb5c56848` 工作树。`run()` 在队列已满或提交时信号已取消的分支直接返回拒绝的 Promise，`waitFor()` 查不到归属，因而在监听源拒绝之前就报 `INVALID_DEPENDENCY`。现在 [runtime-scheduler.js](../../public/scripts/util/runtime-scheduler.js) 的 `rejectBeforeQueue()` 在同一 `WeakMap` 登记账号、终态和完成时间。它不进入账号队列，不占执行槽，也不保留回调和信号。优先级继承跳过终态。`waitFor()` 沿用账号校验和原有等待逻辑，由同账号消费者接收拒绝。无效任务规格仍返回 `INVALID_TASK`，不授予依赖身份。

在两个隔离副本中使用同一份 [scheduler.test.mjs](scheduler.test.mjs) 运行 `node --test experiments/runtime/scheduler.test.mjs`。测试文件 SHA-256 前缀 `8c487a818db8`，调度器从 `8994d276c809` 改为 `aa713fe15628`。修复前 **26 通过、6 失败**，修复后 **32/32 通过**。原有假值抛错、排队取消、成功返回假值和运行中取消均通过。

| 输入 | 修复前 | 修复后 |
| --- | --- | --- |
| 占住唯一 CPU 槽和唯一等待位，再提交读取 | 源为 `QUEUE_FULL`，写入、依赖写入的收费、可选读取均报 `INVALID_DEPENDENCY` | 必需两级均收到源错误的同一对象，可选回调收到 `[undefined]`，执行 1 次 |
| 空池中先 `abort(null)` 再提交读取 | 源为 `null`，三个消费者均报 `INVALID_DEPENDENCY` | 必需两级均拒绝且原因是 `null`，可选回调收到 `[undefined]`，执行 1 次 |
| 两种输入各测必需和可选消费者，独立 Node 子进程启用 `--unhandled-rejections=strict` | 仅处理消费者，源拒绝未处理，4 个子进程均以 1 退出 | 仅处理消费者，跨过一次事件循环后校验结果与池大小，4 个均以 0 退出 |

两组源读取、写入和模拟收费在修复前后都执行 0 次。三个消费者分用磁盘、模型和交互队列，各有空位。提交源前后 `size()` 分别保持 2 和 0，消费者结算后恢复原占用，释放阻塞后归零。跨账号与外部 Promise 作为必需或可选依赖仍报 `INVALID_DEPENDENCY`。四类队列后续任务均完成。严格子进程不捕获源 Promise，也不装全局拒绝处理器。验证范围是同一轮中立即提交可入队的同账号消费者。若没有这样的消费者，调用方仍须自行处理源拒绝。计数来自进程内回调，未向每条业务路由注入这两种故障。

按[复现命令](#复现)在隔离副本联跑 M3 **160/160**，17.36 秒。模型挂起时另一聊天 Save 12.37 ms，双标签 SSE 峰值 1，漏通知后 14999.1 ms 补查。在主仓根目录运行 `bash experiments/runtime/review/switches.sh` 与 `bash experiments/runtime/review/matrix.sh`，分别 92 通过、1 项 Rust ABI 跳过和 7/7 通过。[开关回归](REVIEW.md#第三轮开关复验)核对了授权拒绝、Anima 双标签与旧入口、离线恢复及回执。旧前端仍可能在生成后保存 409。保持默认关闭，按[回退演练](#回退演练)暂停认领、核账、排空并保留回执，同步切换两端。

## Q03 双端所有权

页面持有当前会话、消息对象、草稿、UI 和已选候选。准备提示词前固定账号、聊天、消息数、问题时间、完整性标记及 `effectInput` 摘要。派发前再次检查会话版本、消息对象和候选。流式进度保存可推进版本，后续消息归属仍依赖原问题对象及输入摘要。重抽沿用旧路径，普通生成的迟到结果不得覆盖已经切换的候选。

服务端沿用 `target`、`chatFileVersion`、`fingerprint`、`trySaveChat`、`recordEffects`。初始读取核对原问题哈希、候选摘要和文件版本。排队后在同一事件循环回合核对任务实例、账号目录内的目标及版本，先写派发回执再调用模型。提交时重新读取稳定版本，验证历史、用户问题和草稿归属，调用原有原子比较写入。普通前台进度或元数据保存可由原有回执推进版本，未经确认的同内容文件替换仍会冲突。

`runtime-jobs.test.mjs` 使用原 `tests/fixtures/background-service.mjs`、真实 Express 路由、临时 JSONL 和独立回环模型。两个账号同名角色同名聊天互不占用渠道。跨账号版本、旧标签保存、重复派发、错误候选、排队期间更换候选及过期取消键均被拒绝。断开排队请求后该项模型调用 0 次。派发后断线由服务端保存一次，重复请求与旧版本保存均为 409。主动停止后迟到前台保存被拒绝。原子替换同内容文件导致 `conflict`，原内容保持不变。

`runtime-events.test.mjs` 中两个真实 Chrome 标签从各自的 `beginBackground` 生成请求头，争用同一聊天得到 200 和 409，各标签独立验证切账号、切候选后不允许继续发送。回环合成处理器只执行 1 次，最终 JSONL 只追加 1 条。真实页面模块和 M2 注册表已连接，账号、角色、聊天、会话读取及 `syncRemoteChat` 观察函数采用合成替身。原始草稿保护和双标签旧版本另由 `background-client`、`chat-version` 回归。未启动完整应用或真实供应商。

## Q04 自适应轮询与共享 SSE

保留原 `watch()` 的活动轮询与空闲 15、30、60 秒退避。可见标签通过同源 Web Locks 竞争账号连接，BroadcastChannel 只转发失效信号。每次打开、重连或收到通知都经原认证状态路由读取当前版本。无共享 API 时继续轮询。服务器每账号最多 4 条事件流，20 秒心跳，慢连接断开重连，通知正文只有 `data: 1`。其他账号触发的失效通知不会送到本账号。通知本身不触发生成。

Linux 7.3.8-zen1-1-zen，Chrome 159.0.8154.107，两个独立浏览器目录，每组两个标签，一次受控测量。普通更新在初始同步后约 125 ms 触发，延迟从写入开始计到两个标签都报告新版本，检查间隔 5 ms。模拟代理直接断开事件流，随后在连接空窗写入。漏事件通过中间件吞掉一次通知。休眠用可控的 `visibilitychange` 和 `document.hidden`，恢复前验证两个标签均未同步。

| 场景 | 双标签同步延迟 | 累计状态查询 / SSE 建连 | 累计 HTTP 请求 / 响应 B | 涉及 TCP 套接字数 |
| --- | ---: | ---: | ---: | ---: |
| 原轮询，首次更新 | 14880.0 ms | 5 / 0 | 3670 / 1805 | 4 |
| 原轮询，恢复可见 | 10.7 ms | 7 / 0 | 5138 / 2527 | 5 |
| 共享 SSE，首次更新 | 12.2 ms | 6 / 1 | 5014 / 2462 | 4 |
| 共享 SSE，断流重连 | 1011.5 ms | 8 / 2 | 7096 / 3466 | 6 |
| 共享 SSE，漏通知后轮询补查 | 15003.5 ms | 10 / 2 | 8562 / 4188 | 7 |
| 共享 SSE，恢复可见 | 10.5 ms | 14 / 3 | 12110 / 5914 | 9 |

两标签 SSE 同时在线峰值为 1。表中计数含启动和各自此前场景，后半段场景数不同。首次更新单独增量均为两次状态查询，轮询 2190 B，SSE 2202 B。按 HTTP/1.1 请求行、头、正文、普通响应写入量和事件流的响应头、分块长度与正文计，忽略 TCP/TLS、关闭帧、测试控制及资源请求。初测只按 socket 同步写入量会漏计 Node 暂存的 SSE 数据，已修正并复测。聊天路由首次导入缺备份配置，改为和原隔离夹具一致的进程环境覆盖，未读取正式设置。

本样本中 SSE 降低正常推送等待，仍需每个标签补查，增加长连接和心跳。未测真实反代缓冲、标签冻结、设备切网或长时间空闲成本。保留轮询作为默认方案。若实际更新频率和延迟要求足以抵消连接成本，再测真实代理、跨设备及长时流量。

## Q05 回执与故障恢复

| 持久阶段 | 恢复和实测 |
| --- | --- |
| `pending` 未派发 | 排队时断线取消。测试子进程在另一任务已派发时退出，队列项重启后仍为未派发，未自动重试。 |
| `sent` 可能已发出 | 请求前同步写入，存储失败即停止。模拟提供商已收到后杀掉测试进程，重启两次仍只有 1 次调用。 |
| `result` 已得结果 | 只持久化状态。中断重启返回 `interrupted` 和原阶段，未入盘正文不会被猜测或补发。 |
| `conflict` 未确认提交 | 文件被替换或提交前进程退出时保留原 JSONL。在线冲突可在原聊天核对和复制。重启后内存副本消失。 |
| `unknown` 收费不明 | 已发请求的失败、主动停止或进程中断采取保守处理。阻止同聊天新旧后台入口继续发起生成，任务管理的“已核对用量”需要确认。跨账号、重复核对均为 409，核对动作只更新回执，没有请求模型。Chrome 先拒绝再双击确认，实际核对请求 1 次。 |
| `done` 已完成 | JSONL 替换后立即退出、终态回执写入故障均用原 `saving` 摘要和消息标识对账。重启两次只读到 1 条回复，模型调用 1 次。使用合成 `anima.status` 操作通过实际认领路由完成后再查仍是 `done`，没有加载插件。 |

### 回退演练

1. 隔离宿主执行 `control.pause()`，取消未开始的生成，拒绝新的 v1 请求与插件认领，保留状态、取消、核对和已有操作的完成入口。
2. 核对活动模型请求、就绪回复、提交和冲突。实测模型未完成时 `control.rollback()` 返回 `false`。模型完成但仍有插件租约时再次返回 `false`。已观察的租约按原记录的到期时间释放，结果未知继续由持久回执约束。
3. 插件确认 `done` 后回退返回 `true` 并关闭连接。页面撤销 M2 绑定或重新加载，后续走旧入口。再次查询原生成仍为 `done`，原插件认领返回 `done`，另一个旧请求成功一次。保留 `.background-jobs`、`.background-effects` 及 JSONL，未删除回执。

约束沿用单进程、每聊天最新生成记录与本地原子替换。排空仅跟踪安装期间观察到的插件租约。进程重启后还须核对磁盘记录。人工确认表示使用者已核对，无法从本地记录证明供应商收费。外部已接收的操作无法保证取消，无法抢占同步阻塞的 JS，未验证跨进程锁、无限历史去重、真实模型、正式部署和完整浏览器应用。下一步如扩大范围，需先验证可信渠道身份、持久化记录保留策略与实际并发负载。

## 复现

主仓根目录 Bash，Node v26.15.0，仅用已安装依赖。Chrome、服务和测试子进程使用临时目录与回环随机端口。首轮 **132/132**，约 17.2 秒。第二轮加入上述 22 项后，在仅含下列源码的副本联跑 **154/154**，无跳过，约 17.38 秒。模型挂起时另一聊天 Save 15.75 ms，双标签 SSE 峰值 1，漏通知后 15000.9 ms 由轮询补查。故障注入包含模拟写入失败。未加载 ST-Memory-Context。

同轮在主仓根目录分别运行 `bash experiments/runtime/review/switches.sh` 和 `bash experiments/runtime/review/matrix.sh`，前者 86 通过、1 项 Rust ABI 跳过，后者 7/7，含重复覆盖。M4 拒绝阶段无新增请求或写入，M5 双标签各端争用合计 1 次模型和 1 次写回，回退后旧路径可用。M7 仍复现旧前端生成后保存 409，详见[复验和退出顺序](REVIEW.md#第二轮开关复验)。默认关闭，回退按上文暂停、核账、排空、保留回执，避免重新启用有误派发风险的旧调度器。

```bash
set -e
s=$(mktemp -d /tmp/st-m3-XXXXXXXX)
mkdir -p "$s"/{home,temp}
ln -s "$PWD/node_modules" "$s/node_modules"
cp --parents package.json public/script.js \
    src/{background-{store,effects,generation,jobs,runtime,tasks},byaf,character-card-parser,charx,constants,express-common,git/client,jimp,server-directory,users,util}.js \
    src/{endpoints/{characters,chats,content-manager,extensions,image-metadata,secrets,sprites,thumbnails,worldinfo},middleware/{cacheBuster,validateFileName},validator/TavernCardValidator}.js \
    public/scripts/{background-generation,extension-services,task-panel,sse-stream,request-compression,util/{background-effect-input,chat-delta,runtime-scheduler,background-events}}.js \
    tests/{background-client,background-generation,background-recovery,background-scheduling,chat-version}.test.mjs \
    tests/fixtures/background-service.mjs \
    experiments/runtime/{runtime-child,runtime-events.test,runtime-jobs.test,scheduler.test}.mjs "$s"
(
    cd "$s"
    printf '{}\n' > config.yaml
    export HOME="$s/home" TMPDIR="$s/temp" ST_RUNTIME_BROWSER=/opt/google/chrome/chrome ST_TASK_RAG_TEST=0
    for file in public/scripts/{background-generation,task-panel,util/{runtime-scheduler,background-events}}.js \
        src/{background-{store,generation,runtime,tasks,jobs,effects},endpoints/chats}.js experiments/runtime/*.mjs; do
        node --check "$file"
    done
    node --test experiments/runtime/scheduler.test.mjs
    node --test experiments/runtime/*.test.mjs tests/{background-client,background-generation,background-recovery,background-scheduling,chat-version}.test.mjs
)
git diff --check -- src/endpoints/chats.js
```
