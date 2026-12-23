# 运行时错误接入契约

从聊天菜单打开「任务管理」→「本页错误（最近 32 条）」，按提示中的 `#E…` 找记录。数字只在当前页面有效。`#xxxxxxxx-xxx` 是另一个编号，对应「服务器请求诊断」。没有响应不猜编号；本页历史不上传、不写入设置、聊天或存储，刷新页面、开始加载或切换聊天、切换账户时清空。面板关闭或自动查询停止时同样适用。任务接口拒绝授权时清除旧任务、请求诊断、错误详情和排队中的总线通知，只展示当次拒绝，手动重查成功后才重新接收总线通知。最近 5 秒内同组件、阶段、原因、结果、本地及上游 HTTP 和请求编号合并，保留编号并累加次数。不同服务器请求不合并。

## 宿主

`reportRuntimeError({ component, stage, reason, outcome, response?, vertex?, chatCompletion?, error? })` 返回冻结的 `{ id, text, detail, suggestion, time, count, component, stage, reason, outcome, status?, upstreamStatus?, requestId?, vertex, action?, retries?, pauses? }` 或 `undefined`。显示 `item?.text`，不用响应体、异常文本、服务名等做补充。最靠近失败的分支报告；若外层必须处理相同异常，可传同一对象 `error`，只按身份复用历史中的原记录，不读取或改写异常。不要用同一个异常对象代表独立操作。不同并发操作不按全局“最后一次错误”关联。原本要抛出的异常仍原样抛出。记录与通知不能成为业务成功的条件。

- `component`：`service hosting background tasks save generation plugin`。
- `stage`：`check load register activate claim start dispatch provider response validate save worldbook recover list cancel review status summary retrieval commit`。选择已到达的阶段。
- `reason`：`missing disabled denied revoked version conflict limit restart cycle activation timeout network http format empty invalid storage unknown failed`。`restart` 仅宿主服务启动次数达上限。不能按 message 猜测。映射和完整中文提示见 `public/scripts/runtime-errors.js` 的固定表。
- `outcome`：`not_sent` 确定没派发，`rejected` 明确拒绝，`failed` 确定失败，`unknown` 可能已派发或已写入，需核对用量与回执。HTTP 失败不等于上游没收费。等待、正常取消、停用等不是故障；不能用报告触发清理、重复派发或更改重试策略。
- `response`：实际 Fetch Response。提取 HTTP 数值和同源 `X-ST-Request-Id`（固定 8+3 位小写十六进制）；另见下文 Vertex AI 的受限响应头。不读正文，不展示或保存原始头。服务分类来自宿主构造的 ServiceError 原始码白名单，区分等待、拒绝、撤销，同时保持原 `DENIED` 对外签名。

宿主异步操作在开始时用 `const ownsScope = captureRuntimeScope()` 记录本次诊断归属。切换聊天、账户或授权失效会令旧操作的 `ownsScope()` 永久为假。迟到的响应不得向新作用域报告错误、发布任务面板事件或发送通知；仍由原写入者处理回执、更新原会话保存屏障并释放锁。归属检查不是业务派发或重试凭证。

## 短提示、建议与处置

`text` 用于提示和原有下载入口，例如「状态接口 等待超时，可能已计费，勿重复提交。#E4」。`detail` 用于面板历史，保留组件、阶段、本地和上游 HTTP、服务器请求号、原因、核对方法和结果，另列策略建议 `suggestion`。面板另呈现 `time`、`count`。只有本次查询的所有者才能记录实际处置。普通报告、同名阶段、历史快照、异常、总线编号都不能触发或授权请求。保存、删除、任务处置结果未确认用 `unconfirmed`；不要据此推断收费。所有模型、写入、取消、核对、恢复和未知操作均不自动重发。

### 任务列表（内部调用契约）

