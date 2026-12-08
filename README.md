# 海冰观测流核对台

岸站把合成的观测条带和批次收尾记录交给值班员。工具在本地读取文件，标出缺测、状态冲突及需要查回的原始证据。样例坐标是虚构的整数，不能用于实际航行。

已安装 Node.js 22 或更高版本时，可从锁定的工具包构建。运行编译结果只需要 Node.js 的内置模块。

```sh
npm ci
npm run build
npm start -- --help
npm test
npm run acceptance
```

## 从样例开始

```sh
npm start -- encode --events samples/events.json --output /tmp/observation.ice
npm start -- inspect --file /tmp/observation.ice --chunk 7 --save /tmp/observation.cursor
npm start -- handoff --file /tmp/observation.ice --desk samples/desk.json
npm start -- evidence --file /tmp/observation.ice --batch first --strip band2
npm start -- certify --file /tmp/observation.ice --district north --sector east --from 2 --to 20 --save /tmp/observation.proof
npm start -- verify --file /tmp/observation.ice --proof /tmp/observation.proof
```

输出为 JSON。写报告、写游标和编码文件要求新路径。已存在时返回错误。命令返回码 2 表示输入或执行失败，错误从标准错误输出；使用 `--salvage yes` 则可以在成功返回的检查结果里看到已确认前缀和停止原因。

## 观测协议

一帧由 ASCII 标记 `@`、无前导零的正文 UTF-8 字节数、冒号、8 位小写 CRC32C、冒号、所声明长度的 JSON 正文和一个 LF 组成。载荷最多 65,536 字节，校验值用来发现数据损坏。所有范围用 [起点, 终点)，帧和载荷的原始字节偏移从 0 开始。读取边界与记录边界无关。

批次始于 `begin`，包含批次编号、区域编号、UTC 观测时刻和预计样本数量。每条 `sample` 有从 1 起的序号、唯一条带编号、扇区、范围、观测状态和简短说明。收尾是 `commit` 或 `cancel`，写出已收到的样本数，只有样本收齐时才能提交。当前协议每次接收一个开放批次。相同批次的等价重传有自己的收据，首次接受的原文仍保持原位。每区域的后续新结果需采用更晚的观测时刻。

覆盖状态有缺测（empty）、未知（unknown）、无浮冰（clear）、有浮冰（drift）和证据冲突（disputed）。未知表明有条带但观测无法判断；缺测表明该范围没有可用条带。重叠的有浮冰和无浮冰条带会标出冲突区域。交接单按区间分派复核或补测，引用固定大小的证据表并注明哪些引用因上限未列。

## 复核和恢复

`timeline` 按区域查询历史观测；`changes` 对比同一区域两个时刻的范围变化；`coverage` 查询指定批次和扇区；`locate` 从源字节反查；`areas` 用责任区域登记表统计不可判读的长度。`diagnose` 可在多种读入宽度下复算收据、覆盖、出处及错误位置，输出分项摘要。

可以用旧的 `--cursor` 再次检查已追加的同一文件。工具复算游标之前的完整前缀并核对摘要和收据链。截断或中途改写时返回原因。证明则固定到原先生成证明的位置，即使文件后来追加也可复核当时的覆盖。

`parts` 读取同目录下的分片清单。清单结构为 `{"version":1,"name":"incoming","parts":[{"name":"piece1","bytes":12,"hash":"小写 SHA-256"}]}`。索引内的范围用拼接后的逻辑字节坐标，返回命中的文件及文件内坐标。分片内容无法核实时整份清单退回。

`receipts` 按源收尾顺序查收据。`--after` 指定上一条已检查的序号，`--limit` 限制当前页数量，也可按 `--district` 或 `--outcome` 筛选。将返回的 `next` 作为下一页参数，空值表示已到结尾。

## 压缩分段材料

岸站每天只传来一个压缩材料。工具把展开后的同一条 `@长度:CRC32C:JSON\n` 帧流按展开字节切成若干**压缩段**，每段是一个可直接检查的封装文件，连同清单一起交付。复核员既可以打开压缩原文件核对，也可以按展开后的实际记录定位到段归属与压缩范围。

生成材料（段文件与清单都必须是新路径）：

```sh
mkdir -p /tmp/incoming
npm start -- pack --events samples/events.json --output /tmp/incoming/bundle.json --name day --split-bytes 120
npm start -- pack --file /tmp/observation.ice --output /tmp/incoming/other.json --prefix other --split-at 318,402
```

同一目录里多次打包时用不同 `--prefix`（或不同目录），段文件名同样要求是新路径。

