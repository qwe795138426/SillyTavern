# 三份 PR 整合后的二次筛选（T2）

**采用世界书聊天前缀复用。** `checkWorldInfo` 每轮创建一个 `WorldInfoBuffer`，构造时已复制并 trim 聊天字符串，`#startDepth` 固定为 0。仅在这个实例中记住一个数值深度的 `MATCHER + slice(...).join(JOINER)`。深度先走原有校验及截断；零深度提前返回，非数值旧字段仍每次走 slice 转换。换深度替换单槽，换轮不共享。六种附加字段、注入、递归和最少激活状态每次照常判断及拼接。没有按条目或深度累积正文，没有新全局对象。若以后允许改写 `#depthBuffer` 或 `#startDepth`，需同步失效。

## 复跑和证据

从 host 运行，使用与 [T1](SCAN-BASELINE.md) 相同的三个独立工作树和依赖、Node 26.15.1。只有合成本地输入。默认 `T1_SNAPSHOT=integrated`（内存重建并校验三份 PR 后的源码，保留小写复用，无前缀或总线）对 `T2_SNAPSHOT=worktree`。两者都接受 [T1](SCAN-BASELINE.md) 的版本名或平铺快照目录。默认测试确认同一深度序列 `2,2,1,1,2` 的切片次数为 5 → 3。工作树含后续共享计算时，耗时并非单独的前缀收益；下表是原 T2 阶段的历史记录。

```sh
node --test experiments/runtime/perf-candidates.test.mjs
node experiments/runtime/perf-candidates.mjs
node experiments/runtime/scan-baseline.mjs integrated worktree
# 可选：已有两份旧快照时，固定 T1 和 T2
T1_SNAPSHOT=test-results/t1/after T2_SNAPSHOT=test-results/t2 node experiments/runtime/perf-candidates.mjs
```

`test-results/t2/commands.log` 逐条记录 UTC、命令、状态及日志路径。`tests.log` 为差分测试，`expected-red.log` 是把候选换回 T1 后的预期失败（切片 5 次而非 3 次）；提取共用加载器后第一次 T1 回归因 `map` 传入下标失败，修复后见 `regression-final.log`。`bench.log` 记录各源码 SHA-256、规模、原始毫秒数组及中位数。`scan-fixture.mjs` 在对照两边提取实际函数，宏与排序桩同 T1。标签实验的变换仅发生在进程内，打印的源哈希为变换前。样本次序 `[T1, 候选]`，同进程每轮交换先后，预热 3 轮、测 9 轮，每轮比较结果。下表为**每批**中位 ms，非整轮生成或浏览器数据。

| 世界书，每条 3 词（1 命中、2 未命中） | 每次扫描切片数 | get：T1 → T2 | getScore：T1 → T2 |
| --- | --- | --- | --- |
| 8 条 × 100 次，消息各 336 字符，深度 2 | 8 → 1 | 0.237 → 0.062 | 2.067 → 1.551 |
| 2,000 条，消息各 14,000 字符，深度 2 | 2,000 → 1 | 9.222 → 0.041 | 66.580 → 32.677 |
| 同上，深度 2、3 交替 | 2,000 → 2,000 | 10.211 → 10.449 | 378.238 → 379.413 |

每次新建 buffer，3 条合成消息。`get` 消费长度，`getScore` 实际匹配；另一次非计时插桩统计切片。交替深度不获益，未扩成多槽。T1 原脚本（3 次预热、7 次采样，14,004 字符全未命中）另测宿主 24.30 → 12.82 ms；模板与 RAG 未改。差分覆盖 240 组原文、命中序列和得分，包含重复词、Unicode、全词、正则、空楼层、可选字段变化、注入和递归追加、最少激活及 skew；另复核 T1 的 3,672 / 8 / 17 组。

| BM25 候选数 × 每条标签 × 查询词 | searchPipeline：T1 → 临时 Set | temporalIntentSearch：T1 → 临时 Set |
| --- | --- | --- |
| 8 × 2 × 1，100 次 | 0.294 → 0.419 | 0.220 → 0.355 |
| 1,000 × 4 × 2 | 0.220 → 0.479 | 0.206 → 0.497 |
| 1,000 × 24 × 16 | 2.232 → 2.864 | 3.610 → 2.819 |