1. 面板只在真正请求 `list` 时调用 `const { result, confirm, error, plan } = await requestTaskList(target, getRequestHeaders, signal, bus, priorPlan)`。首次不传 `priorPlan`。取消或计划无效返回 `{}`。直连与内置 `pageBus.api` 都由 `fetchTaskList` 发起固定的列表读取；私有信号只在调用期间关联本次传输，不从插件、总线载荷或公开诊断入口接收动作证据。总线仍用自己的信号取消与超时，通过调用号保留原始诊断。普通 `reportTaskFailure` 不返回计划；无计划的错误只显示诊断，不调度。
2. 仅网络异常、请求自身超时和同源列表 HTTP 408/429/500/502/503/504/524 可按 10、20、40 秒重查，耗尽即停。有效 `Retry-After` 秒数或未来 GMT HTTP 日期是等待下限；无效或过期沿用退避，超过浏览器计时上限不安排。`plan.retain` 只允许在同页、同会话暂留上次结果，必须标旧并阻断操作；授权失效或切换会话清空。
3. `plan.item.text` 不宣称已调度。有 `plan.delayMs` 才用 `plan.schedule(clock, refreshListOnly)?.text`（例如「任务列表 连接异常，10 秒后重查。#E5」）。只传同一模块 `subscribeBackgroundPolling` 返回的原始活动时钟和只读回调。时钟实例冻结，调度入口按私有身份校验；复制品、失效或隐藏时钟、空回调均不能确认调度。返回 `undefined` 时显示原提示，不宣布重查；放弃时调用 `plan.stop()`，不要另开定时器。隐藏等待时 `plan.pause()`，恢复后再次 `schedule`，依单调时钟计算剩余等待，不接受外部指定的延迟。重查回调确认当前视图仍有效后，用相同页、请求头函数、总线和新的请求信号把原计划作为 `priorPlan` 传给 `requestTaskList`；共享时钟实际唤醒回调后才可消费一次，单纯经过等待时间无效。只有真实发起读取才计数，失败用新计划。计划没有派发方法。
4. 关闭、切换、手动刷新或放弃等待时先 `plan.stop()` 并取消进行中的请求，原计划不可再用。仅当重查获得本机列表接口的有效数据、面板仍是同一视图并完成渲染后，调用返回的 `confirm?.()`；网络联通、可见、停止或取消都不能标记恢复。冻结快照原位更新 `action`、`retries` 和 `pauses`，不复活已淘汰记录。不同有处置权的读取不合并；普通记录仍按原窗口合并，Vertex 与其他请求分开。

## 同页插件

```js
const text = SillyTavern.getContext().runtimeErrors?.report({
    stage: 'status', reason: 'http', outcome: 'unknown', response,
});
```

桥只返回安全文字或 `undefined`，不弹窗。旧宿主上使用固定安全提示；不要回退到异常或模型文本。桥固定来源为「插件报告」，不接受插件自报组件、编号、HTTP 数值、显示文字、异常或历史访问；只从真实同源响应取元数据。插件自己选择的枚举并非宿主判断，不应用来驱动计费、回执或恢复。同页 JS 不是安全沙箱。服务中心和托管启动沿用原有模式、授权和等待上限；不能确认注册失败的细因时只标登记失败，不把等待视为拒绝。

## 后台回执、聊天保存与辅助请求

