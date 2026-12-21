# dsh-baidu-mt

DeepSeek Harness 插件：把 MTool 式游戏文本（key→译文 JSON）经**用户自有百度翻译 API**
机译补全的"边界安全外包通道"。

## 边界契约（重要）
译文**生成者 = 用户的外部百度服务**；插件与助手只负责：备料、传输、结构校验、
机械清洗、精翻优先合并。助手自身不撰写受限内容；本插件是此类内容的合法出口。

## 凭证解析顺序
1. 工具调用参数 `appid` / `secret`（单次覆盖）
2. 环境变量 `BAIDU_MT_APPID` / `BAIDU_MT_SECRET`
3. 凭证文件 `~/.dsh/credentials/baidu-mt.json`：`{"appid": "...", "secret": "..."}`
   （当前已预填用户的 APPID 与密钥；可随时改文件或重置密钥后同步此处。）

## 工具
| 工具 | 作用 |
| --- | --- |
| `baidu_mt_probe` | 一条小请求验凭证/配额状态（返回 ok/sample 或错误码） |
| `baidu_mt_run` | 翻译文件中未译条目（值空或 ==键）：并发 worker + 全局 QPS 帽(≤10)、断点续传 `<file>.baidu_ckpt.jsonl`、逐条结构校验与隔离账本、54004 配额枯竭即停 |
| `baidu_mt_stats` | 查看某文件断点统计（ok/隔离/空回/unique） |
| `baidu_mt_merge` | 精翻优先合并（已有真译文绝不覆盖）+ 机械清洗（弯引号复位、色码令牌外幻觉数字剔除、反斜杠卫生）+ 复验回退账本；写出新文件，不动底档 |

## 实测勘误表（2026-12-21 战役遗产，勿再踩）
- 签名必须 `md5(APPID + q + salt + 密钥)`——漏 APPID 前缀 = 54001。
- `from='auto'`, `to='zh'`——显式 `from='ja'` 会被某些账户拒（58001）。
- 送译用**原样文本**：私用区哨兵字符会投毒百度接口。
- 源文含中文前缀会让 auto 检出 zh → zh→zh 空回；喂纯原文。
- 54003 = 限速（退避重试）；54004 = 配额枯竭（整批即停，断点可续）。
- JS 空数组 truthy：判定成功必须 `probs.length === 0`，不是 `!probs`。

## 安装
`dsh plugin --profile web add <本目录绝对路径>`（本地 checkout 亦可经 plugin_manager install_bundle）。
安装后需 DSH 重启/热重载才会把四个工具注入会话。