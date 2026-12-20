> 阶段性设计与验证记录。当前默认状态和支持范围以[分支 README](../../README.md)为准。

# M6　JSONL 区间校验的四种实现

2026-12-17 · [任务 R01–R03](../../README.md) · [测量分位数、输入和结果摘要](jsonl/measurements.json) · [实验源码](jsonl/)

**决定保留现有 JS。** 16,384 条时，批量 JS 读文件到完成两个摘要的热态中位数为 39.67 ms。Node-API 单看解析快约 2 ms，转回宿主对象需要 18.55 ms。Worker 降低了主线程的最长停顿，却增加了总延迟和内存。暂不发布二进制，也不在同步认领中插入异步等待。唯一值得单独复核的改动是纯 JS 逐行扫描，当前大样本的 p95 仍略差。

## R01　选点与可信边界

[D02](RESULTS.md) 只测过分词，不能据此断定 JSONL 或 BM25 是热点。[可靠性第 8 节](../../README.md) 留下了长历史同步校验的测量缺口。`src/background-effects.js` 的 `updateEffect(action='range')` 即使只核对 16 楼也会解析全文件，再验证完整输入身份。初筛用 2 次预热和 8 次采样，16,384 条时读出 UTF-8、分行解析、完整摘要三段中位数约 11.8、15.4、34.7 ms，同批次实调 `range` 约 62.9 ms。下表的正式对照统一从文件字节开始，UTF-8 解码归入计算。机器负载和预热影响明显，初筛与正式样本分别记录。

- 仅主仓 `release`，HEAD `b51bb5c568488fff5201bad79ac3954ba901c6a8`。沿用本地未跟踪的 `src/background-effects.js` 和 `public/scripts/util/background-effect-input.js`，SHA-256 依次为 `88e2e8f8830a2f4e4b01373276f9c6aa7a77bdf404b980b71774dbb13645eea8`、`ec9ad98be8f399d2a8d14f3c5111de55137706760d8461bae271ecdfe13c44ba`。未改宿主、扩展和生产依赖。上游 D02 的 `2dd24ca016dc0753bcc618dc8ee954a52c6694e4` 没有参与计时。本轮只用了合成普通单聊、`anima.summary` 操作名和临时回执，未加载任何插件或模型，ST-Memory-Context 保持禁用。
- `fixture.mjs` 生成空头和交替角色的中文、emoji 消息。1,024 条为 594,262 B，16,384 条为 9,554,230 B。真实调用 `claim → start → range → rangeDone`，分别断言落盘状态 `unknown → done`。每次前移一楼避免复用回执。宿主 `range` 单次含同步校验与原子写回，预热 2 次后 35 次 p50/p95 分别为 **4.743/6.053 ms、36.607/40.556 ms**。
- 实现对照只替换纯解析步骤。每次独立重读同一文件，解析完整历史，调用现有 `effectInput` 校验整段，再核对第 0–15 楼的 SHA-256 与真实回执。输出为 JS 对象数组，保留字段、顺序和数值语义。不能跳过选区外的坏行或省略全历史摘要。对照总时延止于两个摘要核对完成，不含回执写入、网络或模型。仅在上述合成合法轮次上重放只读计算，各实现没有接管正式 `updateEffect` 的锁、租约或写入。
- `reader.mjs` 的 JS 组沿用 `trim → split(/\r?\n/) → filter(Boolean) → JSON.parse`，另设 `scan` 单独用 `indexOf` 逐行查找。`worker.mjs` 用一个常驻 Node Worker 运行同一 JS 算法。`kernel.rs` 在 WASM、Node-API 共用 `serde_json`，开启 `preserve_order` 和 `float_roundtrip`，按行解析为值数组。`accelerators.mjs` 与 `addon.c` 完成边界转换。`bench.mjs` 断言实际引擎和两份摘要，回退不能冒充加速样本。

### 计量

Linux 7.3.8-zen1-1-zen x86_64、i7-12700H、glibc 2.44、Node 26.15.0、write-file-atomic 5.0.1。每规模轮换 5 次顺序，各路径每轮新进程，记录首调，再预热 2 次、取 7 次，共 5 冷和 35 热。最近秩 p50/p95，单位 ms。启动为进程内打开适配器至就绪，冷总含启动，不含 Node 本身启动，未清系统文件缓存。表中启动、冷总和各分段列 p50，热总和延迟列 p50/p95。分段的分位数不可相加，完整分布摘要见 JSON。

