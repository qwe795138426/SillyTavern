# 运行时错误接入契约

从聊天菜单打开「任务管理」→「本页错误（最近 32 条）」，按提示中的 `#E…` 找记录。数字只在当前页面有效。`#xxxxxxxx-xxx` 是另一个编号，对应「服务器请求诊断」。没有响应不猜编号；本页历史不上传、不写入设置、聊天或存储，刷新页面清空。最近 5 秒内同组件、阶段、原因、结果、本地及上游 HTTP 和请求编号合并，保留编号并累加次数。不同服务器请求不合并。

## 宿主

`reportRuntimeError({ component, stage, reason, outcome, response?, vertex?, chatCompletion?, error? })` 返回冻结的 `{ id, text, time, count, component, stage, reason, outcome, status?, upstreamStatus?, requestId? }` 或 `undefined`。显示 `item?.text`，不用响应体、异常文本、服务名等做补充。最靠近失败的分支报告；若外层必须处理相同异常，可传同一对象 `error`，只按身份复用历史中的原记录，不读取或改写异常。不要用同一个异常对象代表独立操作。不同并发操作不按全局“最后一次错误”关联。原本要抛出的异常仍原样抛出。记录与通知不能成为业务成功的条件。

- `component`：`service hosting background tasks save generation plugin`。
- `stage`：`check load register activate claim start dispatch provider response validate save worldbook recover list cancel review status summary retrieval commit`。选择已到达的阶段。
- `reason`：`missing disabled denied revoked version conflict limit restart cycle activation timeout network http format empty invalid storage unknown failed`。`restart` 仅宿主服务启动次数达上限。不能按 message 猜测。映射和完整中文提示见 `public/scripts/runtime-errors.js` 的固定表。
- `outcome`：`not_sent` 确定没派发，`rejected` 明确拒绝，`failed` 确定失败，`unknown` 可能已派发或已写入，需核对用量与回执。HTTP 失败不等于上游没收费。等待、正常取消、停用等不是故障；不能用报告触发清理、重复派发或更改重试策略。
- `response`：实际 Fetch Response。提取 HTTP 数值和同源 `X-ST-Request-Id`（固定 8+3 位小写十六进制）；另见下文 Vertex AI 的受限响应头。不读正文，不展示或保存原始头。服务分类来自宿主构造的 ServiceError 原始码白名单，区分等待、拒绝、撤销，同时保持原 `DENIED` 对外签名。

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
- 保存通知按本次保存去重。已有可下载的 JSONL 提示时，外层生成停止但不再弹通用错误；否则回复保存失败时可从结果下载提示查看具体诊断。通知层同步异常不改变保存结果、原失败对象和写入锁的释放时机。
- 状态校准单独使用 `stage: 'calibration'`。执行按钮每次创建一个独立的可写 `trace`，传给 `executeGCProcess(trace)`；原有无参调用仍可用。组装提示词时为 `not_sent`，空提示词为 `prompt`。进入原有 `llm` 请求后按 `unknown` 处理（API 已确认的本地配置错误除外），将原生响应交给桥；空回复和无法解析的回复分别为 `empty` 和 `format`。不要为诊断改变代理的 `purpose`、补发请求或复用上次点击的响应。应用校准是另一项本地操作，输入无效为 `invalid`，写入抛错或明确返回 false 为 `storage/unconfirmed`，不沿用模型请求的计费提示。状态宏渲染失败在原位置显示固定文字，不在每次渲染时增加历史或弹窗。

## 主生成与向量数据库

