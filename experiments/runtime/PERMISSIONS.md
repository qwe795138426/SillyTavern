> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# M4 可信授权、交互与隔离

2026-12-17 · [计划](../../README.md) · [M2 服务契约](SERVICES.md) · [M3 调度与回执](SCHEDULING.md)

**决定**　只在独立实验宿主内对固定 WASM 组件强制授权。保留传统同页插件的受信任标记。安装页、模型与后台队列均未接入正式入口。两个合成账号经实际登录路由取得签名会话。15 项服务端、3 项 Chrome、1 项 Linux 进程对照以及 11 项 M2/M3 回归共 **30/30** 通过，无跳过。

## P01 可直接访问的资源

| 执行位置 | 直接访问与限制 | 实测和授权含义 |
| --- | --- | --- |
| 同页面脚本 | DOM、`getContext()`、宿主 JS、源内存储、带本源凭据的请求。HttpOnly 只阻止直接读取 Cookie | Chrome 用合成 HttpOnly Cookie 完成请求。传统插件受信任。M2 `owner` 仅供分组和清理，清单只作披露，不能限制插件绕开服务入口 |
| 同源 Dedicated Worker | 无页面 DOM，可访问自身全局、IndexedDB、网络和消息端口 | Chrome 观察 `document` 为 `undefined`，Worker 对同一接口的请求仍带 Cookie。适合移出主线程，单独使用不能识别插件 |
| `sandbox="allow-scripts"` 的 iframe | 独立不透明源，可执行脚本、使用消息通道。还要限制网络、导航、弹窗、表单和嵌入资源 | Chrome 的消息来源为 `null`，父 DOM、localStorage 分别抛 `SecurityError`。附加 `connect-src 'none'` 后 fetch 抛 `TypeError`，探针共只收到页面和 Worker 的两次请求。这个 CSP 没有验证所有外发通道，不能仅凭 `null` 授权。需绑定具体窗口、一次性 MessagePort 和允许的消息格式 |
| 普通 Node 进程或宿主插件 | 直接继承操作系统用户的文件、环境变量和网络权限，同进程还可改宿主代码 | 普通子进程三项探针均可用。隔离 JS 上下文、独立 PID 或 Node 权限开关本身不提供完整的恶意代码隔离。受限进程见 P04 |
| 独立服务 | 能访问自身系统账号、挂载、网络和被委托的凭据。仅换端口仍可能共享 Cookie、用户目录和进程权限 | 试验控制页只加载宿主脚本，服务端只接受本源 JSON POST，拒绝 `null` 和不匹配的 Origin。回环模型只收固定请求，未转发 Cookie。正式部署需专用站点和会话、最小系统权限及认证通道，不能以来源端口或请求中的插件名认证 |
| 固定 WASM 实例 | 只使用 `cap.ask`，没有 WASI、文件、网络、Cookie 或 JS 对象引用 | 真实模块实例通过专属导入函数发起操作。替换为另一个有效包或导入 `net.ask` 都不能安装。计算耗时和内存仍须单独限制 |

## P02 可信调用与逐项拒绝

[permission-fixture.mjs](permission-fixture.mjs) 在临时目录创建两个带密码的非管理员账号，仅挂载项目 `src/endpoints/users-public.js` 的登录请求。签名的 `cookie-session` 携带登录时随机生成的会话标识，使用 `src/users.js` 的 `setUserDataMiddleware`、`requireLoginMiddleware` 和账号版本校验。服务端从 `req.user.profile.handle` 取账号，另核对会话。错密码、缺 Cookie、签名损坏、同账号另一次登录使用原票据和另一个账号使用同一票据均得到 403。

[permission-host.mjs](permission-host.mjs) 的 `/command` 只给可信控制页使用。`offer` 从宿主内置目录选择版本，固定账号、登录会话、当前对象、版本和有效期。`allow` 验证一次性提案和所选权限子集，检查模块导入表和固定 SHA-256，再为本次安装创建私有 M2 v1 注册表。`run` 只接受宿主票据、已知作业和该作业的完整对象表。它通过 `resolve('component', 1)` 调用指定包。每次构建的实例只能进入该授权闭包，忽略模块自报的标签。模块仅演示请求操作，读结果由宿主返回控制页。没有向页面插件、WASM 或模型传入服务注册表和签名凭据。

审核的 `notes` v1 有两种只读能力，v2 总计七种。另一固定包 `reader` 即使使用同账号也无法以自身票据写 `notes`。额外传入 `account`、`owner`、`caller`、`cost`、`url`、`version` 均拒绝。未知操作、缺字段、账号间转用提案也被拒绝。提案和票据各有效 60 秒，测试注入时钟，精确推进 60 秒即失效。检查不依靠按钮的 disabled 属性。