- `response` 也可传同源**原生 XMLHttpRequest**，不要传 jqXHR、拼装的对象、正文、错误对象或自行复制的头。宿主通过浏览器原型读取状态码、同源性和白名单请求编号。Anima 的 `trace` 只在当前异步操作内短暂引用 XHR，不进 AJAX 请求体、聊天、设置、事件或历史。`apiEvidence(error)` 按异常身份取 API 本地分支记录的原因与状态，不以异常文本识别错误。原来提供给程序调用者的异常仍可能包含接口细节，不能直接展示或写入诊断。
- `reason` 增加 `key`（缺少密钥）、`key_format`、`address`（非法字符）、`dependency`（校验库缺失）、`helper`（助手等待超时）、`library`（本地库加载失败）、`worldbook`（已写入、世界书同步未确认）。`http` 遇到实际 404、429、524 分别提示核对地址、配额与频率、网关上游超时。它们本身不是计费回执。`unconfirmed` 用于保存、取消、人工核对和恢复等未确认的操作，不据此声称模型已收费。
- 托管操作在 `handler.run(effect)` 中可选调用 `effect.diagnose({ reason, response })`。仅当前状态和总结调用接受此提示，宿主按已知操作绑定阶段，按 `startRequested` 判断是否可能计费；不信任插件自报的文字、阶段、ID 或派发结论。同步返回 `true` 表示由宿主显示，插件不要再弹一次。恢复时同名回调只接收原因，绑定到本次手动恢复；不会提供派发票。旧宿主或未托管请求走 `runtimeErrors?.report`；无桥则使用固定本地文案。两个入口都不能作为授权或业务成功的依据。
- `claim` 的 busy、保存前短暂 stale、等待授权、倒计时取消和无需更新不报错；已确认冲突、配置回调异常、无效回执与 HTTP 失败分别报告。只在收到有效 reserved/token 后继续；请求 start 之后若确认丢失，原流程仍走 unknown，不改为 skip/release，不自动调用模型。用户应在任务管理核对回执与用量，只有原目标、版本、期限和校验均允许时才手动恢复。恢复只写本地结果，不请求模型。重复监听或同一异常不应覆盖本次的具体原因。
- 任务查询经 `st.server.tasks` 总线时，总线仍对调用方抛 `HANDLER_FAILED`，页面用总线内部调用号关联最初的 HTTP 诊断，最多保留 32 个编号。聊天保存使用现有写前拒绝白名单，409 仍提供下载本地副本的入口；未确认写入仍受保存屏障保护。当前服务器请求诊断只覆盖部分生成和代理路由，保存、任务、回执通常没有请求号；不补造编号。
- 单聊和群聊保存的守卫检查失败由本次请求的 `onGuardFailure` 接管，记录 `save/check/not_sent`（本次写入未发送），只使用检查给出的 `network`、`protocol`、`maintenance` 或 `unknown`。维护期间成功且协议相符的检查仍允许保存。守卫对直接调用者保留本地 409 兼容响应，不把它当作写入回执。未接管提示时仍用守卫提示。只有实际写入的 HTTP 409 才显示该状态码。单聊原有写入屏障和 JSONL 下载入口保留；未确认的历史写入不会被检查结果清除。
- 保存观察期限仍为 30 秒。等待锁、压缩或写前检查超时为 `save/check/timeout/not_sent`，实际提交后超时为 `save/save/timeout/unconfirmed`，两者都保留原始异常；只有原写入者能处理迟到回执并释放锁，观察者不重发、不重复通知。上次结果未知而阻止新写入用 `save/check/save_unknown/not_sent`；生成派发前因等待超时或保存未确认而拒绝时用 `generation/check` 的 `save_wait` 或 `save_unknown`，不推断计费。
- 保存通知按本次保存去重。已有可下载的 JSONL 提示时，外层生成停止但不再弹通用错误；否则，生成前保存遭拒时由 `Generate` 在同一编号的提示中说明未请求模型并提供原输入下载。回复保存失败时可从结果下载提示查看具体诊断。通知层同步异常不改变保存结果、原失败对象和写入锁的释放时机。
- 状态校准单独使用 `stage: 'calibration'`。执行按钮每次创建一个独立的可写 `trace`，传给 `executeGCProcess(trace)`；原有无参调用仍可用。组装提示词时为 `not_sent`，空提示词为 `prompt`。进入原有 `llm` 请求后按 `unknown` 处理（API 已确认的本地配置错误除外），将原生响应交给桥；空回复和无法解析的回复分别为 `empty` 和 `format`。不要为诊断改变代理的 `purpose`、补发请求或复用上次点击的响应。应用校准是另一项本地操作，输入无效为 `invalid`，写入抛错或明确返回 false 为 `storage/unconfirmed`，不沿用模型请求的计费提示。状态宏渲染失败在原位置显示固定文字，不在每次渲染时增加历史或弹窗。

## 主生成与向量数据库