- `Generate` 为本次非流式文本请求保存 `onResponse` 证据。Kobold、Text Completion、NovelAI 在解析 JSON 前交出原生响应；失败仍按原方式抛出 JSON 或解析异常，不能将异常当作响应、保存回执或可展示的文案。HTTP 非成功为 `generation/response/http`；成功状态下的解析异常为 `format`，业务失败为 `failed`。HTTP 429 提示核对配额和频率，不证明没有计费。提示保留下载本次输入的入口。独立调用 `sendGenerationRequest` 不会自动弹出这条主聊天提示。
- Kobold 非流式 `/generate` 在收到上游响应时记录 `upstream` 状态与耗时。仅把上游 HTTP 429 作为本地 429 返回；其他上游 HTTP 失败仍按原接口返回 400（包括 401），5xx 保留未知结果标记。响应中的原有 `error.message` 仅供兼容程序调用，不用于分类、展示或诊断。任务管理可按同一个请求号核对本地和上游状态。
- 请求保护器原有的维护、协议、重放与未确认分支仍然生效。只有本次请求的所有者在 `onGuardFailure` 同步返回 `true` 才接管提示。模型 POST 前的保护检查失败标 `check/not_sent`；既有维护、版本拒绝分别使用 `maintenance`、`protocol`。已进入派发而未收到响应时按 `dispatch/unknown` 处理，不按异常文本判断。无证据时不补状态码、编号或拒绝结论。保存等待、版本冲突等本地拒绝按对象身份保留原有固定提示；取消不记失败。其他流式适配器和 Horde 未统一改造，不承诺提供其内部响应的状态码。
- 向量库列表、写入、导入使用插件阶段 `database`，集合、单条和批量删除使用 `deletion`。只把本次原生 XHR 交给桥，不读 `responseText`、`statusText` 或任意异常文字生成提示。列表失败不推断计费，删除 `unconfirmed` 请核对数据库，可能调用模型的写入用 `unknown`。旧宿主没有桥时只显示固定操作、原因与核对提示，无可靠编号不展示编号。上层用 `reportDatabaseFailure` 按异常身份避免重复弹窗；不把捕获的错误再拼接到提示上。`/query` 的原有不可重试和取消语义不变。

## Chat Completion 专用请求（包括 Vertex AI）

- `sendOpenAIRequest` 按本次请求的 `chat_completion_source` 识别 Vertex AI。`generation/response` 的 `HTTP n` 是浏览器收到的本地状态，包括 200。仅宿主 Vertex 请求（`vertex: true`）的同源原生 Fetch 错误响应接受 `X-SillyTavern-Vertex-Status` 的单个三位 400–599 值，另记 `upstreamStatus`，显示 `Vertex AI HTTP n`。代理会把上游 401 映射为本地 400；不能反推。上游响应体即使含有同名维护或版本码也不据此认定本地拒绝。正文、异常、插件自报字段和 SSE 数据都不是上游状态证据。
- 以有效上游码为先，缺失时仅按本地 429 保留 Vertex AI 限流提示，不补造上游码。`Retry-After` 只显示正安全整数秒或未来标准 GMT HTTP 日期换算的向上取整秒数；无效、过期或缺失则提示核对配额。没有倒计时、重发或新增取消。HTTP 失败、200 显式错误对象、流错误或解析失败都不是未计费证明。
- 派发前保护器检查失败是 `check/not_sent`；保护器识别的维护、协议拒绝仍为 `rejected`，重放、未确认和派发后断网保持 `unknown`。本地保存拒绝、目标变化和取消保留原处理。主聊天由本轮 `Generate` 或流处理器显示一次；直接调用和连接测试各自显示，不把原始异常拼进提示。异常仍可传给程序调用者，尤其解析异常可能包含正文，不能直接展示。`readEventSource` 和终止、工具完整性规则不变；显式错误或流中断为 `failed` 原因，JSON 语法错误为 `format`，结果仍未知。
- 内置 `/genraw` 由 `sendOpenAIRequest` 直接提示，`/gen` 由 `Generate` 接管。专用请求报告时标记 `chatCompletion: true`，两个命令在最终捕获处用 `hasChatCompletionNotice(error)` 按同一异常对象识别通知归属，不再输出原异常或追加 API 提示。标记仅在本页弱引用中，不随历史合并传给另一异常；不依赖当前 API、错误文字或最近记录。命令仍返回空串、释放按钮并清理临时停止字符串。其他 API 的命令错误处理不变。
- 未统一处理丢失异常身份的包装或非对象拒绝、`/sysgen` 等经过通用脚本解释器的错误、自动选择背景及内置扩展自己的二次提示（例如图像生成扩展生成绘图提示词时另行展示异常）。这些调用方仍可能显示原始异常或重复提示。
- 范围不包括进入该函数前的通用存活检查、参数和扩展钩子、`custom-request.js` 独立服务、其他适配器、后台任务自身的通知及第三方调用者另行显示的异常。没有增加供应商响应结构的全面校验。测试只使用源码提取、合成响应及回环服务器，不代表浏览器实测、真实 Vertex AI 请求、计费回执或生产验证。
