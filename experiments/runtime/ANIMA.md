> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# M5 Anima 状态试点、诊断与记忆一致性

2026-12-17 · [计划](../../README.md) · [M2 服务](SERVICES.md) · [M3 调度](SCHEDULING.md) · [M4 权限边界](PERMISSIONS.md) · [既有可靠性验证](../../README.md)

本轮只迁移 Anima 的自动状态操作。试点默认关闭，按页显式启用。沿用原来的 `anima.status` 服务端认领、候选摘要、文件版本及 JSONL 保存协议。总结和索引保留原路径，仅做联动验证。全新隔离副本中，17 项 Chrome 试点、1 项只读对照及 82 项相关回归合计 **100/100** 通过，另有 6 项 anima-rag 回归通过。15 个 JS/MJS 文件语法检查通过。没有跳过、提交、发布或启动正式服务。未复制、加载或统计 ST-Memory-Context。

## A01 唯一执行路径

先跑 [anima-shadow.test.mjs](anima-shadow.test.mjs)。完整回复、错楼层、截断文本、用户消息四组使用同一模拟输入，新旧路径只有第一组选中 `anima.status`、楼层 2、版本 `v7`，总共调用模拟执行方一次。随后在 Chrome 的 `shadow` 模式比较真实保存后的版本、楼层 1 及操作名，断言两边均与服务端第一份 JSONL 的版本一致。每次试验用独立合成文件，文件版本只在各自试验内比较。

1. `Anima-Memory-System/index.js` 继续使用 `generation_ended`、`schedulePluginEffects` 和唯一的 `registerBackgroundEffect('anima.status', …)`。托管的普通回复在调度后返回。带后台标识的回复只由宿主在落盘后检查。未安装新服务接口时保持原兼容路径。
2. 新增 `scripts/status_pilot.js`。`setStatusPilot('legacy')` 是原处理器，`shadow` 只运行 M2 的选择器，旧处理器负责唯一一次执行。`active` 在 M2 的 v1 服务中复核楼层、当前对象和完整性，通过 M3 模型队列调用同一个 `handleStatusUpdate`。`disabled` 停用自动状态子服务并撤销注册，手工操作与其他插件不在此试点内。`inspectStatusPilot()` 只返回模式、在途数与最近的只读选择对照。无持久设置。
3. `public/scripts/background-generation.js` 给已认领的处理器传入版本、排队、阶段报告、派发票据和结算回调。认领仍核对账号所属聊天、当前用户或助手消息、候选和版本。`scripts/status_logic.js` 在开始、响应、校验和提交时检查所有权，使用原变量更新、状态宏、聊天保存和世界书写回。停用时 M2 撤销信号和页面代次使旧执行方失效。
4. `scripts/api.js` 仅在取得试点票据时使用 `plugins/anima-rag/index.js` 的 `/proxy/status`。主仓 `src/background-generation.js` 导出的 `installStatusDispatch(app)` 给隔离 Express 应用安装消费函数。`src/background-effects.js` 在一次同步操作中核对 `req.user` 目录、目标版本、摘要、令牌、执行状态和是否已发出，原子记录已消费后方可转发。普通 `/effects` 请求无法自行完成该消费。代理没有把票据转发给上游。试点禁止代理重试和 HTTP 重定向。原 `/proxy/forward` 的其他用途不变。

**取舍**　最初断开浏览器与模拟代理之间的连接，在一次 `start` 下收到了 7 次 POST。进一步检查发现通用代理还会对部分上游连接错误重试两次。单靠 UI 防抖和已开始回执无法约束传输层重复派发，因此增加专用路由和持久的一次性消费检查。最后在真实代理已经拿到模型结果、尚未写出响应字节时断流，实测浏览器两次 POST，回环模型只收到一次。浏览器是否透明重试随环境变化，测试断言模型请求次数，不要求固定的浏览器重试次数。启动后失败不自动换回旧处理器。

## A02、A04 行为及诊断

[anima-page.mjs](anima-page.mjs) 在 Chrome 加载真实 Anima 入口和发布模块、内置 Zod、Lodash、jQuery、事件总线、M2 注册表、M3 队列、归属检查和任务面板。[anima-browser.test.mjs](anima-browser.test.mjs) 使用实际 Express 聊天保存、后台生成包装器、插件回执路由、任务列表、anima-rag 代理及随机回环模型。普通生成由测试页提交一次 `/generate`，组装合成主回复并调用实际聊天保存路由，重复派发 `generation_ended`。后台恢复调用 `beginBackground`，服务端完成后 `detach`，再读取带后台标识的 JSONL。各场景主模型均调用一次。表中只统计自动状态请求和含状态变量的聊天成功保存数，另重读 JSONL 和检查世界书条目创建。