| 能力 | 宿主确定的对象及允许行为 | 两个账号的拒绝测试及补充场景 |
| --- | --- | --- |
| `chat.read` | 只读 `Card/test` 合成 JSONL，读回各自聊天 | 未授权、非当前对象、变更聊天、`chat.write` |
| `book.read` | 只读绑定的 `bound` 世界书，读回各自条目 | 两账号均验证缺权限和错误对象。另用 `alice` 验证审核后换绑被拒，再次审查时新绑定标记为新增 |
| `private.write` | 按账号和组件分开，只写 `notes/result`，重读私有 JSONL | 缺权限、换对象、借用只读包、越账号。模型和后台保存也检查写权限 |
| `model.use` | 固定配置引用 `demo-profile` 及合成输入，服务端发起请求 | 其他引用、变更配置、缺权限、试图覆盖 URL 或传入调用方 |
| `budget.spend` | 账号总额 2 点，模型每次固定 1 点，派发前同步占用 | 非本额度、缺权限、超额、伪造成本。各账号并发 5 次均为 2 次成功和 3 次 403，撤销再授权仍无剩余额度 |
| `network.send` | 仅发固定 `/ping` 或 `/model` 到宿主选定的回环地址，拒绝重定向 | 缺权限、其他地址、变更来源，模型也必须具备此权限 |
| `background.run` | `save-result` 经 M3 磁盘队列写本组件结果 | 缺权限、其他任务、队列中撤销或停用，排队项不写盘 |

[permission.test.mjs](permission.test.mjs) 为每个作业逐项替换目标，逐项撤去一种必需权限，再逐一检查拒绝。两账号各自拒绝阶段，除先行允许的 `reader` 一次聊天读取外，新增读取、联网、私有写和完成回执均为零。逐项放行后各有两个回环请求、三条私有写入和七条完成回执，含先前的只读包。请求数按模型端实际收到的路径与正文核对，写入按文件重读核对。回执只含 ID、组件、作业、状态和占用点数。授权检查前被拒的请求不产生执行记录，超额请求记录 `rejected`。

## P03 安装、差异和在途风险

[permission-panel.html](permission-panel.html) 和 [permission-panel.js](permission-panel.js) 显示对象、版本、期限、费用、保留与新增项，提供逐项选择、拒绝、撤销、停用和回执刷新。[permission-browser.test.mjs](permission-browser.test.mjs) 通过 Chrome DevTools 管道按按钮坐标派发鼠标点击。两个独立浏览器目录分别登录 `alice` 和 `bob`。每个账号先拒绝安装，再允许 v1。v2 升级页保留两项，新增五项默认未勾选。拒绝升级后 v1 可读自己的聊天，模型按钮仍禁用。允许七项后发起模型调用，在服务端收到请求时撤销，显示 `sent → discarded`，没有写入。重新审查允许后第二次调用完成，私有文件只有一条结果。随后停用，模型按钮不可操作。

服务端另外对两个账号分别跑撤销与停用。先阻塞 M3 的唯一测试磁盘位，让后台写排队，同时挂起已接收的模型请求。停止后删除提案与票据、禁用并关闭 M2 注册表，排队项退出。所有旧作业被拒。即使立即重新授权再释放模型，原请求仍为一次、写入零次、占用一点，回执分别为 `rejected`、`discarded`。过期、版本改变、隔离失效同样丢弃迟到结果。模型接收后断开连接则记 `unknown`，未自动重试或退款。**撤销不能收回已送达的请求、已读数据或已提交的写入。**

## P04 受限进程与 WASM

[permission-process.test.mjs](permission-process.test.mjs) 在 Linux 用同一 Node 探针比较普通进程和 Bubblewrap 0.13.1。普通进程可见临时合成文件、测试环境变量并连上回环 TCP。`--unshare-all --clearenv` 配合只读 `/usr`、隔离 `/proc`、`/dev`、临时 `/tmp` 后，文件不可见、变量不存在、连接返回 `ECONNREFUSED`。这个配置仍暴露 `/usr`，未验证内核漏洞、CPU、内存、进程数上限或系统调用过滤。未用它承载实际组件。