| 消息数 | 路径 | 启动 | 冷总 | 热读盘 | 传输 | 计算 | 结果转换 | 两个摘要 | 热总 | 主线程延迟 | 峰值 RSS MiB |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1024 | JS | 0.06 | 4.75 | 0.14 | 0 | 1.37 | 0 | 1.81 | 3.30/5.78 | 3.26/5.93 | 73.8 |
| 1024 | JS scan | 0.07 | 4.79 | 0.15 | 0 | 1.16 | 0 | 1.54 | 2.90/5.13 | 3.07/4.88 | 67.7 |
| 1024 | Worker | 13.08 | 19.16 | 0.16 | 1.26 | 1.42 | 0 | 1.58 | 4.24/7.41 | 1.79/3.79 | 87.0 |
| 1024 | Rust WASM | 1.37 | 14.64 | 0.16 | 0.17 | 1.08 | 1.36 | 1.89 | 4.40/8.34 | 4.57/8.51 | 77.0 |
| 1024 | Rust Node-API | 1.25 | 7.14 | 0.17 | 0.05 | 0.88 | 1.46 | 1.80 | 4.08/7.28 | 4.12/7.50 | 69.5 |
| 16384 | JS | 0.05 | 53.96 | 1.76 | 0 | 14.55 | 0 | 21.67 | 39.67/44.75 | 39.77/44.86 | 251.0 |
| 16384 | JS scan | 0.06 | 50.90 | 1.77 | 0 | 12.39 | 0 | 21.13 | 35.21/46.48 | 35.41/45.92 | 241.8 |
| 16384 | Worker | 12.90 | 89.84 | 1.78 | 13.55 | 15.87 | 0 | 21.72 | 54.88/64.90 | 29.89/37.04 | 371.6 |
| 16384 | Rust WASM | 1.99 | 96.93 | 1.80 | 2.32 | 14.99 | 17.45 | 21.33 | 59.84/70.32 | 59.94/70.44 | 265.3 |
| 16384 | Rust Node-API | 1.07 | 75.44 | 1.77 | 0.83 | 12.59 | 18.55 | 21.18 | 55.00/59.71 | 55.12/59.68 | 244.8 |

传输按适配器往返减去内核和显式转换估算，含调度、分配与复制。Worker 保留原字节以便退出后重读，双向结构化克隆含在传输内。JS 和 Worker 直接交付对象，没有独立转换步骤。WASM 复制输入和输出，Node-API 同步借用私有输入并复制输出。Rust 结果转换包括序列化、主线程 UTF-8 解码和重新构造 JS 数组。主线程延迟取每次操作周围 1 ms 计时器的最大超时量，含系统调度噪声。RSS 为 5 个进程各自 `/proc/self/status` 的 VmHWM 中位数，含运行时、Worker 和 GC。首轮发现 `getrusage` 高水位继承父进程，160 MiB 父分配对照中子进程报告 215,388 KiB、VmHWM 49,592 KiB，已换口径整组重跑。

## R02　正确性与故障

`reader.test.mjs` 与 `browser.test.mjs` 在两个 Rust 产物可用时 **14/14** 通过，无跳过。另建只含 JS 的副本，空 PATH 下用绝对路径启动 Node，**8 通过、1 项 Rust ABI 测试跳过**。两轮覆盖有重叠。

| 输入或故障 | 实测判据 |
| --- | --- |
| BOM、CRLF、空行、中文、组合音标、扩展汉字、ZWJ emoji、候选和楼层宏 | 五组深比较及 `JSON.stringify` 后 UTF-8 字节相同，完整身份和区间键匹配真实宿主回执，原文件未变 |
| 空文件、负零、超过安全整数、长小数、重复键、`__proto__`、单消息 3.5 MiB 正文、16,384 条历史 | 各组对象与字节一致，正常数据必须使用所选实现 |
| 截尾、坏首行、内部纯空格行、同一行多个值等 6 组 | 全部抛出 `SyntaxError`，不会提交部分历史，随后可重读合法文件 |
| 未配对代理项、`1e400`、非法 UTF-8 | Rust 拒绝时用原字节重跑 JS，逐组核对 JS 语义和字节 |
| 缺少 `.node`、宿主要求 ABI 2 而两个产物均为 1、16,384 条解析在途终止 Worker | 分别观察 `MODULE_NOT_FOUND`、`abi`、`exit`，JS 回退成功，Worker 退出后的下一批仍可读 |
| 移除加速器，换无模块缓存的目录只留 `reader.mjs` | 默认和三种显式引擎均以 JS 重读旧文件及大样本，核对身份、区间键和原文件字节 |
| Chrome 159.0.8154.107 | 独立资料目录、回环随机端口，同一无导入 WASM 经 `instantiateStreaming` 解析 1,024 条，返回数组字节与 Node JS 一致。未测 Chrome 性能 |

本轮没有检索、命中排序或标签权重变更。测试仅覆盖合成输入。原生进程崩溃、内存耗尽、恶意二进制、任意深度及所有浮点边界不在回退承诺内。Node-API 有宿主进程权限，ABI 检查在加载后进行，不能验证来源。

## R03　构建、移除与重评

