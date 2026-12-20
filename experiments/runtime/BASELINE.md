> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# M0 运行时设计基线

[工作计划](../../README.md) · [Ideas #6403](https://github.com/SillyTavern/SillyTavern/discussions/6403) 本轮查询时仍开放，评论为零。以下为源码走查和本地实验假设，未获得上游设计共识。箭头表示关键依赖，省略可选分支。实际扩展顺序受设置影响。

## 普通单聊发送

```mermaid
sequenceDiagram
    participant U as 页面
    participant E as 扩展
    participant T as 分词器
    participant S as 服务器
    U->>E: GENERATION_STARTED，按现有顺序等待
    U->>U: captureBackgroundTurn 固定当前问题
    U->>E: runGenerationInterceptors，允许中止或修改
    U->>T: 世界书预算和提示词处理按需计数
    T-->>U: 仅对本次输入有效
    U->>E: GENERATE_AFTER_DATA
    U->>S: 符合条件时 beginBackground，发送最终请求
    S-->>U: 模型响应
    U->>S: 保存正文和基准版本
    S->>S: trySaveChat，写入后 recordEffects
```

`public/lib/eventemitter.js` 的 `makeFirst`、`makeLast` 与顺序等待约束必须保留。`public/scripts/extensions.js` 管理启停与拦截，`public/scripts/st-context.js` 暴露公共方法。只对已求值的相同文本并发读。改写文本后旧预算失效。生成请求可能计费，取消 UI 订阅不等于叫停模型。

## 候选切换与重抽

```mermaid
sequenceDiagram
    participant U as 页面
    participant E as 扩展
    participant S as 服务器
    U->>U: 固定原楼层和选中候选
    alt 选择现有候选
        U->>U: syncSwipeToMes 更新当前消息
        U->>E: MESSAGE_SWIPED，等待监听器
    else 需要生成新候选
        U->>U: Generate('swipe')，清理旧授权
        U->>S: 新模型调用，可能计费
    end
    U->>S: 版本化保存
    S->>S: selectReply 按实际输入迁移回执
```

入口见 `public/script.js` 的 `syncSwipeToMes` 和 `MESSAGE_SWIPED`，提交见 `src/endpoints/chats.js` 和 `src/background-effects.js`。楼层号不足以判断结果归属。编辑或切换后撤销该调用者的等待，提交仍须检查实际正文、聊天版本与候选。保留已完成记录以防切回时重复收费。

## 断线与恢复

```mermaid
sequenceDiagram
    participant U as 原页面
    participant S as 服务器
    participant R as 恢复页面
    participant A as Anima
    U->>S: 已授权的普通生成
    U--xS: 页面断开
    S->>S: commit 核对版本和原问题，写入或保留冲突
    R->>S: watch 查询任务与版本
    R->>R: syncRemoteChat 校验本地草稿及提交证据
    R->>S: claim 认领缺失的插件操作
    R->>A: 只执行启用且获准的任务
    A->>S: start 后才允许发起可能收费的请求
    A->>S: check 后提交，记录 done 或 unknown
```

`src/background-generation.js` 与 `public/scripts/background-generation.js` 区分断线、主动停止与重连。`src/background-effects.js` 拒绝过期提交。无确切回执的收费任务禁止自动重放。分词实验只覆盖可丢弃的确定性读，不共享任何写入、模型生成或记忆提交。

## 需要决定的问题

| 问题 | 暂定处理 | 改变决定需要的证据 |
| --- | --- | --- |
| 哪些步骤能并行 | 只合并同一轮的等价分词读，保留已有事件顺序 | 扩展作者给出独立输入与相同输出的对照 |
| 下一轮是否等待状态更新 | 保持现有行为，待插件声明必需依赖和超时策略 | 角色状态影响下一轮提示词的具体用例 |
| 离线后谁能继续 | 保留现有授权与回执边界，页面分词等待随会话销毁 | 明确的计费授权、撤销与恢复规则 |
| 是否引入新公共 API | M1 只做隔离实验 | 两个独立消费者有相同取消需求，且现有帮助函数无法满足 |

测试仅使用合成输入与进程内的分词适配器。插件加载清单为空，ST-Memory-Context 保持禁用。三张图来自静态走查，未将模拟点击或真实模型请求计入测试。基线版本、文件摘要和测量见 [M1 结果](RESULTS.md)。
