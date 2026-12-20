> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# M2 扩展服务契约与兼容验证

2026-12-17 · [计划](../../README.md) · [调用链](BASELINE.md) · [分词基线](RESULTS.md)

本次只增加页内可选入口。先让 `source`、`writer` 两个模拟扩展在独立注册表上跑通最初 5 个用例，再接入宿主，并补测瞬时故障恢复和依赖等待中停用。最终 M2 通过 7 项 Node 和 1 项 Chrome，M1 与旧事件、分词回归另通过 10 项，无跳过。保留现有分词去重、事件总线、渲染、旧拦截器和数据格式。ST-Memory-Context 未复制、未加载、未计入实验。

## S01 可选入口

`public/scripts/extensions.js` 导出仅在当前页生效的 `setExtensionServicesEnabled`。默认关闭，`public/scripts/st-context.js` 返回的对象不含 `services`，浏览器不加载 `public/scripts/extension-services.js`。隔离宿主在加载扩展前显式 `await setExtensionServicesEnabled(true)`，扩展通过现有 manifest 的 `hooks.activate` 绑定导出函数，在通过宿主检查后注册服务。以下示例省略扩展原有导入。

```js
let revoke;
export function activate() {
    const api = getContext().services;
    if (api?.version !== 1) return;
    revoke = api.register('third-party/example', {
        id: 'example.format', version: 1,
        required: { 'example.words': [1, 2] },
        optional: { 'example.color': 1 },
        after: ['example.audit'],
    }, ({ required, optional, signal }) => async input => {
        const text = await required.get('example.words').call(input);
        signal.throwIfAborted();
        return optional.has('example.color') ? optional.get('example.color').call(text) : text;
    });
}
```

- `api.list()` 返回 ID、扩展全名、版本、状态及失败次数的快照。`register(owner, descriptor, activate)` 返回幂等撤销函数，旧函数不能撤销同名替代项。`await api.resolve('example.format', [1, 2])` 按提供者唯一的正整数主版本协商，返回冻结的 `{ id, version, call }`。一次只允许一个提供者，暂不支持多版本并装或 SemVer 范围。
- 注册错误同步抛出，解析错误拒绝 Promise。`ServiceError` 带 `code`、`path` 和简短消息，含 `DUPLICATE`、`INVALID_SERVICE`、`INVALID_DEPENDENCIES`、`INVALID_VERSION`、`MISSING`、`VERSION`、`CYCLE`、`DISABLED`、`ACTIVATION`、`ACTIVATION_TIMEOUT`、`RESTART_LIMIT`、`REVOKED`、`CLOSED`。处理函数自身业务异常由调用方处理。实测版本冲突指向 `format → words`，请求 3、可用 2。缺版本、同名冲突和依赖环均未调用激活函数。

## S02 清单与顺序

`descriptor` 是随注册传入的清单草案。`required` 递归选入激活计划，先校验全图再开始工作。`after` 只对同一计划已选入的服务排序，既不拉入额外服务，也不重排此前已激活的实例。`optional` 在本次激活时只取得已经运行且版本匹配的句柄，缺失或不兼容时由消费者降级。可选提供者后续停用会撤销旧句柄，消费者仍运行。验证了只启动 `blue → red`，未主动启动 `green`，另测 `a → b → c → a` 与混合顺序环 `x → y → x` 的准确路径。

旧 manifest 的 `requires` 仍表示 Extras 模块，`dependencies` 检查已安装且启用的扩展，`loading_order` 及显示名仍决定脚本加载顺序，原有生成拦截器排序不变。Chrome 中缺 Extras、被禁用、依赖被禁用三项都没加载脚本，冒用这些未通过准入的扩展名注册也被拒绝。服务清单不改变这些检查。注册时只允许已激活的全名，模块顶层执行早于此时点。扩展应在注册完毕后按需求解析，提前请求尚未注册的服务会收到 `MISSING`。

## S03 生命周期与故障