- `Generate` 为本次非流式文本请求保存 `onResponse` 证据。Kobold、Text Completion、NovelAI 在解析 JSON 前交出原生响应；失败仍按原方式抛出 JSON 或解析异常，不能将异常当作响应、保存回执或可展示的文案。HTTP 非成功为 `generation/response/http`；成功状态下的解析异常为 `format`，业务失败为 `failed`。HTTP 429 提示核对配额和频率，不证明没有计费。提示保留下载本次输入的入口。独立调用 `sendGenerationRequest` 不会自动弹出这条主聊天提示。
- Kobold 非流式 `/generate` 在收到上游响应时记录 `upstream` 状态与耗时。仅把上游 HTTP 429 作为本地 429 返回；其他上游 HTTP 失败仍按原接口返回 400（包括 401），5xx 保留未知结果标记。响应中的原有 `error.message` 仅供兼容程序调用，不用于分类、展示或诊断。任务管理可按同一个请求号核对本地和上游状态。
- 请求保护器原有的维护、协议、重放与未确认分支仍然生效。只有本次请求的所有者在 `onGuardFailure` 同步返回 `true` 才接管提示。模型 POST 前的保护检查失败标 `check/not_sent`；既有维护、版本拒绝分别使用 `maintenance`、`protocol`。已进入派发而未收到响应时按 `dispatch/unknown` 处理，不按异常文本判断。无证据时不补状态码、编号或拒绝结论。保存等待、版本冲突等本地拒绝按对象身份保留原有固定提示；取消不记失败。Text Completion、NovelAI 和 Kobold 的流式握手失败也交给本次生成处理；已建立的这三类流在错误帧或中断时按本次响应报告给流处理器，不从帧内推断 HTTP。Horde 不承诺提供内部状态码。
- 向量库列表、写入、导入使用插件阶段 `database`，集合、单条和批量删除使用 `deletion`。只把本次原生 XHR 交给桥，不读 `responseText`、`statusText` 或任意异常文字生成提示。列表失败不推断计费，删除 `unconfirmed` 请核对数据库，可能调用模型的写入用 `unknown`。旧宿主没有桥时只显示固定操作、原因与核对提示，无可靠编号不展示编号。上层用 `reportDatabaseFailure` 按异常身份避免重复弹窗；不把捕获的错误再拼接到提示上。`/query` 的原有不可重试和取消语义不变。

## 已确认失败的上游原因

- 托管 Anima 自动状态仅在同源 `/api/plugins/anima-rag/proxy/status` 的失败响应上核对上游状态与规范投影，仍返回固定失败正文。未托管的转发、旧版插件及无证据的本地失败不由此推断原因。

- 主生成在本次 HTTP 失败、显式业务错误或 SSE 错误事件上调用 `public/scripts/util/provider-reason.js` 的 `providerReason(value)`。只识别固定字段、完整的中英文短句、业务码及已知模板（如无可用渠道，丢弃模型名、分组及供应商请求号）；只返回冻结的 `{ message?, code?, explanation }` 或 `undefined`。不搜索任意文本，不解析异常，不从 HTTP 数字推断业务码。成功回复、工具参数和普通消息不走这个分支。状态、计费、重试、授权和保存仍由原流程决定。
- 生成代理兼容旧响应体及状态映射。`X-ST-Provider-Status` 是本次失败的上游 HTTP（含明确业务失败的 2xx）或 `local`（本地异常）。`X-ST-Provider-Error` 仅为 `encodeURIComponent(JSON.stringify({ message, code }))` 的白名单投影，无原始包；同源原生响应到达页面后再次校验。同源接口的错误正文和 HTTP 状态短语本身不能证明上游来源；没有证据头时不使用本地包装中的文字。仅旧版 Vertex 代理附带有效专用状态头时可识别原样转发的错误正文。已建立的流只在显式错误帧或适配器原有的错误分支提取原因。没有上游码时不补造。失败正文按实际字节最多读取 16 KiB，读取预算 500 毫秒；取消、超限、超时或截断丢弃片段。读取前单独保存上游 HTTP 和有效等待值；正文读取失败不抹去这两项。已解析的显式错误也按序列化后 16 KiB 的上限过滤。正常响应没有新增读取和超时。旧接口仍可能返回不适合展示的程序错误。
- 短提示示例：「上游：余额不足。勿重复提交。#E3」。详情保留本地和上游 HTTP、请求号、业务码、中文解释、有效的 429 `Retry-After` 秒数及原有用量核对提醒。不同短句、码或等待值不合并。没有可核实的原因时沿用本地诊断并在详情标明缺失。`runtimeErrors.report` 不接收自报原因文字、错误对象或请求头。

