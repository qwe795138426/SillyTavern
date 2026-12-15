# SillyTavern 维护报告

## 最终复核

Goal 首轮达到时间上限后，在独立副本补做了以下验证。下文各阶段的验证边界以本节为准。

- 独立复跑本体与扩展 80 项、anima-rag 37 项，全部通过。修正 `tests/nai-settings.test.js` 对 SSE 模块的旧模拟导出，保留原有温度断言。隔离副本中进入 `tests/` 执行 `npm ci --ignore-scripts` 和 `npm run test:unit -- --runInBand`，20 套 Jest 测试共 419 项全通过。模拟服务测试占用本机 3000 端口。主仓库 `git diff --check` 通过。
- 在无个人数据的副本用 Chrome 159 和 Playwright 加载本体。首次启动沿用默认监听设置，临时服务短暂监听所有 IPv4 接口，副本没有 Git 元数据导致 5 次自动更新失败。复测将副本改为仅监听回环地址，停用自动更新，跳过首次引导。确认 anima-rag 启动，页面完成 `APP_READY`，`activeExtensions` 包含全部 7 个前端扩展。浏览器拦截外网请求，jsDelivr 和 GitLab 请求失败，未验证在线资源或自动更新。测试服务已停止。
- 以上验证没有使用个人聊天和实际模型。仍需留意大库重建的峰值资源消耗，以及进程异常退出时两个索引文件之间的写入窗口。

## 本体与内置扩展

在原工作树的未提交优化上复现和修复。基线取本次维护开始时的源码。Node v26.15.0 下，`node --test tests/core-maintenance.test.mjs` 通过 27 项。测试使用临时 JSONL、世界书文件、合成角色和模拟响应，未启动应用或连接已有服务。

### 相同负载下的实测调用次数

| 场景 | 修改前 | 修改后 |
| --- | --- | --- |
| 12 个并发读同一世界书，随后热读、清缓存再读，统计 GET | 12 / 0 / 1 | 1 / 0 / 1 |
| 12 个并发取聊天预览，随后热读、等长原子替换并保留修改时间后再读，统计文件打开 | 12 / 0 / 0，末次读到旧消息 | 1 / 0 / 1，末次读到新消息 |
| 12 个并发批次各分词两条消息，首批等待时切模型，随后分别重读旧、新模型 | 24 / 1 / 1，新模型合计 10 | 2 / 0 / 2，新模型合计 14，符合模拟结果 |
| 普通消息 20 帧加结束处理，统计处理器内滑动消息元数据深拷贝 | 22 | 1 |

### 修复证据与联动范围

- **聊天与角色。** 单聊延迟返回曾覆盖新会话，群聊过期和失败请求曾各触发一次新建保存。现校验加载序号与会话，区分空聊天和读取错误。预览共享同一文件版本的扫描，隔离调用方字段及元数据。原始角色 JSON 按角色对象合并加载，防止同名换卡时串用旧数据。解绑世界书后在构造表单时确认嵌入书已移除、扩展字段仍在。
- **提示词与世界书。** 提示词明细的迟到读取、切换时空数组写回、删除后重建和并发写入已用模拟存储复验。写入按快照排队，保留分支复制及干净缓存跳写。世界书全局防抖原本漏存较早编辑的书，现按书防抖并顺序提交，失败不发更新事件。加载与删除、导入、保存协调失效。服务端列表和正文均识别同大小同修改时间的文件替换。世界书扫描抛错后清理所属临时提示词，保留新请求的注入。
- **分词与流式响应。** 固定批次模型并按会话缓存合并相同分词请求，失败可重试。OpenAI、TextGen、NovelAI、Kobold 共用 SSE 读取和取消逻辑。修复混合换行合并事件、注释进入正文和 Vertex 多段文本丢失。模拟 Kobold 每两字节分片经真实解析器、适配器和处理器，正常结束得到 `合成🙂`，首段停止得到 `合`，两者各解锁、通知接收、通知渲染、保存一次。另测断流补齐限帧未显示的续写、停止时丢弃未完成工具调用及监听器切换消息。移除逐帧重复复制的 `setFirstSwipe`，结束时统一同步。
- **内置扩展。** Memory 在构造提示词前占用当前摘要任务，重复事件从两次请求降为一次。A → B → A、消息改写和清空聊天时不再注入旧摘要，延迟保存不会写入别的会话。Expressions 在无设置事件及生成失败后均解除临时监听，两次调用残留监听数由 2 降至 0。