| Chrome 场景 | 代理 POST / 状态模型 / 状态保存 | 最终验证 |
| --- | --- | --- |
| `legacy`、`shadow`、`active` 各一次 | 各 1 / 1 / 1 | 三组结果均为 `hp=100`。试点显示执行 1 次、耗时 30 ms |
| `dual` | 1 / 1 / 1 | 两个真实 Chrome 标签并发触发同一回复，只有一份写入，耗时 29 ms |
| `disabled` | 0 / 0 / 0 | 禁用自动状态后重复触发也没有新任务 |
| `missing` | 0 / 0 / 0 | 不安装服务端试点入口，执行前拒绝，未改走原代理 |
| `cancel` | 0 / 0 / 0 | 点击真实倒计时取消按钮，面板显示执行前拒绝、执行 0 次和用户取消来源 |
| `invalid` | 1 / 1 / 0 | 数字字段返回无法转换的字符串，内置 Zod 拒绝，显示校验失败 |
| `unknown`、`error` | 各 1 / 1 / 0 | 上游已收到后断流或返回含合成路径、正文和带密钥 URL 的错误。显示外部结果未知，无重发 |
| `replay` | 2 / 1 / 0 | 丢失代理响应，重复 POST 被拒绝，面板保留不确定性 |
| `conflict` | 1 / 1 / 0 | 状态模型成功，注入保存 409，一次提交尝试，原文件没有新状态，面板显示提交冲突 |
| `swipe` | 1 / 1 / 0 | 在途更改选中候选并保存，切回原候选仍阻止重发，显示候选或输入改变 |
| `stop` | 1 / 1 / 0 | 模型等待时停用，迟到结果未写入，显示服务停用和外部结果未知 |
| `recovery` | 1 / 1 / 1 | 后台保存、新读入的回复及多次通知共享一份完成回执，耗时 53 ms |
| `rollback` | 2 / 2 / 2 | 两轮不同输入。第一轮在途切换被拒，取得完成回执后切回旧处理器。重复第一轮通知无新增请求。第二轮用另一份合成状态，路由顺序严格为 `/status`、`/forward`，最终 `hp=77` |
| `summary` | 1 次总结代理 / 0 / 0 | 自动状态停用，总结单独执行，见 A03 |

第一次加载补齐了测试壳的 `sortable` 和世界书创建接口。随后发现原 `scripts/status_zod.js` 在真实 `createRenderContext` 下修正浅拷贝中的顶层字段，原结果仍写出 150。原单测用直传对象作替身，无法复现。现在只把原有顶层字段的修正写回结果，避免引入渲染别名。Chrome 用真实上下文构造函数验证上限 100 和非法数字。此修复影响原校验器，能独立回退。回退测试第一次使用相同状态时按既有规则跳过无变化写入，改用 77 后核实了下一轮真实写回。

`src/background-effects.js` 保留已有的 `skipped`、`unknown`、`done` 等状态，给试点记录增加可选阶段及时间字段，切换候选时保留旧操作结果。`src/background-tasks.js` 仅投影允许的生成阶段。`public/scripts/task-panel.js` 区分等待模型队列、倒计时、外部响应、校验、提交以及三类拒绝或失败。在 `stop`、`swipe` 和 `rollback` 中，模型被暂停时实际打开面板检查了“等待外部响应”。终态次数按该操作取得 `start` 回执计 0 或 1，耗时从报告排队到结算，包含等待和网络。它不能证明供应商计费，也无法按同进程组件精确分摊 CPU 和内存。表中每种时延来自一次受控样本。

任务列表和浏览器显示均核对不含合成正文、原始请求、密钥、私有路径、模型名、完整性令牌和 URL。新增的试点阶段、原因及取消来源使用有限枚举。试点代理收到上游错误时只返回固定说明，状态路径不打印原始响应、校验错误详情和调用堆栈。旧插件的独立调试日志和设置页不属于任务列表的脱敏保证。面板仍显示账号内的角色和聊天显示名，旧记录不补算新指标。

