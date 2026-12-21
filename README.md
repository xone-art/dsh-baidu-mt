# dsh-baidu-mt v3.0.0

DeepSeek Harness 插件：把 MTool 式游戏文本（key→译文 JSON）经**用户自有百度翻译 API**
机译补全的"边界安全外包通道"。

## 边界契约（重要）
译文**生成者 = 用户的外部百度服务**；插件与助手只负责：备料、传输、结构校验、
机械清洗、精翻优先合并。助手自身不撰写受限内容；本插件是此类内容的合法出口。

## v3 变更一览（2026-12-21 优化）
1. **同意门重造：每会话原生确认**。受限批次（`restricted=true`）在每个会话首次
   调用时，由插件直接向用户弹原生确认卡（`userQuestions.ask`）——用户亲答才生效，
   智能体无法代答、无法伪造；同意后本会话畅通，宿主重启后再问。每次许可/拒绝/
   错误都追加写入 `~/.dsh/credentials/baidu-mt.grants.jsonl` 审计台账。
   子代理来源的受限调用一律拒绝（问题服务对 delegated caller 说不）。
   普通批次由 mode 硬性把关：`fallback` 拒绝（通道专供受限内容）、`all` 放行；
   受限内容在两种模式下都要过这道门。
   `restricted` 声明本身不再被轻信：每个受限批次先由独立评判模型做抽样预审查
   （≤30 条 / ≤3000 字符，消耗少量 token，结果按内容指纹缓存）；判定非受限 →
   直接拒绝、不弹卡；预审查通道不可用或输出不可解析 → 按最小信任原则拒绝
   （fail-closed）。布尔参数严格强制转换（core.asBool）——字符串 "False"
   永远不可能再冒充 true。每次预审查与许可/拒绝都写入审计台账。
2. **凭证迁入 DSH credentials 服务**。记录键 `dsh-baidu-mt/main`；旧文件
   `~/.dsh/credentials/baidu-mt.json` 在激活时一次性迁移（写后校验成功才落
   tombstone，不留秘密副本）。无 credentials 服务的配置（headless）自动回退旧文件。
   解析顺序：credentials 记录 → 环境变量 → 旧文件。
3. **设置面板改走同源路由**。`/__local/dsh-baidu-mt/{status,credential,mode}`
   注册在 DSH webServer 上，前端相对路径 fetch；旧的 127.0.0.1:47613 自建桥
   （跨源被浏览器拦截、且零认证）整体退役。路由要求自定义触发头
   `x-dsh-baidu-mt`（强制 CORS 预检）且 Origin 存在时必须与请求 Host 一致。
4. **工具面收紧**。`appid/secret` 不再是任何工具的参数（密钥永不进会话日志与
   UI 卡片）；`baidu_mt_policy` 变为只读（改 mode/凭证是设置页的用户行为，
   智能体工具无权更改策略）；`presentCall` 对密钥形状字段一律打码。
5. **质量修复**（详见下节与 `tests/core.test.js` 黄金夹具，17 项全绿）：
   - 数字擦除全角感知：`３つ→3个` 这类合法转换不再被误杀；
   - `ctrl-dropped` 单列 **degraded** 桶单独计数汇报，不再混入 ok；
   - `net-fail`（重试耗尽）与 `api-empty`（HTTP 200 空回，常见于内容过滤）区分；
   - `readSrcs` 与 `runMerge` 共用唯一"未翻译"谓词 `isUntranslated`
     （undefined/null/空串/==键；空白串视为既有译文，绝不覆盖）；
   - 检查点 schema v2：带 `ts`；加载器容忍 v1 并把毒记录（`ok:true` 空 dst）
     规范化为不可信；胜者规则唯一化（last-ok-wins，失败记录保留首条占位）；
   - `statsOf` 对缺失检查点报 `checkpoint-not-found` + 解析路径，不再静默全零；
   - `compactCkpt` 去重压实（原子写）；`runMerge` 原子写（tmp+rename）；
   - 54003 限速自适应冷却（指数退避，封顶 30s），54004 配额枯竭整批即停；
   - 清除死代码（`stats.append?.` 等）。

## 工具
| 工具 | 作用 |
| --- | --- |
| `baidu_mt_probe` | 一条小请求验凭证/配额状态（ok/sample 或错误码；54001 签名、54003 限速、54004 配额） |
| `baidu_mt_policy` | **只读**：掩码策略 + 最近许可审计；改 mode/凭证请去设置页 |
| `baidu_mt_run` | 翻译未译条目：并发 worker + 全局 QPS 帽(≤10)、断点续传（`<file>.baidu_ckpt.jsonl` 或显式 `ckptFile`）、逐条结构校验、degraded/net-fail/api-empty 分桶、配额即停；`restricted=true` 触发每会话原生确认 |
| `baidu_mt_stats` | 检查点统计（诚实报告缺失）；`compact:true` 先压实再报 |
| `baidu_mt_merge` | 精翻优先合并 + 机械清洗 + 复验回退账本；原子写出新文件，不动底档 |
| `baidu_mt_workflow` | 一键 SOP：凭证检查 → 同意门 → 分批翻译 → 合并 → 完整性扫描 → 结构化报告 |

## 实测勘误表（2026-12-21 战役遗产，勿再踩）
- 签名必须 `md5(APPID + q + salt + 密钥)`——漏 APPID 前缀 = 54001。
- `from='auto'`, `to='zh'`——显式 `from='ja'` 会被某些账户拒（58001）。
- 送译用**原样文本**：私用区哨兵字符会投毒百度接口。
- 源文含中文前缀会让 auto 检出 zh → zh→zh 空回；喂纯原文。
- 54003 = 限速（退避重试）；54004 = 配额枯竭（整批即停，断点可续）。
- JS 空数组 truthy：判定成功必须 `probs.length === 0`，不是 `!probs`。
- 百度对强露骨内容可能直接空回（计入 api-empty）：该通道无法强译，此类条目应另寻出路。

## 测试
```
node --test tests/        # 或 npm test（需 Node ≥ 18）
```
黄金夹具覆盖：签名拼接序、结构校验、全角数字清洗、ctrl 令牌内部神圣性、
反斜杠卫生、degraded/net-fail/api-empty 分桶、检查点胜者规则与毒记录规范化、
压实、精翻优先合并（含回退账本与原子写）、同意门判定矩阵。

## 安装 / 升级
本地目录链接安装（`plugin_manager install_bundle` / `dsh plugin add`）。升级已装插件：
磁盘文件变更后调用 `set_plugin {target:'baidu-mt-tools', enabled:true}` 触发 recompose
即可热重载，无需重启。首次以 v3 激活时会自动完成旧凭证文件迁移。