### 复验与边界

```bash
node --test tests/core-maintenance.test.mjs
for file in public/script.js public/scripts/{group-chats,itemized-prompts,kai-settings,nai-settings,openai,sse-stream,textgen-settings,tokenizers,world-info}.js public/scripts/extensions/{memory,expressions}/index.js src/endpoints/{chats,worldinfo}.js tests/core-maintenance.test.mjs; do node --check "$file" || exit 1; done
git diff --check -- public/script.js public/scripts src/endpoints/{chats,worldinfo}.js
```

前端测试通过 Acorn 提取源码声明，注入模拟 DOM、分词服务与存储。后端直接调用路由处理函数和文件读取逻辑。静态追踪了启动并行化、故事模板缓存、长消息淡入阈值、角色卡解析与缓存、预设读取、备份、Vectors 和 Quick Reply 的事件入口。未跑全量 Jest 或浏览器端到端测试，未验证真实 IndexedDB 卸载持久化、跨标签页并发、实际供应商工具调用、真实向量检索和完整页面扩展加载顺序。上述调用计数只代表合成负载。

## plugins/anima-rag

### 实测与修复

Node v26.15.0 下插件测试 **37 项通过，0 跳过**，其中新增 `tests/memory_roundtrip.test.js` 的 21 项。新测试只复制插件程序文件到独立临时目录，加载真实 Vectra、MiniSearch 和 Jieba，直接调用插件路由，用模拟 `fetch` 控制向量、延迟和失败。重载测试清除临时插件模块缓存后重新初始化，复用同一临时目录。

- **写入、删除和恢复。** 复现了关闭 BM25 后覆盖仍可搜出旧文、独立重建的切片 ID 无法随向量删除、单片重建越过等待中的写入、整库删除撞上延迟写入等问题。按实际库名排队，单条与批量共用删除路径，按逻辑切片或批次同步清理。保留整库接口独立管理向量和 BM25 的约定。写入先生成临时向量清单，BM25 落盘异常时回滚，索引和会话文件采用同目录替换。注入 BM25 写入失败及文件重命名失败后，热读、重载均保留旧文，重试可成功。
- **导入和重建。** 原先 BM25 覆盖导入后热读仍是旧文，损坏 ZIP 会先删旧库，重建第 2 条失败仍报告成功。现在先验证或准备完整记录，再发布新版本。测试覆盖无效和有效导入、知识库分片中断、双向重建重试、空向量和混合维度拒绝、数字切片编号、缺失清单只读查询。损坏的会话文件留待恢复，常规召回仍可用。
- **会话和提示词。** A、B 同号切片原先仅保留 A。现在混合结果按来源和逻辑编号去重，排除近期条目只作用于指定库。回响按会话顺序处理，并用来源和记录 ID 校验最新内容。延迟 A 首个查询时 B 能独立返回，A 第二次查询及重载后的回响符合顺序。静态核对 `Anima-Memory-System/scripts/rag_logic.js` 的请求、重试和返回字段。测试从 `interceptor.js` 提取真实 `formatMergedChat`、`formatMergedKb`，用插件的两组 `merged_*_results` 验证聊天顺序、来源标题及知识库切片拼接。调用方文件未改动。
- **相同负载对比。** 12 个并发同文查询、一次热查询、分别变更模型和凭据各一次，模拟上游调用次数从 **12 / 1 / 2 降到 1 / 0 / 2**。查询向量按接口、模型、凭据和文本的摘要隔离，缓存上限 128 条、有效期 60 秒。每次查询重新检索和应用过滤，命中缓存后删除仍即时生效。模拟 HTTP 503 后同文重试重新请求并成功。

