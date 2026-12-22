# 世界书与 BM25：三份 PR 的合成基线

从宿主目录运行。验证环境为 Node 26.15.1（`stripTypeScriptTypes`、`import.meta.main`），已有宿主 lodash 4.18.1、同级 `../anima-rag` 的 minisearch 7.2.0、`ignore_filter.js`、`dictionary_reindex.js`，以及同级 `../ST-Prompt-Template` 源码。只执行受信任的本地源码，无需 Git 历史、旧 `test-results` 或构建产物。

| 源码 | 整合前三仓提交 | 本次工作树 SHA-256（含未提交改动） |
| --- | --- | --- |
| `public/scripts/world-info.js` | `4b04a40f5e1803428fb367379aa7ee89fe63a05b` | `ac24c769aa0cbf7d5b782fc17d47cf5d4bf6c73801bfc5e155a620b2c29fd1e1` |
| `../ST-Prompt-Template/src/function/worldinfo.ts` | `d6ecead6d88c61c5537e4b1ca4ae8c6d9241acd3` | `a0918c3f9f6dead5098d5f0019c73b5d4c63301166d0b496b056541aa2ef3d26` |
| `../anima-rag/bm25_engine.js` | `418b8910d5743d9a1fd189ff0cf44e315ff5cf9b` | `a7da5a703440f55232a5289a3722ede2ca7cbf8d993a85404806db9c80ba394d` |

默认 `original worktree`。`scan-controls.mjs` 在内存中从上述整合工作树移除共享计算与前缀复用，得到仅保留三份小写优化的 `integrated`（T1）；再移除三处小写复用得到 `original`。每个替换要求恰好一处，两阶段逐文件校验历史源码 SHA-256（对照统一 LF，工作树及显式快照打印原始哈希）。不匹配即停止；请检查版本或提供两侧显式快照，勿直接刷新哈希。两个位置参数均可独立使用上述名称、`HEAD`（各仓实际当前提交）或快照目录（平铺 `world-info.js`、`worldinfo.ts`、`bm25_engine.js`）。

```sh
node experiments/runtime/scan-baseline.mjs
# 只复测原三份 PR，对应下表的阶段：
node experiments/runtime/scan-baseline.mjs original integrated
# 可选：有旧快照时
node experiments/runtime/scan-baseline.mjs test-results/t1/before test-results/t1/after
```

取真实 `WorldInfoBuffer`、正则解析、状态枚举和模板选择/评分函数，宏替换与最终排序按恒等处理。对比 3,672 个文本、匹配及评分值，包含递归、最小激活、注入、可选字段、深度切换、Unicode、重复词、正则和全词；对比 8 组模板选择，含分组、主次词、空输入和连续重选。RAG 使用两个内存 MiniSearch 索引，记录传入查询，并深比较 17 组完整返回值（含分数、顺序），覆盖新旧词典、重复索引词、未触发、作用域过滤、零上限、知识库与时间排序。屏蔽落盘和 Jieba 同步。不启动服务，不加载用户数据。

| 14,004 字符，混合 Unicode，全部未命中 | 整合前中位 ms | 三 PR 后中位 ms |
| --- | ---: | ---: |
| 宿主 2,000 条 × 3 词，深度 2 | 426.72 | 24.47 |
| 模板 2,000 条 × 3 词 | 419.59 | 12.52 |
| RAG 2 库 × 500 条 × 3 词 | 211.33 | 7.74 |

同进程交替先后，预热 3 轮，采样 7 轮。仅衡量这些函数的未命中路径，不代表整轮生成、编辑器、浏览器或含分词的检索耗时。后续代码若改变模块依赖或函数边界，复测工作树前应同步调整提取器，不能改用快照冒充当前结果。
