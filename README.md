# dsh-baidu-mt · 百度机译通道

[![npm version](https://img.shields.io/npm/v/dsh-baidu-mt.svg)](https://www.npmjs.com/package/dsh-baidu-mt)

基于**用户自有百度翻译开放平台账号**的结构化文本机器翻译通道插件。

## 安装

前置条件：
- DeepSeek Harness **0.3.x**（`engines.dsh: ^0.3.0-rc.4`）；
- 你自己的[百度翻译开放平台](https://api.fanyi.baidu.com/)账号：创建应用得到 APP ID 与密钥（标准版有免费额度）。

**① 获取插件**（地址或命令，复制即用）：

| 途径 | 地址 / 命令 |
| --- | --- |
| npm 包页面 | <https://www.npmjs.com/package/dsh-baidu-mt> |
| 克隆源码 | `git clone https://github.com/xone-art/dsh-baidu-mt.git` |

**② 装进 DSH**（二选一）：
- 在 DSH **插件（Plugins）→ 添加插件（Add plugin）** 中选择上一步得到的 `dsh-baidu-mt` 目录；
- 或直接对你的 DSH 助手说一句「安装 dsh-baidu-mt 插件」，它会代为完成。

**③ 填凭证**：
1. 打开 **设置 → 百度机译通道**，填入你的 APP ID 与密钥（存入 DSH credentials 服务；任何工具参数都不经手密钥）。
2. 用 `baidu_mt_probe` 发一条小请求验证凭证与配额。
3. 在设置页选择路由模式：`fallback`（默认，通道专供助手无法亲自翻译的受限内容）或 `all`（放行普通批次）。mode 只能由你本人切换。

此后会话中出现 6 个 `baidu_mt_*` 工具，用法见下表与 `docs/DETAIL.md`。

## 边界契约
译文**生成者 = 用户的外部百度服务**。插件与助手只负责：备料、传输、结构校验、
机械清洗、精确优先合并。助手自身不撰写受限内容；本插件是此类内容的合规出口。

## 支持的文件格式
| 格式 | 口径 | 说明 |
| --- | --- | --- |
| `json`（自包含） | 键即原文，值为空/null/回显键 = 未翻译 | 兼容 MTool 平面导出；支持任意嵌套（对象叶）；数组元素与 `MTool_Meta*` 跳过 |
| `json`（配对） | `sourceFile` 提供原文树，运行文件为目标树 | 按属性路径对齐；目标缺失/空/回显的叶填译，缺失的键自动创建；已有真译文绝不覆盖 |
| `csv` / `tsv` | `columns="源列,目标列[,header]"`（默认 `0,1`） | RFC4180 引号解析与回填；`all:true` 可重译已填行（检查点仍去重计费） |
| `srt` | 字幕 cue 文本 | 时间轴/序号/非 cue 块原样保留；多行 cue 整块为单元 |
| `text` | 按非空行 | 空行、EOL 风格（LF/CRLF）、末尾换行原样保留 |

格式按扩展名或内容嗅探自动识别，`format` 参数可显式覆盖；`from`/`to` 可调翻译方向
（默认 `auto`→`zh`）。

## 流水线与门禁
1. **凭证检查**：credentials 服务记录 → 环境变量 → 旧文件回退；工具不接受密钥参数。
2. **模式硬门**：`fallback` 拒绝非受限批次（通道专供 AI 无法亲自翻译的内容）；`all` 放行普通批次。mode 只能由用户在设置页切换。
3. **受限声明预审查**：每个 `restricted=true` 批次先由独立评判模型抽样审查（≤30 条/≤3000 字符，按内容指纹缓存）；判定非受限 → 直接拒绝、不弹卡；通道缺失/调用失败/输出不可解析 → 最小信任拒绝（fail-closed）。布尔参数严格强制转换，字符串 `"False"` 永远不可能冒充 `true`。
4. **每会话原生确认**：确属受限的批次，会话首次调用弹原生确认卡（user-only，智能体无法代答/伪造）；一次放行整个会话，宿主重启后再问；子代理来源一律拒绝。
5. **翻译执行**：并行通道数由设置页持久配置（1-100，小字提醒基础版 1 / 高级版 10；`workers` 参数可单次覆盖），QPS 帽默认等于通道数（≤100，每通道每秒一发）、54003 自适应冷却、54004 配额枯竭即停、断点续传（检查点按原文缓存，跨格式通用，重复原文只付费一次）；运行报告含 `elapsedMs` 与 `peakInflight`（真实在途并发峰值）。
6. **结构校验分桶**：ok / degradedOk（控制码被整体丢弃、运行时视为可用的降级结果，单独计数；**合并期仍严格复验——ctrl 丢失者一律回退入台账，不出现在输出中**）/ quarantined（ctrl/换行/%占位符失配隔离）/ net-fail（网络重试耗尽）/ api-empty（HTTP 200 空回）。
7. **清洗与合并**：弯引号复位、全角感知的幻觉数字剔除（控制码令牌内部神圣不可侵）、反斜杠卫生；清洗后复验，失格者入回退台账；精确优先合并；原子写出（tmp+rename），底档不动。

## 凭证与隐私
- appid/secret 存于 **DSH credentials 服务**（记录 `dsh-baidu-mt/main`）；旧版 `~/.dsh/credentials/baidu-mt.json` 首次激活时自动迁移为 tombstone。
- 设置页（设置 → 百度机译通道）是凭证与 mode 的唯一写入口，经 DSH webServer 同源路由通信；分享插件时对方自填自己的密钥。
- 审计台账 `~/.dsh/credentials/baidu-mt.grants.jsonl` 记录每次预审查、许可、拒绝。
- 插件元数据与文档**不包含任何用户项目、翻译内容或来历信息**。

## 工具
| 工具 | 作用 |
| --- | --- |
| `baidu_mt_probe` | 一条小请求验凭证/配额（54001 签名、54003 限速、54004 配额） |
| `baidu_mt_policy` | **只读**掩码策略 + 最近审计事件 |
| `baidu_mt_run` | 翻译工作池：`file` + `format/sourceFile/columns/all/from/to` + `restricted/limit/workers/qps/ckptFile` |
| `baidu_mt_stats` | 检查点统计（缺失诚实报错）；`compact:true` 先去重压实 |
| `baidu_mt_merge` | 把检查点结果清洗+复验后精确优先应用到任意格式副本，原子写出 |
| `baidu_mt_workflow` | 一键 SOP：门禁 → 翻译 → 合并 → 完整性扫描 → 结构化报告 |

## 检查点语义
schema v2（每条带 `ts`）；加载器容忍 v1 并把毒记录（`ok:true` 空译文）规范化为不可信；
胜者规则唯一：last-ok-wins，失败记录保留首条占位。

## 实测注意事项（百度 API 通识）
- 签名必须 `md5(APPID + q + salt + 密钥)`——漏 APPID 前缀 = 54001。
- `from='auto'`, `to='zh'` 最稳——显式 `from='ja'` 可能被某些账户拒（58001）。
- 送译用**原样文本**：私用区哨兵字符会投毒接口。
- 源文含中文前缀会让 auto 检出 zh → zh→zh 空回；喂纯原文。
- 54003 = 限速（自适应退避）；54004 = 配额枯竭（整批即停，断点可续）。
- JS 空数组 truthy：成功判定必须 `probs.length === 0`。
- 百度可能对敏感内容直接空回（计入 api-empty）：该通道无法强译，此类条目需另寻出路。
- 工具文件参数请传**绝对路径**：相对路径按宿主进程工作目录解析（并非会话工作区）。
- CSV/TSV 忘传 header token 时表头行会被当作数据行（目标列为空时甚至会被送译）。
- 测试命令勿带目录参数（Node 24 下 `tests/` 形式会报 MODULE_NOT_FOUND），裸 `node --test` 即可。

## 测试与升级
```
node --test        # 31 项黄金夹具（npm test）
```
本地链接安装；文件变更后 `set_plugin {target:'include:baidu-mt-tools', enabled:true}`
触发 recompose；若怀疑模块未换新，用 禁用→启用 完整循环强制重载（以版本号为准绳）。

## 许可证

[MIT](LICENSE) © xone-art