### 复验与边界

在根目录运行以下命令。插件源文件含原有 CRLF 和 LF，差异检查将行末 CR 视作换行符。

```bash
(
  set -e
  cd plugins/anima-rag
  sandbox=$(mktemp -d)
  trap 'rm -rf -- "$sandbox"' EXIT
  ANIMA_BM25_ROOT="$sandbox/bm25" node --test tests/*.test.js
  for file in index.js bm25_engine.js memory_store.js tests/memory_roundtrip.test.js; do node --check "$file"; done
  git -c core.whitespace=cr-at-eol diff --check
)
```

未连接实际模型、重排服务或运行中的 SillyTavern，未覆盖浏览器整条世界书注入链路。队列在单进程内生效，向量和 BM25 两个文件之间仍有进程崩溃或断电窗口。保留现有文件名规范化规则，调用方若已将不同原名转换成相同库名，后端无法区分。未测大库重建的峰值内存和磁盘占用。

## 六个第三方扩展和 Advanced Preset

按 `public/scripts/extensions/third-party/` 下的目录及 `manifest.json` 核对前六项。最后一项仅处理 `data/default-user/extensions/advanced-preset/` 程序。直接入口和发布包都已核对，基线包含各嵌套仓库原有未提交修改。

| 目录、版本与入口 | 复现、修复及复测 |
| --- | --- |
| Anima-Memory-System 3.3.6 · `index.js` | 检索 A 迟到时曾把结果写入 B，或覆盖同会话更新的记忆。给检索、重试、调试结果及世界书更新加会话和请求校验，结束时解绑临时监听。切换、中止、改写末条消息、同会话新请求抢先返回及读世界书期间切换，均未写入迟到内容。生成结束后等待 50 毫秒的旧回调也会失效。区分首次未绑定与明确空列表，角色编号 0 也使用卡片配置。通过酒馆助手实际转换函数验证 assistant 角色从错误的 0 恢复为 2，记忆中的 `$&`、`$$` 及模板标记原样保留。 |
| Extension-WebSearch 1.2.0 · `index.js` | 相同缓存范围内 12 个并发冷查询，上游调用 **12 → 1**，各调用拿到独立的链接和图片数组。空结果可重试。切换会话、停止、静默生成及改用工具时清空旧提示词。迟到的搜索不再附加文件，会话失效时调用 `abort(true)` 阻止后续拦截器用旧消息查询新会话。 |
| JS-Slash-Runner 4.13.0 · `src/index.ts` → `dist/index.js` | 12 次一次性注入后中止，生成及页面残留监听 **24 + 12 → 0 + 0**。清理旧注入时保留同名新提示词。请求在设置事件前失败也释放监听。原始生成等待提示词事件并接受替换数组，流式和非流式均等待模板结果。流提前退出时取消上游读取，模板等待期间中止不发成功结束事件。 |
| ST-Memory-Context 2.4.0 · `index.js` | 本体 `prepareOpenAIMessages` 返回原数组，原先仅替换事件字段会漏掉表格。现等待注入再原位回写，嵌套原对象保持不变。12 次完成检索加一次迟到检索，挂起计时器 **13 → 0**，切换后丢弃结果。中止可结束对无响应服务的等待。多模态向量文本重复注入仍只有一份。静态确认两个 fetch 分支都调用 `injectVectorIntoRequestBody`，删除无调用点的 `injectVectorIntoChatArray`。 |
| ST-Prompt-Template 1.17.10.1 · `src/index.ts` → `dist/index.js` | 并发初始化、退出、再初始化和退出，定向测试中的生成前结束监听及两次退出后的总监听数 **2 / 18 / 21 → 1 / 0 / 0**。修正编辑器和过滤器解绑。与酒馆助手分别单独加载及按两种顺序加载，均按本体 `{ messageId, swipeId }` 删除中间分支，保留两侧变量及布尔标记。 |
| Vertex-Custom-Models 1.3.0 · `index.js` | 模拟同一个 Vertex 选择框两次初始化，500 个模型的选项创建 **1000 → 500**，编辑按钮、选项组和 change 监听各 **2 → 1**。复跑原有模型去重、取消弹窗、删除当前模型及无变化保存用例。 |
| advanced-preset 1.13.0 · `src/index.ts` → `dist/index.js` | 300 条同名消息两两共用时间戳，前置 1 条被过滤的系统消息。查找真实楼层由逐条扫描改为按键分组、按顺序取索引，时间戳读取 **45,298 → 301**，首两条和末条楼层由 `0,0,299` 修正为 `1,2,300`。停止、切会话、切预设时释放待组装和待设置的上下文，下一请求不再携带旧标记。 |