实际调用两个引擎方法；计时用固定候选的内存 search 桩，每次复制行，保留词典触发、全量标签判定、权重、排序、截断和时间选择，不含 MiniSearch 召回、磁盘或 Jieba。查询词不去重，仅将每行标签转小写 Set；小规模构建开销不合算。独立差分使用真实内存 MiniSearch 双库、忽略范围、重复/未命中、词典变化、首尾意图、完整分数和顺序。仅覆盖合法字符串；提前展开全部标签还可能改变异常数据在短路时的行为，不改生产 RAG。

## 七项优先级和边界

1. **世界书文本构建（本轮实测，采用）**：`public/scripts/world-info.js` 的 `checkWorldInfo → buffer.get` 及分组 `getScore`，重复切片和拼接见表。只省固定前缀，主次词、概率、预算、回调和编辑器均未改。
2. **跨插件只读计算（静态，交 T3）**：宿主 `WorldInfoBuffer.matchKeys/getScore` 与模板 `src/modules/handler.ts` 的 `transformText → utils/evaluate.ts:evaluateWIEntities → function/worldinfo.ts:selectActivatedEntries/matchKeys`，还有 `activateWorldInfoByKeywords`，都做原文或词的小写及全词转义。宿主前缀含 `\x01`、分隔 `\n\x01`，模板是 `join('\n\n')` 或已处理的 prompt，不能按楼层或聊天 ID 认定相同。建议宿主提供可选同步纯函数，按**实际传入的完全相同字符串**共享不可变派生值，尤其已替换的相同词；单同步批次、限槽限长、微任务清除，禁止跨 await 保留正文、共享带 `lastIndex` 的正则或缓存激活结果。模板检测上下文能力，旧宿主退回本地 T1 路径。保留两端现有单次复用，单独测跨消费者命中与不命中，不声称必有交叠。[BUS](BUS.md) 的异步请求不是此同步热循环的接口。
3. **BM25 标签/实体（本轮实测，延后）**：`../anima-rag/index.js` 调 `bm25_engine.js` 上述两方法；逐词 `some` 有重复转换，但只在大实体样本中 Set 有利。持久索引还需覆盖重载、词典重建、批次更新和删除；未引入。
4. **角色/群聊标签索引（静态）**：`public/script.js` 和 `scripts/group-chats.js` 调 `scripts/tags.js:printTagList → getTagsList`，每个 ID 遍历 `tags.find`。可再测一次列表渲染内的 first-wins Map；需保持旧数据重复 ID、排序、编辑与账号切换，尚无 DOM 占比证据。
5. **多关键词联合匹配（已有 T1 未命中实验 + 静态）**：`checkWorldInfo` 主词 `find`、次词循环与模板同类代码仍逐词扫描。[T1](SCAN-BASELINE.md) 测的是小写复用，未测联合算法。宏求值与短路、正则、全词、重复得分及动态深度使提前建表未必等价，暂不替换。
6. **助手 iframe 增量（静态）**：`../JS-Slash-Runner/src/store/iframe_runtimes/message.ts` 已有 `renderMessages` 单行选择、`auditRuntimes` 保留现有实例和 `flush` 局部恢复。多行仍扫描 DOM；隐藏楼层、重编号、流式替换及被移除节点需浏览器验证，不能把已有增量算作新收益。
7. **长聊天提示增量（既有边界记录 + 静态）**：`public/script.js:Generate` 对 `coreChat` 做按深度正则、推理及拦截器处理，再生成 `chatForWI`。见 [BASELINE](BASELINE.md)；追加也会改变旧楼深度，另有 swipe、继续、群聊和扩展改写，不能只按消息 ID 复用。[COMPUTE](COMPUTE.md) 测的是 JSONL 校验，不是提示增量收益。

没有启动服务、加载真实插件环境或测试浏览器生成、编辑器、模型及真实数据。只比较上述合成调用，其他方向没有性能结论。