| 环境 | 受限进程的候选机制及约束 | 证据、不可用时的处理 |
| --- | --- | --- |
| Linux | [Bubblewrap](https://github.com/containers/bubblewrap) 的挂载、用户与网络命名空间。另需最小文件集、seccomp、cgroup 限额 | 上述本机三项探针通过。发行版禁用用户命名空间或缺少工具时停用依赖该隔离的组件 |
| Windows | [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation) 限制资源和网络能力，Job Object 限制进程和资源，核对继承句柄及 ACL | 仅设计。无受限令牌、未核实文件或网络边界时禁用。仅有 Job Object 不满足访问控制 |
| macOS | [App Sandbox](https://developer.apple.com/documentation/security/app-sandbox) 和独立签名帮助进程，按 entitlement 约束文件、网络，审查 IPC | 仅设计。普通 Node 子进程没有独立的应用授权保证，缺签名、权限配置或隔离验证时禁用 |
| Android | [应用沙箱](https://source.android.com/docs/security/app-sandbox) 基于 UID 和 SELinux。宿主应用内普通子进程可能共用 UID，需要系统支持的隔离服务和受控 IPC | 仅设计。无法建立独立身份的运行环境只保留通过检查的计算模块，禁用依赖进程隔离的组件 |
| 容器 | [seccomp](https://docs.docker.com/engine/security/seccomp/) 配合非特权用户、无网络、只读根、最小挂载、资源限额。禁止挂载宿主数据和控制套接字 | 仅设计。共享应用容器不提供逐插件隔离。运行时不允许所需策略时禁用，禁止退回特权容器 |

以上链接供平台实现核对，本轮未联网验证文档或在其他平台实测。受限进程可以承载原生依赖，代价是每个平台都要配置并验证系统策略。当前固定模块只需要一个导入，选择 [WebAssembly JS API](https://webassembly.github.io/spec/js-api/) 的导入白名单和宿主固定摘要。禁止动态包、任意 JS 和 WASI。WASM 同进程仍有死循环、内存耗尽和引擎风险，若引入第三方代码，需重评受限进程、可抢占的执行预算、供应链校验和更新机制。

注入合法格式但带外部导入的模块、摘要不符的另一个有效模块、加载器不可用，分别得到 `IMPORTS`、`PACKAGE`、`ISOLATION`，对应服务停用。运行中模拟隔离探针失效后，两个账号、两个组件的现有票据及待确认提案均失效。恢复探针不会复活旧授权。没有自动回落到普通进程、同页执行或更宽的授权。

## 基线与复现

主仓 `release`，HEAD `b51bb5c568488fff5201bad79ac3954ba901c6a8`。工作树已有修改包括 `src/util.js`、`src/character-card-parser.js`、`public/lib/eventemitter.js`，SHA-256 前 12 位依次为 `59d004657cf6`、`481d76ee02fc`、`fca16101bc77`。已有未跟踪的 M2 `extension-services.js` 与 M3 `runtime-scheduler.js` 依次为 `14195172d509`、`dd444179d14b`。账号中间件及登录源码与 HEAD 一致。未修改这些文件和任何嵌套仓库。未复制、加载或统计 ST-Memory-Context。

Linux 7.3.8-zen1-1-zen x86_64，Node v26.15.0，Chrome 159.0.8154.107，Express 4.22.1，cookie-session 2.1.1，node-persist 4.0.4。主仓根目录 Bash 复现，仅复用已安装依赖。测试自行创建独立配置、账号库、合成文件和回环随机端口。Chrome 和 Bubblewrap 用例各由对应环境变量显式启用。Bubblewrap 探针对本机 `/usr/bin/node` 和库布局有依赖。

```bash
set -e
s=$(mktemp -d /tmp/st-m4-XXXXXXXX)
mkdir -p "$s"/{home,temp}
ln -s "$PWD/node_modules" "$s/node_modules"
cp --parents package.json \
    src/{character-card-parser,constants,express-common,git/client,jimp,server-directory,users,util,endpoints/{content-manager,extensions,secrets,users-public}}.js \
    public/lib/eventemitter.js public/scripts/{extension-services,util/runtime-scheduler}.js \
    experiments/runtime/{permission*,services.test.mjs,scheduler.test.mjs} "$s"
(
    cd "$s"
    export HOME="$s/home" TMPDIR="$s/temp" ST_RUNTIME_BROWSER=/opt/google/chrome/chrome ST_RUNTIME_BWRAP=1
    for file in experiments/runtime/permission*.{js,mjs}; do node --check "$file"; done
    node --test --test-timeout=25000 experiments/runtime/{permission*,services,scheduler}.test.mjs
)
```

首次联跑漏复制 `public/lib/eventemitter.js`，M2 测试无法导入。补入后复测通过。再加入签名篡改检查、实例创建失败保护后，用全新副本跑上述命令，6 个 JS/MJS 文件语法检查通过，30 项测试约 2.54 秒。

## 限制与回退

- 试验只覆盖专用控制页和三个固定版本的最小 WASM 样例，没有启动完整应用、通用扩展安装器或真实模型。操作对象和版本由服务端合成目录提供，聊天和世界书用合成文件，未接正式选择器和真实持久化接口。控制页和适配器必须可信。若在同一页面加载第三方脚本，脚本可能代用户操作授权。Cookie 不按端口隔离，独立生产站点还需验证 TLS、CSRF、会话注销与账户禁用对在途工作的影响。
- 预算、票据、同账号回执和队列只保留在本实验进程。固定价格和受控时钟不代表供应商计价或实际账单。未覆盖进程重启、持久预算、无限增长的回执、跨进程并发写和重复请求幂等。对接生产前应复用 [M3 的持久对账](SCHEDULING.md)，核对外部结果未知的操作，避免自动重发。未测其他平台的隔离能力。
- 默认没有生产路由、开关或数据迁移。实验中先撤销或停用，等待在途回执，核对 `sent`、`discarded`、`unknown` 的费用，再退出测试宿主。结束测试即移除临时路由和浏览器目录，原服务、分词、旧插件 API 和数据格式照旧。后续若使用传统同页插件，仍须明确其受信任前提，不能沿用这里的强制隔离结论。