### 联动实测和复验

- `tests/extension-maintenance.test.mjs` 使用 Node 内置 TypeScript 类型剥离和源码片段，执行本体 EventEmitter、真实清单排序与 `runGenerationInterceptors`。合成会话 A 依次运行 WebSearch、Advanced Preset 和 Anima，预设改写历史副本后，`queryDual` 仍以原问题和 A 的库发起请求。模拟后端、世界书和预设改写规则，再将产物组合为请求体，经向量注入两次，核对搜索、聊天记忆、知识库、向量和用户输入各一份且顺序正确。独立用例执行真实 `handleCustomGenerated`，用模拟模板求值器验证两种返回方式都得到 `Hi Alice`。
- Node v26.15.0 实测扩展定向测试 **53/53**，复跑本体和内置 Memory、Expressions 等 **27/27**，anima-rag **37/37**。Advanced Preset 独立 Vitest **78 文件、817 项通过**，类型检查通过。三个 TS 项目在独立临时副本按锁文件构建，复制回有变化的入口、配套分块、映射及构建标识，未手改压缩文件。确认两个第三方入口均从 `../../../../../script.js` 加载本体，Advanced Preset 源码、入口与 `dist/build.json` 的构建号均为 `528d0b63c4a1a359`。

根目录复验如下。插件测试沿用上一节的临时目录命令。预设和打包项目使用 pnpm 10.34.5 或 npm，在临时副本执行，避免改动工作区依赖。

```bash
node --test tests/extension-maintenance.test.mjs public/scripts/extensions/third-party/*/tests/*.test.mjs
node --test tests/core-maintenance.test.mjs
(
  set -e
  sandbox=$(mktemp -d)
  trap 'rm -rf -- "$sandbox"' EXIT
  for dir in public/scripts/extensions/third-party/{JS-Slash-Runner,ST-Prompt-Template} data/default-user/extensions/advanced-preset; do
    dest="$sandbox/${dir##*/}"
    mkdir "$dest"
    git -C "$dir" archive HEAD | tar -x -C "$dest"
    cp -r "$dir/src" "$dest/"
  done
  (cd "$sandbox/advanced-preset" && pnpm install --frozen-lockfile --ignore-scripts && pnpm run build:ext && pnpm run typecheck && pnpm test --maxWorkers=2)
  (cd "$sandbox/JS-Slash-Runner" && pnpm install --frozen-lockfile --ignore-scripts && ST_IMPORT_DEPTH=5 pnpm run build)
  (cd "$sandbox/ST-Prompt-Template" && npm ci --ignore-scripts --replace-registry-host=always --no-audit --no-fund && npm run build)
)
```

**边界。** 未启动实际页面、Tauri、真实模型或向量服务。未验证浏览器中所有 fetch 包装器加载次序、Monaco 懒加载和真实世界书同步。取消等待无法撤销已经提交给远端的检索或世界书写入。构建仍有包体积告警，测试输出中模拟的弹窗拒绝为预期路径。合成调用次数不代表真实网络时延。
