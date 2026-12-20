> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# M7　兼容矩阵与上游候选评审

2026-12-17（UTC+8） · [任务清单](../../README.md) · [复现脚本与单仓补丁](review/)

**暂缓整组发布。** 上游前端接本地后端时，前台模型执行 1 次，随后保存被 409 拒绝，回复仅留在当前页面。本地前端接上游后端时，缺少版本头会阻止载入。两端应同步切换。可以单独复核普通分词的并发请求和 Anima 根字段校验。服务入口、后台所有权、权限、代理及跨仓试点继续留在实验区。未提交、推送、发帖、发布，也未调整正式服务或配置。

## U01　公开记录及重叠

23:37 查询公开 GitHub REST 接口，23:47 再以匿名 `git ls-remote` 核对分支。下列状态是本次快照。两个 PR 的文件列表与补丁来自 GitHub `pulls/{number}/files`。完整审查、行评论和普通评论分别查阅。未运行 PR 分支。

| 公开来源 | 已核实的事实 | 对本轮的判断 |
| --- | --- | --- |
| [Ideas #6403](https://github.com/SillyTavern/SillyTavern/discussions/6403) | open，0 评论，更新 12 月 17 日。提出共享计数、任务归属、权限和小实验 | M1 到 M6 的分组仍待反馈。没有证据表明维护者接受了接口或迁移计划 |
| [Issue #6092](https://github.com/SillyTavern/SillyTavern/issues/6092) | open，0 评论，更新 9 月 28 日。请求可等待的最终派发钩子、生成类型和精确计数 | staging 的 `public/scripts/events.js` 仍有 `GENERATE_AFTER_COMBINE_PROMPTS`、`CHAT_COMPLETION_SETTINGS_READY`。未找到所提新事件。计数复用不提供最终载荷或追加预算的保证 |
| [PR #5865](https://github.com/SillyTavern/SillyTavern/pull/5865) | open、draft，头 `c5bb66a0cd6ea0aca1f688e9f8bc6800f6073889`，29 文件，更新 8 月 19 日。`public/script.js` 获取租约，`src/endpoints/chats.js` 用 `leaseWriteGuard` 和版本推进。[成员审查](https://github.com/SillyTavern/SillyTavern/pull/5865#pullrequestreview-4947662192) 要求修改，明确现有规模无法合入，建议先讨论设计再拆小。[作者回复](https://github.com/SillyTavern/SillyTavern/pull/5865#issuecomment-5348563076) 同意拆分。无行评论 | 与文件版本、跨窗口冲突、重启和扩展停用重叠。租约和提交时版本比较需要单独讨论。M3 的任务所有权无法替代连接配置、身份和会话管理 |
| [PR #6122](https://github.com/SillyTavern/SillyTavern/pull/6122) | open、draft，头 `56e227da0334e8ae32ed48b785c97a964a753d0e`，5 文件，更新 10 月 10 日。普通评论、审查与行评论均 0。`public/script.js` 引入 `chatSaveQueue`，群聊、书签、检查点保留不可变快照和确认后的重试 | 与本地同会话排队、分支及重试保护重叠。队列范围与版本协议不同。避免叠加两套保存队列，先复核上游快照和失败传播 |
| [Ideas #6363](https://github.com/SillyTavern/SillyTavern/discussions/6363) | open，0 评论，更新 12 月 15 日。建议显式启用普通单聊断线续生成和找回 | M3/M5 的持久回执、自动补偿和费用核对扩大了讨论范围。不能据讨论推断供应商已实现幂等或上游承诺支持 |

**另有直接重叠**　最新 staging 的 `st-context.js` 已提供 `customProviders` 和 `providerRequests`，`extensions.js` 在生命周期钩子中暂停或恢复自定义提供商。上游提供商注册从调用栈取得扩展身份。本地 M2 的同页 `owner` 参数只用于清理，M4 的强制隔离只适用于指定可信边界。整文件替换会丢掉上游能力。本轮用增量补丁保留这些入口。未测试实际提供商网络调用。[主仓 #6389](https://github.com/SillyTavern/SillyTavern/pull/6389) 与 [Anima #5](https://github.com/Ellinav/Anima-Memory-System/pull/5) 本次查询均 open，无普通评论。前者只处理文件头检查竞态，后者的 Zod 导出兼容与本轮的根字段写回分别验证。

可用以下只读命令刷新状态。脚本所用版本固定，若分支已推进须另存新基线重新评审。公开响应没有随报告保存。

```bash
(
  d=$(mktemp -d)
  cd "$d" || exit 1
  export HOME="$d" GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1
  for repo in SillyTavern/SillyTavern Ellinav/Anima-Memory-System Ellinav/anima-rag; do
    timeout 15 git -c credential.helper= ls-remote "https://github.com/$repo.git" refs/heads/{staging,release,main}
  done
  base=https://api.github.com/repos/SillyTavern/SillyTavern
  for route in discussions/{6403,6363}{,/comments} issues/6092{,/comments} pulls/{5865,6122}{,/reviews,/comments,/files} issues/{5865,6122}/comments; do
    curl -qfsS --max-time 15 "$base/$route?per_page=100" -o "${route//\//-}.json"
  done
)
```

## U02　基线与独立复现

| 仓 | 本次核实的公开提交 | 工作树与证据边界 |
| --- | --- | --- |
| [SillyTavern staging](https://github.com/SillyTavern/SillyTavern/tree/be16bf95873e6c803606454ec9d2037d3746f9a6) | `be16bf95873e6c803606454ec9d2037d3746f9a6`。公开 release 为 `210c84f12f8e44d4df1fda517a4f4135da458093` | 本地 release `b51bb5c568488fff5201bad79ac3954ba901c6a8` 有未提交版本协议、分词去重和后台模块。M7 独立候选与矩阵旧端都取 staging。D02 的 `2dd24ca...` 未充当最新基线 |
| [Anima-Memory-System main](https://github.com/Ellinav/Anima-Memory-System/tree/d92dfc4dc741386962091ac149a7ed4b4b04e95d) | `d92dfc4dc741386962091ac149a7ed4b4b04e95d` | 本地 main 同提交，工作树另有 `index.js`、`status_logic.js`、`status_pilot.js`、`api.js` 和 `status_zod.js` 等差异。单仓测试使用上游工具函数与内置 Zod |
| [anima-rag main](https://github.com/Ellinav/anima-rag/tree/4ee45d16f3a40a65903cde9d75cbdb79d9e6ae48) | `4ee45d16f3a40a65903cde9d75cbdb79d9e6ae48` | 本地 main `33db253060610062604a107bd8980cff1623bdc7` 另有本地代理、BM25、记忆和索引同步。只在 M5 回归用工作树，在独立代理探针用公开 main |

本轮工作树 SHA-256 前缀依次为 `public/script.js` `4b727a02f9e6`、`src/endpoints/chats.js` `deeb14994e37`、`src/background-generation.js` `f1d785a80d43`、`public/scripts/background-generation.js` `c41d7dcb3eca`、`extension-services.js` `14195172d509`、本地 `tokenizers.js` `a0e2b5326af9`、Anima `status_pilot.js` `2dcf4431fe75`、`status_zod.js` `efac304dd1f4`、anima-rag `index.js` `b2541241e483`。旧扩展处理函数的仓库版本和差异沿用 [S04 基线](SERVICES.md)。全程未加载、复制或统计 ST-Memory-Context。

### 可单仓复核的两个局部候选

**SillyTavern 固定分词器**　[补丁](review/tokenizers.patch) 只改 `public/scripts/tokenizers.js`，增加 29 行删除 6 行。[独立测试](review/tokenizers.mjs) 用 acorn 抽取实际计数、哈希和请求函数，AJAX 替身调用真实 `cl100k_base`。同一缓存桶、固定分词器、padding、键和原文一致才复用在途 Promise。静态请求失败时释放在途记录并拒绝等待者，随后可以重试。没有修改本地已有的去重、持久缓存格式、OpenAI 分支或扩展 API。

- 20 个等价调用，预热 2 次、采样 20 轮。基线、候选、撤回后的编码次数依次为 **20、1、20**，p50/p95 为 **6.698/9.489、0.748/0.873、5.858/6.827 ms**。热缓存没有新增编码。改变文本、padding 或重置缓存时 4 次调用均独立。
- 上游等价请求未共享，模拟 AJAX 错误后 250 ms 内两个调用均未结算，3 项中 2 项失败。候选 3/3 通过，逆向应用后复现相同 2 项失败。错误现在会拒绝 Promise，需复查调用方异常处理、真实 AJAX 失败、持久缓存哈希碰撞和模型动态选择。现有工作树不可再叠加本补丁。只建议主助手从上述 staging 单独核验。

**Anima 根字段修正**　[补丁](review/root-fields.patch) 只在 `scripts/status_zod.js` 增加 5 行，使用原文件 CRLF。[独立测试](review/status.mjs) 用真实 `scripts/utils.js` 的 `createRenderContext` 和 `lib/zod.min.js`，模拟设置读取和合成角色名称，使用本机 Lodash。顶层浅拷贝修正后只写回已有字段，保留 `_user`、`_char`。

- 原始 main 在两种导出方式下均未把根字段 150 限制为 100。单加 5 行修正时，全局 `window.z` 的根字段、嵌套上限、数字字符串、非法数字、原对象不变和别名测试通过。仅提供内置 `window.Zod.z` 时仍失败。再应用 #5 头 `b6374785b1bacf2da3d0eeb3098d3e4a3433dd18` 中单文件别名兼容改动后 3/3 通过。保留 #5 撤回这 5 行，两项功能测试再次失败。
- 每轮校验 100 次，用全局别名，2 轮预热、20 轮测量。原始 main、只修根字段、再加 #5 的 p50/p95 为 0.802/1.873、0.873/1.947、0.857/2.075 ms。功能修正优先，未显示性能收益。可作为 #5 后续补丁，不依赖试点、服务或索引。上游若改动渲染上下文的引用方式，应重跑测试再决定是否保留。

### 其余提案的边界

| 评审对象 | 独立证据、依赖与决策 |
| --- | --- |
| M2 主仓公共 API | [增量补丁](review/services.patch) 在 staging 的 `public/scripts/extensions.js` 和 `st-context.js` 增加 30 行，另需 `public/scripts/extension-services.js`。上游原样、默认关闭、启用、同页回退四次模型正文均相同，141 B。7 个服务用例和 1 个 Chrome 用例通过，撤回补丁后两个宿主文件与原版 `cmp` 相同。上游已有的提供商生命周期保留。Chrome 夹具模拟非目标依赖并运行三个扩展的选定函数。没有已确认的上游缺陷或性能收益，先讨论服务注册身份、版本和停用契约，不独立发布 API |
| M3 主仓双端调度 | `public/scripts/background-generation.js`、`src/background-*.js`、聊天版本及保存路径相互依赖。staging 没有这套回执，四格矩阵显示混合部署不可直接使用。与 #5865、#6122 协调后再拆分。暂停新认领，排空模型和租约再关闭，保留回执 |
| M4 权限 | `permission-host.mjs` 和 `permission-panel.*` 为实验宿主。同页扩展可直接使用旧接口，不能靠 `owner` 强制授权。无持久预算和通用隔离部署，关闭试验前撤销授权并核对在途费用 |
| M5 Anima 及 anima-rag | [独立代理测试](review/proxy.mjs) 在公开 main 执行真实 `init`。`/proxy/status` 返回 404，模型 0 次。单独调用 `/proxy/forward` 返回 200，模型 1 次。新代理依赖宿主消费票据和前端 `status_pilot.js`、`api.js`，不得在错误后自动改走旧代理。三仓不能作为单一补丁交付。总结与索引仍走原来的修复流程 |
| M6 原生依赖 | [计算对照](COMPUTE.md) 表明 Node-API 和 WASM 的宿主转换成本抵消了解析收益，Worker 占用更多内存。主仓不引入编译器或新二进制。仅本地 `range` 路径具有该校验契约，未把实验时延标作 staging 性能。纯 JS 扫描的 p95 未改善，暂无上游候选 |

## U03　兼容矩阵、断线与回退

[矩阵测试](review/compat.mjs) 中的旧端取上述公开 staging，新端取本地工作树。两份 `public/script.js` 分别由 acorn 提取实际 `getChat`、`saveChat`、`sendGenerationRequest` 及相关函数，执行于独立标签作用域。两个后端分别使用原版和本地 `src/endpoints/chats.js` Express 路由。新端加载真实后台包装器。输入为相同合成问句和草稿，测试手动组装后台标头，固定回环模拟模型。旧版回退读分别调用原版 `/get`，逐条核对 JSONL。

| 前端 / 后端 | 能力与写入 | 模型、回执、草稿与回退 |
| --- | --- | --- |
| staging / staging | 无版本及增量头，读取、前台生成、全量保存均 200 | 调用 1 次，无后台路由，状态查询 404。原版重读 2 条消息，输入草稿保留 |
| staging / 本地 | 后端发出版本及 `splice-v1`，旧客户端忽略，前台生成 200，随后保存 409 | 调用 1 次，无后台任务，回复仍在旧页内存。原版重读仅 1 条问句，草稿未丢。**不可无保护滚动部署** |
| 本地 / staging | 读取 HTTP 200 但缺少版本头，`getChat` 报 `Missing chat version`，`saveChat` 返回 false，无写请求 | 本用例未载入会话便停止，模型 0 次，状态路由 404。原版重读 1 条，草稿保留。未断言绕过载入步骤直接调用生成接口也会被拒 |
| 本地 / 本地 | 使用版本、增量能力和 v1 任务。另一标签争用同任务 409，过期写回 409。运行中禁止回退 | 模型 1 次。客户端在模型已收到后中断，`running → saved`，重连保护未发送草稿并核对导出内容。排空后关闭，重发 v1 得 503，回执仍为 `saved`，新旧读者均读到 2 条消息 |

**故障复测**　以上四组和三个附加用例共 7/7 通过。旧前端分别连接两个后端，在前台模型已收到请求时中止连接，再次打开仅见原问题。各组模型 1 次，未自动重发，没有可恢复的后台回执。针对“先生成、后拒存”，在测试应用增加可选维护窗口检查，仅在专用 `/generate` 上要求带版本的 v1 请求。旧标签和过期版本均 409，调用累计仍为 0 次。有效版本进入原归属校验，模型 1 次，`detach` 后保存，排空回退后原版仍可读。**该检查仅覆盖实验入口**，会挡住普通前台请求。没有修改生产代理，也未覆盖其他模型路由。部署前仍需暂停发送、保留编辑并同步刷新两端。

### 开关回归与证据索引

| 编号 | 本轮可复查结果 |
| --- | --- |
| [M0](BASELINE.md)、[M1](RESULTS.md) | 保留既有计数去重。重跑分词作用域和 Chrome 双标签，独立取消实验未接入正式入口 |
| [M2 S01–S04](SERVICES.md) | staging 上重新验证懒激活、撤销、启停、卸载、异常及旧钩子顺序，见前述 8 项 |
| [M3 Q01–Q05](SCHEDULING.md) | 两账号、排队取消、并发、重启、回执和排空。模型挂起时另一次 Save 4.65 ms。Chrome 双标签 SSE 峰值 1 连接，更新 7.9 ms、断线重连 1007.3 ms、漏通知后 15004.7 ms 补查，轮询首次更新 14879.2 ms。单次回环样本 |
| [M4 P01–P04](PERMISSIONS.md) | 两个合成账号安装、拒绝、升级、撤销、停用及在途拒绝。Linux 命名空间启用后文件、环境和网络探针均不能访问目标。传统扩展仍受信任 |
| [M5 A01–A04](ANIMA.md) | 17 项 Chrome 联动。legacy、shadow、active 和 dual 各 1 次模型与写回。停用或缺入口为 0 次。代理重放 2 POST、1 次模型、0 次写入，回执未知。在途停用丢弃迟到写入。恢复仅写入一次。回退两轮不同输入各一次，另核总结和双索引单侧修复 |
| [M6 R01–R03](COMPUTE.md) | 本轮在无二进制副本检查模块移除、Worker 退出和重读，ABI 用例跳过。两种 Rust 产物的 ABI 与浏览器实测见 M6 的 14/14，未混入本轮计数 |

### 第二轮开关复验

2026-12-17，主仓 `b51bb5c56848` 工作树，旧端仍取本地 Git 对象 `be16bf95873e`。本轮只复核 M3 Q01、Q02 修复和关联开关，沿用首轮上游快照。`public/scripts/util/runtime-scheduler.js` 现在显式区分成功、失败、取消。隔离运行 `node --test experiments/runtime/scheduler.test.mjs`，修复前 12 通过、14 失败。`throw false` 和排队 `abort(null)` 都使写入、模拟收费各执行 1 次，后者读取根本没有启动。修复后 26/26，两例均拒绝，两类副作用各 0 次。正常返回假值仍各执行 1 次。多级传播、可选降级与队列释放见 [Q01、Q02 对照](SCHEDULING.md#第二轮-q01q02-假值结算)。

在主仓根目录运行 `bash experiments/runtime/review/switches.sh`（87 项，86 通过、0 失败、1 项无 Rust 二进制跳过 ABI，20.33 秒）和 `bash experiments/runtime/review/matrix.sh`（7/7，1.17 秒）。脚本各自创建隔离副本。与 [M3 联跑](SCHEDULING.md#复现) 的 154/154 有重叠。

| 实际入口 | 复核到的副作用和回执 |
| --- | --- |
| M3 `runtime-jobs.test.mjs` | 暂停时新 v1 生成与认领均为 503。有在途模型或插件租约时回退均失败。租约完成后回退成功，生成和插件仍为 `done`，新旧入口切换后旧请求 200，模型仅新增 1 次 |
| M4 `permission-browser.test.mjs`、`permission.test.mjs` | Chrome 两账号完成安装、升级拒绝、授权、撤销和停用。逐项拒绝七类权限时新增网络请求、写入、完成回执均为 0。撤销或停用时，排队写入和在途模型各返回 403，模型已收到 1 次，落盘 0 次，保留 `rejected`、`discarded` 和 1 点占用。强制约束仅覆盖受控宿主和固定组件，同页扩展仍受信任 |
| M5 `anima-browser.test.mjs` | 17 项 Chrome 通过。`legacy`、`shadow`、`active`、双标签、断线恢复每例模型和状态写入各 1 次，均为 `done`。缺入口、停用、倒计时取消均 0 请求、0 写入。重放时 2 POST、1 次模型、0 写入，在途停用时 1 次模型、0 写入，均为 `unknown`。回退两轮分别走 `/status`、`/forward`，总共 2 次模型、2 次写入 |
| M7 `review/compat.mjs` | 按旧旧、旧新、新旧、新新顺序，模型调用为 1、1、0、1，重读消息数为 2、1、1、2。新新断线后 `saved`，回退再发 v1 为 503，旧读者仍能读到回复。旧页连两种后端时前台断线均只留问题，没有自动重发。旧新在线仍可能模型已执行、保存 409，维护窗口保护只在专用测试入口生效 |

回退时暂停发送并保留草稿，撤销 M4 授权，停止 Anima 新触发并等 `pending` 归零。核对跨标签回执和用量，`unknown` 不自动重发。切回 `setStatusPilot('legacy')`，按 [M3 回退演练](SCHEDULING.md#回退演练) 暂停认领、排空模型和租约，保留 JSONL 与回执，前后端同步切换。实验仍默认关闭。仅用回环模型和合成数据，未验证真实计费、生产代理、多进程或其他操作系统，未改变混合部署结论。

### 第三轮开关复验

2026-12-18，主仓 `b51bb5c56848` 工作树，旧端仍用本地 staging 对象 `be16bf95873e`。`public/scripts/util/runtime-scheduler.js` 为提交前取消和队列满的任务登记归属。[Q01、Q02 对照](SCHEDULING.md#第三轮-q01q02-入队前拒绝)在隔离副本执行 `node --test experiments/runtime/scheduler.test.mjs`，从 26 通过、6 失败变为 32/32。此前三个消费者都报 `INVALID_DEPENDENCY`，只处理消费者的四个严格子进程均以 1 退出。现在必需链保留 `QUEUE_FULL` 原对象或 `null`，生产读取、写入、模拟收费各 0 次，可选回调各降级 1 次，子进程均以 0 退出。跨账号及外部 Promise 仍拒绝。

[M3 联跑](SCHEDULING.md#复现)通过 160/160。主仓根目录运行 `bash experiments/runtime/review/switches.sh`，93 项中 92 通过，纯 JS 副本跳过 1 项 Rust ABI，21.41 秒。`bash experiments/runtime/review/matrix.sh` 通过 7/7，0.41 秒。各脚本独立创建临时副本，覆盖有重叠。以下为修复后的实际回归，没有将两类入队故障逐一注入插件或 HTTP 接口。

| 用例文件 | 副作用与回执 |
| --- | --- |
| M3 `runtime-jobs.test.mjs` | 暂停后新 v1 请求与认领均 503。有在途模型或插件租约时禁止回退。排空后生成和插件回执仍为 `done`，旧入口 200，仅新增 1 次模型请求 |
| M4 `permission-browser.test.mjs`、`permission.test.mjs` | 两账号完成授权、拒绝升级、撤销及停用。逐项拒绝七类权限时新增网络调用、写入和回执均为 0。完整授权后各有 1 次 `/ping`、1 次 `/model`、3 次写入。在途撤销或停用时排队写入与模型操作均返回 403，模型已收到 1 次，写入 0 次，保留 `rejected`、`discarded` 和 1 点费用占用。强制限制只覆盖受控宿主及固定组件，同页扩展仍受信任 |
| M5 `anima-browser.test.mjs` | Chrome 17 项通过。`legacy`、`shadow`、`active`、双标签及断线恢复每例模型和状态写回各 1 次，回执 `done`。缺入口、停用、倒计时取消均 0 请求、0 写入。代理重放 2 POST、1 次模型，在途停用 1 次模型，两者均 0 写入、`unknown`。回退的两轮输入依次走 `/status` 和 `/forward`，共 2 次模型、2 次写入 |
| M7 `review/compat.mjs` | 旧旧、旧新、新旧、新新的模型次数依次为 1、1、0、1，旧端重读消息数为 2、1、1、2。新新断线后回执 `saved`，回退再发 v1 得 503，仍可读回回复。旧页前台断线在两种后端均只留下问题，未自动重发。旧新在线仍可先执行模型再保存 409。维护窗口测试入口拒绝无版本和过期请求，模型调用 0 次 |

保持默认关闭。回退前暂停发送、保留草稿，撤销授权并停止 Anima 新触发，等待 `pending` 归零，核对在途费用和回执，`unknown` 不自动重发。切回 `setStatusPilot('legacy')`，按 [M3 回退演练](SCHEDULING.md#回退演练)暂停认领并排空，保留 JSONL 和回执，同步切换两端。仅测 Linux、合成数据、回环模型和临时浏览器目录。未验证生产代理、真实计费、跨进程共享存储或其他系统。维护窗口检查仅在专用测试路由生效，仍暂缓混合部署。

### 本地复现及交付清单

Linux x86_64，Node 26.15.0，Chrome 159.0.8154.107。主仓根目录执行，需上述 Git 对象、本机已装模块、Chrome 和 Linux `bwrap`。四个脚本各自新建源文件副本、独立 HOME、临时目录及空配置。浏览器用临时资料目录。仅合成账号和回环随机端口。只读 Git 归档，没有切换任何仓库的分支。候选脚本会检查预期失败数，预期红灯表示已复现原问题。

```bash
bash experiments/runtime/review/candidates.sh
bash experiments/runtime/review/services.sh
bash experiments/runtime/review/matrix.sh
bash experiments/runtime/review/switches.sh
```

- 首轮第一组分词修复后 3/3、Anima 叠加 #5 后 3/3、上游代理探针 1/1。第二组 8/8。第三组 7/7。第四组 65 项，64 通过、1 跳过、0 失败，用时 21.09 秒。各轮部分覆盖重叠，不累加成唯一用例数。
- 供主助手核验的单仓材料只取 `tokenizers.patch` 配 `tokenizers.mjs` 或 `root-fields.patch` 配 `status.mjs`。后者测试设置替身由 `candidates.sh` 生成。`services.patch` 仅用于本地评审，另依赖服务模块。脚本、矩阵、原始响应、日志、临时配置、用户目录、浏览器资料、二进制以及跨仓实验不放入对外候选。真实聊天、角色卡、记忆、凭据和正式服务均未访问。
- 未运行完整酒馆 UI 初始化、全部提供商、生产反代、跨进程共享存储、真实移动网络或真实计费。矩阵的输入框、登录、压缩和界面效果由替身提供。Chrome 行为覆盖独立列出的实际模块。遇到失联先检查收费和回执，再保存草稿副本。禁止自动把结果未知的任务交给另一个执行方。切回旧后端前须核对所有在途记录，原版可读取 JSONL，但不会处理新回执。
