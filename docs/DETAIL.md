# 补译小灶 · 百度机译通道（dsh-baidu-mt）

## 边界契约
译文生成者 = 用户自有百度翻译服务。插件/助手只负责：备料、传输、结构校验、机械清洗、精翻优先合并。受限内容（成人/非自愿情节等助手不亲自撰写者）仅在用户同意门开启后走百度通道。

## 凭证与策略文件
`~/.dsh/credentials/baidu-mt.json`（包体之外，分享安全）：
```json
{ "appid": "...", "secret": "...", "mode": "fallback", "consent": false, "consentAt": null }
```
- `mode='all'`：所有翻译都走百度。
- `mode='fallback'`（默认）：百度只服务助手不能亲自翻译的内容；且需 `consent=true`（用户在会话中明确同意后经 `baidu_mt_policy set-consent` 记录，或未来设置界面勾选）。同意为 user-only 权限，工具只读不伪造。
- 分享插件给他人：对方在自己的机器填自己的 appid/secret 即可，包体内不含任何密钥。

## 一键 SOP（baidu_mt_workflow）
把《NTRly 汉化战役》的经验固化为单次调用：策略门 → 分批喂百度（断点续传 / 并发 worker / 全局 QPS 帽 / 配额即停）→ 统计 → 精翻优先合并（已有真译文绝不覆盖）+ 机械清洗（弯引号复位、色码令牌外幻觉数字剔除、反斜杠卫生）+ 复验回退账本 → 结构完整性扫描 → 结构化报告。换会话后无需重学：直接调用即可逐批推进。

## 实测勘误表（勿再踩）
- 签名必须 `md5(APPID + q + salt + 密钥)`（漏 APPID 前缀 = 54001）。
- `from='auto'`, `to='zh'`（显式 `from='ja'` 会被某些账户拒 58001）。
- 送译用原样文本：私用区哨兵字符会投毒接口。
- 源文含中文前缀会让 auto 检出 zh → 空回；喂纯原文。
- 54003 = 限速（退避重试）；54004 = 配额枯竭（整批即停，断点可续）。
- JS 空数组 truthy：成功判定必须 `probs.length === 0`。

## 账本位置
- 断点：`<workFile>.baidu_ckpt.jsonl`
- 隔离/回退：`<outFile>.reverts.json` 等
- 战役总报告：工作区 `ntr_tr/work/FINAL_REPORT.md`