`pack` 接受 `--events`（与 `encode` 相同的事件数组）或已编码的 `--file` `.ice` 字节。`--split-bytes` 是每段展开目标宽度（默认 65536，最大 8 MiB）；`--split-at` 用逗号给出展开流中的强制边界（如切在一条含中文的观测内部），`--prefix` 决定段文件名前缀（默认 `seg`，产物为 `seg-0000.icb` 形式）。输出的清单为：

```json
{"version":2,"kind":"ice-bundle","name":"day","codec":"deflate-raw","segment":"ice-segment-v1",
 "maxExpandedBytes":8388608,
 "parts":[{"name":"seg-0000.icb","bytes":134,"hash":"<段文件的小写 SHA-256>"}]}
```

每个段封装 `ice-segment-v1` 为小端二进制：`ICB1` 魔数（4）、编码（1=raw DEFLATE）与标志（2）、展开长度 u32、压缩长度 C u32、头部 CRC32C（4，覆盖前 14 字节）、C 字节压缩载荷、尾部载荷 CRC32C（4，覆盖压缩载荷）、结尾标记 `END1`（4）。清单的 `bytes`/`hash` 是各段的长度与完整性指标；封装头尾提供独立的结构与结尾校验。

核对材料：

```sh
npm start -- bundle --file /tmp/incoming/bundle.json --chunk 7 --save /tmp/incoming/bundle.cursor.json
npm start -- bundle --file /tmp/incoming/bundle.json --salvage yes --cursor /tmp/incoming/bundle.cursor.json
npm start -- bundle-locate --file /tmp/incoming/bundle.json --from 252 --to 403
npm start -- bundle-evidence --file /tmp/incoming/bundle.json --batch first --strip band2
```

`bundle` 逐段核验：清单长度与 SHA-256、封装魔数/头部 CRC、结尾标记与尾部 CRC、有界解压（每段展开硬上限 8 MiB）和展开长度。**只有整段全部通过后，其展开字节才进入连续帧读取器与台账**；帧坐标始终是展开流坐标，因此一条帧（或一条含非 ASCII 字符的观测）跨两个压缩段时，会在各段出处中分别给出交集。返回的 `confirmed.records[].provenance` 与 `bundle-locate` 的 `hits` 同时给出：原压缩段 `part/index`、段文件内压缩载荷范围 `fileFrom/fileTo`、分段文件拼接坐标 `compressedOffsetFrom/To`、展开区间 `expandedFrom/expandedTo`、与帧的交集及段内本地坐标 `localFrom/localTo` 和段摘要 `hash`。用这些坐标从段文件切出压缩载荷、解压并按本地坐标拼接，即可逐字节核回展开记录；`bundle-evidence` 直接返回该条记录的 JSON 原文、载荷 SHA-256、帧校验和出处。

出错与确认边界：

- 严格模式下任何段级错误都以返回码 2 退出，错误 JSON 同时包含 `layer`（`manifest`/`container`/`compression`/`limit`/`wire`/`protocol`）、`issue`、`part`、`index`、段文件内精确 `offset`、`footerOffset` 与全局 `compressedOffset`。末段封装结尾损坏时，`offset` 就是封装结尾的出错字节位置（如结尾标记首个不符字节或尾部 CRC 字段）。
- `--salvage yes` 改为成功返回报告：`failure` 给出导致退回的封装出错位置；`confirmed` 只含此前已完整核验段产生的收据、版本和帧记录；失败段产生的帧与观测单列在 `unconfirmed`（含推测解出的原文与跨段出处），两者绝不混作已收。
- 每段展开达到 8 MiB 上限时返回 `issue:"expansion-limit"` 并点名对应压缩段（严格模式返回码 2，salvage 报告同样标注），此前已核验段的收据与区间仍可在 `confirmed` 中复核。
- `bundle --save` 写出绑定清单摘要、各段 `name/bytes/hash`、收据链与展开前缀摘要的游标。之后篡改末段再用 `--cursor` 复算（建议配合 `--salvage yes`），`cursorCheck.matched` 为 `false`，`differences` 列出失效段与链差异，`revokedReceipts` 列出原来依赖该段的收据；当前结果不会保留任何依赖被篡改段的已确认观测。

`unpack`、`bundle-inspect` 是 `bundle` 的别名，`bundle-pack`、`compress` 是 `pack` 的别名。原有 `parts` 命令仍服务于未压缩日志的原始分片清单，与本压缩分段流程互不影响。`npm test` 覆盖跨段中文观测、结尾篡改、CRC 定位、哈希不符、8 MiB 上限和游标撤销；`npm run acceptance` 末尾会用实际命令走完同一套场景。