## Chat Completion 专用请求（包括 Vertex AI）

- `sendOpenAIRequest` 按本次请求的 `chat_completion_source` 识别 Vertex AI。`generation/response` 的 `HTTP n` 是浏览器收到的本地状态，包括 200。仅宿主 Vertex 请求（`vertex: true`）的同源原生 Fetch 错误响应接受 `X-SillyTavern-Vertex-Status` 的单个三位 400–599 值，另记 `upstreamStatus`，显示 `Vertex AI HTTP n`。代理会把上游 401 映射为本地 400；不能反推。上游响应体即使含有同名维护或版本码也不据此认定本地拒绝。正文、异常、插件自报字段和 SSE 数据都不是上游状态证据。
- 没有安全上游原因时，只显示已知状态，并在详情注明未取得可核实的上游原因，不从 429 断言限流或配额不足。`Retry-After` 只显示非负安全整数秒或未来标准 GMT HTTP 日期换算的向上取整秒数；无效、过期或缺失不推测等待时间。没有倒计时、重发或新增取消。HTTP 失败、200 显式错误对象、流错误或解析失败都不是未计费证明。
- 派发前保护器检查失败是 `check/not_sent`；保护器识别的维护、协议拒绝仍为 `rejected`，重放、未确认和派发后断网保持 `unknown`。本地保存拒绝、目标变化和取消保留原处理。主聊天由本轮 `Generate` 或流处理器显示一次；直接调用和连接测试各自显示，不把原始异常拼进提示。异常仍可传给程序调用者，尤其解析异常可能包含正文，不能直接展示。`readEventSource` 可在终止前交出白名单原因，终止、工具完整性规则不变；显式错误或流中断为 `failed` 原因，JSON 语法错误为 `format`，结果仍未知。
- 内置 `/genraw` 由 `sendOpenAIRequest` 直接提示，`/gen` 由 `Generate` 接管。专用请求报告时标记 `chatCompletion: true`，两个命令在最终捕获处用 `hasChatCompletionNotice(error)` 按同一异常对象识别通知归属，不再输出原异常或追加 API 提示。标记仅在本页弱引用中，不随历史合并传给另一异常；不依赖当前 API、错误文字或最近记录。命令仍返回空串、释放按钮并清理临时停止字符串。文本生成的 `/gen` 按原异常身份跳过已处理的通知；`/genraw` 通过本次调用的 `onTextFailure` 取得安全提示，直接调用 `generateRawData` 不因文本错误增加弹窗。
- 未统一处理丢失异常身份的包装或非对象拒绝、`/sysgen` 等经过通用脚本解释器的错误、自动选择背景及内置扩展自己的二次提示（例如图像生成扩展生成绘图提示词时另行展示异常）。这些调用方仍可能显示原始异常或重复提示。
- 范围不包括进入该函数前的通用存活检查、参数和扩展钩子、`custom-request.js` 独立服务、其他适配器、后台任务自身的通知及第三方调用者另行显示的异常。没有增加供应商响应结构的全面校验。`tests/anima-provider-reason.test.mjs` 需要相邻的 `../anima-rag`（含依赖）与 `../Anima-Memory-System` 工作树。Chrome 回环测试覆盖 Kobold 错码与本页提示、面板和服务器诊断的对应关系；不代表真实 Vertex AI 请求、计费回执或生产验证。