## A03 总结区间与双索引

在 `summary` 场景中，`scripts/summary_logic.js` 按间隔 2 等待最后的助手楼层由后续用户消息确认。夹具开始时把 `1-1` 错误映射为全部楼层，实际产生 `0-0`。修正范围读取并追加第 2 楼用户消息后，真实处理器经 `beginRange`、一次总结模型请求、`scripts/worldbook_api.js` 和 `finishRange` 生成 `1_1`，核对世界书历史的 `range_start=0`、`range_end=1` 和服务端唯一的 `done` 区间回执。重复通知和索引修复后总结模型总计仍为 **1 次**。区间按来源消息、候选、时间和正文摘要认领，世界书切片另按书名、切片及其文本、标签、时间、批次和修改信息形成版本。

[anima-index.mjs](anima-index.mjs) 取本次浏览器真实生成的世界书条目，在两份独立的合成账号目录里分别写入旧文本和新文本。使用实际 `plugins/anima-rag/memory_sync.js`、MiniSearch、Vectra、`/memory/sync` 和 `/query`。换版本后旧查询立即为空，旧同步返回 409。分别注入 BM25 批次构建失败和回环嵌入返回空结果。重载插件模块并复用磁盘文件，查询失败侧为空，成功侧与合并结果仅返回最新文本及相同版本。按版本完整修复两次，重载后两侧及合并结果一致。查询使用同一回响会话。

| 故障 | 旧文本建索引 | 新文本建索引，含失败 | 首次修复新增嵌入 | 再修复新增嵌入 | 查询嵌入总计 |
| --- | --- | --- | --- | --- | --- |
| BM25 | 1 | 1 | 0 | 0 | 3 |
| 向量 | 1 | 1 | 1 | 0 | 3 |

总计建索引请求分别为 2 和 3 次。每组查询嵌入计入重载后的缓存失效。这里按模拟端收到的输入分类，未测量实际费用。浏览器使用 TavernHelper 合成世界书接口，之后把生成条目交给测试宿主构造版本变化。索引修复在 Node 侧的真实插件路由完成，未在浏览器点击修复按钮。另跑 `memory_roundtrip.test.js` 的 6 项既有回归，包括手工增改删、延迟保存及自动批次同步。没有把总结与索引迁移到试点调度器，下一步要先验证跨文件失败恢复、长区间开销和模型切换后嵌入费用。

## 基线、复现与回退

Linux 7.3.8-zen1-1-zen x86_64，Node v26.15.0，Chrome 159.0.8154.107。以下 SHA-256 均取本轮改动前的工作树前 12 位。用户已有修改保留，未换分支。

| 仓 | 基线 | 本地差异和本轮涉及的文件 |
| --- | --- | --- |
| SillyTavern `release` | `b51bb5c568488fff5201bad79ac3954ba901c6a8` | 已有未跟踪的 `public/scripts/background-generation.js` `e62b8de42195`、`task-panel.js` `c95c619fd419`、`src/background-effects.js` `1fea2ccf1112`、`background-generation.js` `76356c7ef679`、`background-tasks.js` `7282676e1d97`，本轮增量修改。另新增 `experiments/runtime/anima-*.mjs` 四个文件 |
| Anima-Memory-System `main` | `d92dfc4dc741386962091ac149a7ed4b4b04e95d` | 已修改的 `index.js` `90e716a84af7`、`scripts/status_logic.js` `8565698dde96`、`scripts/api.js` `9e253cca6c96`、`scripts/status_zod.js` `c05409e98bd6`，本轮增量修改并新增 `scripts/status_pilot.js`。沿用本地总结、世界书和记忆同步 |
| anima-rag `main` | `33db253060610062604a107bd8980cff1623bdc7` | 已修改的 `index.js` `9e5a47538a8b` 加专用状态路由，沿用工作树中的 `memory_sync.js` `dd13b660944c` 和 `tests/memory_roundtrip.test.js` `8256257ba91d` |

在主仓根目录用 Bash 复现。测试只复用已安装的依赖，插件的 CommonJS 临时目录放在主仓副本以外。仅复制列出的源码、浏览器库和测试。没有启用其他前端扩展或读取真实账号配置。