Rust 1.98.1、Cargo 1.98.1、serde_json 1.0.150、GCC 16.2.1，Node 运行时支持 Node-API 10，C 入口只用 v8。两个产物都在临时副本用本机已有工具链和 crates.io 离线缓存构建，`Cargo.lock` 锁定 14 个外部包及校验值。没有下载安装脚本或提交二进制。此次 `range.node` 5,629,064 B、`range.wasm` 115,899 B，SHA-256 分别为 `db9a37ae26d7d049a5edf8f7c63f69705b12a6bb54d481f45da91e26419fef91`、`882ae4a1aa1243fba6b599368bdac5699fac28128657e2225e6dfc7c11b18851`，仅标识本次构建。

| 目标 | 实测与安装限制 |
| --- | --- |
| Linux x64 glibc | 编译、加载、运行与移除通过。换 musl 或旧 glibc 需单独验证 ABI 和打包 |
| Linux ARM64、macOS ARM64、Android ARM64、Windows x64 MSVC | 四个 Rust 静态库交叉编译成功。本机没有这些系统的运行环境，未构建和安装对应 Node 插件。需匹配目标头文件、系统链接器与 Node 发行版。Windows 还需替换 POSIX 计时和链接选项，Android 需验证 NDK、Node 宿主与动态加载限制，macOS 需核对签名 |
| WASM、无编译器安装 | 同一 WASM 在本机 Node 和 Chrome 运行。禁用 WASM、缺少目标二进制或无构建环境时使用 JS。未验证其他设备、移动浏览器或受限容器 |

若分发原生包，每次 Rust、依赖或宿主升级都要维护按 OS、CPU、libc 区分的可信构建、签名与校验、兼容矩阵、复测和撤回。WASM 减少产物数量，仍有线性内存、主线程转换、浏览器策略和版本更新成本。当前不引入安装钩子或生产开关。`M6_RUST=1` 仅供实验命令使用，`openReader()` 默认 JS。结束实验时关闭 Worker，移除临时副本的加速文件或整套实验即可。宿主和 JSONL 无迁移。

`scan` 可只取 `reader.mjs` 的逐行循环另审。待更复杂消息和不同机器稳定降低端到端 p95 后再考虑采用。Worker 如改为在隔离线程内同时完成摘要、只返回小结果，需要先验证等待期间文件版本与租约未变。只有这种接口缩小复制开销并保留完整性保证后，才值得重新测 Rust。

## 复现

在主仓根目录用 Bash，依赖本机已有的 Node 模块。第一段无需编译器。实验没有读取配置，临时 HOME 和数据目录独立。

```bash
set -eu
d=$(mktemp -d /tmp/st-m6-XXXXXXXX)
mkdir -p "$d"/{home,temp,cargo}
cp --parents src/background-effects.js public/scripts/util/background-effect-input.js package.json \
  experiments/runtime/jsonl/{*.mjs,Cargo.toml,Cargo.lock,kernel.rs,addon.c,build-linux.sh} "$d"
ln -s "$PWD/node_modules" "$d/node_modules"
cd "$d/experiments/runtime/jsonl"
env -i HOME="$d/home" TMPDIR="$d/temp" PATH="$d/home" /usr/bin/node --test --test-timeout=18000 reader.test.mjs
```

继续在同一 shell 执行。只复制锁定依赖的本地包和索引，不复用用户的 Cargo 设置。离线包或目标缺失时可省略此段，直接用 `node bench.mjs` 跑 JS、scan 与 Worker。

```bash
reg=index.crates.io-1949cf8c6b5b557f
cache="$HOME/.cargo/registry"
tools="$HOME/.rustup/toolchains/1.98.1-x86_64-unknown-linux-gnu/bin"
mkdir -p "$d/cargo/registry/"{cache,index}/"$reg"
cp "$cache/cache/$reg"/{serde_json,serde,serde_core,serde_derive,memchr,zmij,itoa,proc-macro2,quote,unicode-ident,syn,indexmap,equivalent,hashbrown}-*.crate "$d/cargo/registry/cache/$reg"
(cd "$cache/index/$reg" && cp --parents config.json .cache/{se/rd/serde*,me/mc/memchr,zm/ij/zmij,it/oa/itoa,pr/oc/proc-macro2,qu/ot/quote,un/ic/unicode-ident,3/s/syn,in/de/indexmap,eq/ui/equivalent,ha/sh/hashbrown} "$d/cargo/registry/index/$reg")
export PATH="$tools:$PATH" HOME="$d/home" TMPDIR="$d/temp" CARGO_HOME="$d/cargo"
sh build-linux.sh
M6_RUST=1 ST_RUNTIME_BROWSER=/opt/google/chrome/chrome node --test --test-timeout=18000 *.test.mjs
M6_RUST=1 timeout 180s node bench.mjs > "$d/measurements.json"
for target in aarch64-apple-darwin aarch64-linux-android x86_64-pc-windows-msvc aarch64-unknown-linux-gnu; do
  cargo rustc --offline --release --locked --lib --target "$target" --crate-type staticlib
done
```