- `idle → starting → active` 由首次解析触发，同服务并发请求共享一次启动。激活失败释放该次登记的资源并进入 `failed`。需要新请求才会再试，默认一次启动和两次重试，连续三次失败后阻断第四次。成功或显式停用再启用会重置计数。单次异步激活限 5 秒，测试通过受控时钟触发截止回调。避免自动循环重发和挂死等待。依赖图诊断只覆盖声明的边，激活时应直接使用传入的依赖句柄。
- 宿主 `disableExtension` 在原停用钩子前同步撤销所属服务和必需消费者，`enableExtension` 只恢复可用性。`deleteExtension` 在删除钩子前移除注册，关闭入口释放整页注册。`scope.listen`、`scope.later`、`scope.dispose` 分别登记事件、一次性延迟工作和自定义清理函数。旧事件快照和过期定时回调会检查撤销信号。已运行的异步操作须在外部写入前自行检查 `signal`。宿主不会等待自定义异步清理完成。
- `experiments/runtime/services.test.mjs` 在 20 轮并发解析、停用和启用中，每轮两个服务的监听器与计时器均从 2 降至 0。手动重放已截取的回调，正常事件 40 次、清理 40 次、迟到任务 0 次。另验证停用等待中的消费者不打断共享提供者，注册撤销后重建、卸载、迟到激活和调用结果、瞬时失败后重试、超时和重启上限。已成功启动的独立提供者保留到其自身停用或撤销。

## S04 旧调用链实测

`experiments/runtime/services-browser.test.mjs` 和 `service-fixtures.mjs` 使用三份独立 Chrome 资料目录，比较基线提交的两个宿主入口、工作树默认关闭、工作树开启及同页关闭后的结果。三个页面共四次请求，每次均为 **141 B**，在回环模拟模型端直接比较请求体字节。旧宿主和默认关闭各加载服务模块 0 次，开启页加载 1 次。测试还调用真实 `loadExtensionSettings`、`enableExtension`、`disableExtension` 和 `deleteExtension`，停用钩子中再次派发事件没有触发旧订阅，删除后注册数为零，关闭后旧 API 返回 `CLOSED`。

| 阶段 | 实际观察 |
| --- | --- |
| 脚本顺序 | 提示词模板、合成 example、酒馆助手、Advanced Preset。后两者 `loading_order` 都为 100，同环境三次加载顺序相同。 |
| 渲染与普通调用 | 模板 `init` 的 `makeFirst` 将渲染回调放在旧绘制监听前，`emitAndWait` 返回前已按序执行两个回调。`CHAT_CHANGED` 的 `makeLast` 使预加载回调排在已有监听后。 |
| 提示词 | 酒馆助手 `handleCustomPath` 发出 `CHAT_COMPLETION_PROMPT_READY`。Advanced Preset 的 `makeFirst` 与 `onPromptReady` 将锚点替换成 `AP <%=name%>`，随后一个异步监听器替换消息数组，酒馆助手实际拿到两条消息。 |
| 发送 | 酒馆助手 `sendCustomApiRequestNonStreaming` 等待 `CHAT_COMPLETION_SETTINGS_READY`。模板 `handleChatCompletionReady` 和 `processGenerateAfter` 顺序处理两条消息，Advanced Preset 的 `onSettingsReady` 加入测试轮次标识，尾监听读到 `hi Alice`。最终为 system `AP Alice` 和 user `hi Alice`，轮次 `test-turn`，`include_reasoning` 为真。 |

首轮 Chrome 因测试夹具缺少 Advanced Preset 的 `stageRegionMessages` 失败。补齐该仓同文件的阶段函数后通过，再加入基线宿主对照并在全新副本复测。夹具执行真实宿主入口模块、事件总线、jQuery 和上述三仓 TypeScript 的选定注册及处理函数。预设区域内容、模板求值器、渲染回调、分词预算、设置存储、删除后端、登录和模型响应为合成替身。没有启动完整应用、加载三个扩展的全部发布包、验证实际 UI 绘制或跨进程隔离。基线组只替换 `extensions.js` 和 `st-context.js`，事件总线沿用同一工作树以固定输入。

## 基线与复现

Linux，Node v26.15.0，Chrome 159.0.8154.107，复用本地 acorn。以下仅列参与测试的源码差异，嵌套仓全程只读。