```bash
set -e
s=$(mktemp -d /tmp/st-m5-final-XXXXXXXX)
a=public/scripts/extensions/third-party/Anima-Memory-System
mkdir -p "$s"/{home,temp,plugins/anima-rag}
ln -s "$PWD/node_modules" "$s/node_modules"
ln -s "$PWD/plugins/anima-rag/node_modules" "$s/plugins/anima-rag/node_modules"
cp --parents package.json \
    src/{background-{store,effects,generation,jobs,runtime,tasks},character-card-parser,constants,express-common,git/client,jimp,middleware/validateFileName,server-directory,users,util,endpoints/{chats,content-manager,extensions,secrets,users-public}}.js \
    public/{script.js,index.html,css/popup.css,lib/{eventemitter,jquery-3.5.1.min}.js} \
    public/scripts/{extension-services,background-generation,task-panel,util/{runtime-scheduler,background-effect-input,chat-delta}}.js \
    "$a"/{index.js,config/*.js,scripts/*.js,lib/*.js,tests/status-*.mjs} experiments/runtime/anima-*.mjs \
    plugins/anima-rag/{*.js,package.json,tests/memory_roundtrip.test.js} \
    tests/{background-generation,background-scheduling,background-recovery,task-panel}.test.mjs tests/fixtures/background-service.mjs "$s"
(
    cd "$s"
    printf '{}\n' > config.yaml
    export HOME="$s/home" TMPDIR="$s/temp" ST_RUNTIME_M5=1 ST_RUNTIME_BROWSER=/opt/google/chrome/chrome ST_TASK_BROWSER=/opt/google/chrome/chrome
    for f in src/background-{store,effects,generation,tasks}.js public/scripts/{background-generation,task-panel}.js \
        "$a"/{index.js,scripts/{status_pilot,status_logic,status_zod,api}.js} plugins/anima-rag/index.js experiments/runtime/anima-*.mjs; do
        node --check "$f"
    done
    node --test experiments/runtime/anima-*.test.mjs tests/{background-generation,background-scheduling,background-recovery,task-panel}.test.mjs "$a"/tests/status-*.test.mjs
    cd plugins/anima-rag
    export TMPDIR="$(mktemp -d /tmp/st-m5-rag-XXXXXXXX)" ANIMA_BM25_ROOT="$s/empty"
    node --test --test-name-pattern='^worldbook |^Anima manual |^missing vector metadata' tests/memory_roundtrip.test.js
)
git -C "$a" -c core.whitespace=cr-at-eol diff --check -- index.js scripts/{api,status_logic,status_zod}.js
git -C plugins/anima-rag -c core.whitespace=cr-at-eol diff --check -- index.js
```

两组分别用时约 19.61 秒和 1.04 秒。试点页使用合成 `getContext()`、单一账号中间件、聊天视图、配置、角色、TavernHelper 和拖动控件，跳过全站初始化、完整提示词构建和登录。浏览器只放行指定的回环模型目标。未跑会加载排除插件的历史联动夹具。`anima-rag` 列表等非目标请求在试验页返回 404。未验证真实流式状态模型、外部服务、生产反向代理、跨进程共享目录和真实账单。版本化聊天写入与世界书写入没有跨文件事务，保存失败时页面变量可能已经修改，需核对内存和磁盘。

**启用与回退**　隔离服务端先执行 M3 的 `installBackgroundRuntime(createBackgroundRuntime())`，再显式安装 `installStatusDispatch(app)` 和对应的 anima-rag 路由。页面先启用 M2、安装 M3 的 `installBackgroundScheduling`，待 Anima 注册后调用 `setStatusPilot('shadow')` 或 `setStatusPilot('active')`。沿用 [M4](PERMISSIONS.md) 的受信任同页前提。服务端消费票据只能约束走专用入口的请求，无法阻止受信任页面代码直接调用旧代理。插件仍有原本的页面权限。此处没有将 Anima 放入 WASM 隔离环境。

回退前停止新触发，必要时调用 `setStatusPilot('disabled')`。在途切回会返回 `false`，待 `inspectStatusPilot().pending` 归零后还要在任务面板核对各标签的回执、费用与已保存状态。`unknown`、`conflict` 和校验失败不自动重发。核对完成再调用 `setStatusPilot('legacy')`，移除服务端派发钩子，按需按 M3 排空。保留聊天和现有回执，无需迁移旧数据。默认关闭和回退均保留分词去重与原 API。未经三仓配套部署验证，不单独启用新代理或发布整组实验。