| 仓 | 基线提交 | 原有本地差异 |
| --- | --- | --- |
| SillyTavern release | `b51bb5c568488fff5201bad79ac3954ba901c6a8` | `st-context.js` 已有账号及后台注册、调度入口，`eventemitter.js` 已有异步异常和 once 修复。M2 前 `extensions.js` 与 `st-context.js` 的 SHA-256 前 12 位分别为 `f5ee3fee55d5`、`b9b64df6a90c`。 |
| Advanced Preset 1.13.0 | `548da4ac97f3eeda27214fac724f59cd99599946` | `src/index.ts`、`core/assembler.ts`、`core/context.ts` 已修改。 |
| 提示词模板 1.17.10.1 | `49bc7edb87fa41f2283d5eec31c91a73ce9338dd` | `src/modules/handler.ts` 已修改。 |
| 酒馆助手 4.13.0 | `a9d5b34a9afb7ef2b8d1f46b71c170f6dfa1bcbd` | `src/function/generate/{generateRaw,responseGenerator}.ts` 已修改。 |

在主仓根目录用 Bash 执行。只复制列出的源码、清单和测试。未设置 `ST_RUNTIME_M2=1` 或浏览器路径时会跳过跨仓浏览器用例。

```bash
set -e
s=$(mktemp -d /tmp/st-m2-XXXXXXXX)
mkdir -p "$s"/{home,temp,baseline/public/scripts}
ln -s "$PWD/node_modules" "$s/node_modules"
p=public/scripts/extensions/third-party
a=data/default-user/extensions/advanced-preset
for file in public/scripts/{extensions,st-context}.js; do
    git show b51bb5c568488fff5201bad79ac3954ba901c6a8:"$file" > "$s/baseline/$file"
done
cp --parents package.json public/lib/{eventemitter,jquery-3.5.1.min}.js \
    public/scripts/{st-context,extensions,extension-services,events,utils,util/StructuredCloneMap,tokenizers}.js \
    experiments/runtime/{service*.mjs,token-scope*.mjs,tabs.test.mjs} tests/core-maintenance.test.mjs \
    "$p"/JS-Slash-Runner/{manifest.json,src/function/generate/{generateRaw,responseGenerator}.ts} \
    "$p"/ST-Prompt-Template/{manifest.json,src/modules/handler.ts} \
    "$a"/{manifest.json,src/index.ts,src/core/{assembler,context,fetch-gate}.ts} "$s"
(
    cd "$s"
    export HOME="$s/home" TMPDIR="$s/temp" ST_RUNTIME_BROWSER=/opt/google/chrome/chrome ST_RUNTIME_M2=1
    printf '{}\n' > config.yaml
    for file in public/scripts/{extensions,st-context,extension-services}.js experiments/runtime/service*.mjs; do
        node --check "$file"
    done
    node --test experiments/runtime/{services*,tabs,token-scope}.test.mjs
    node --test --test-name-pattern='^(events:|tokenizer:)' tests/core-maintenance.test.mjs
)
git diff --check -- public/scripts/{extensions,st-context}.js
```

实测两组分别为 **14/14、4/4**，六个文件语法检查及已跟踪修改空白检查通过。Node 的 TypeScript 类型剥离会输出实验性警告。未运行会导入排除插件的历史扩展夹具。

## 取舍与回退

保持默认关闭。按需激活只控制登记的服务及资源，原扩展脚本和旧钩子仍按既有流程运行。为了避免改变同步渲染和事件先后关系，本轮没有自动代理所有扩展。`owner` 在同页只是生命周期分组，同页脚本能冒用其他活动扩展名或直接调用宿主。未托管回调、已发生的外部副作用、阻塞主线程的脚本都无法靠此入口撤回。若出现真实消费者需要多版本并装、热切换可选依赖或可信身份，再分别重评这些选择。

在隔离宿主调用 `await setExtensionServicesEnabled(false)` 可即时关闭并撤销旧句柄，重新加载页面也会默认关闭。再次启用需重新注册，既有扩展可随正常页面重载启动。无持久配置和数据迁移。下一步可在明确调用方和所有权后评估受控试点，本轮未迁移已有插件。
