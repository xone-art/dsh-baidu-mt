// dsh-baidu-mt client v3: settings panel for 百度机译通道.
// Talks to the host exclusively through SAME-ORIGIN DSH web-server routes
// (/__local/dsh-baidu-mt/*) — the old standalone 127.0.0.1:47613 server was
// blocked by browsers as cross-origin and had no authentication; both problems
// are gone with it. Every write here is a USER act (settings UI); per-session
// consent for restricted content is granted by the user on a native question
// card raised by the host tool itself, never from this panel.
window.__ModuleLoader__.load({
  id: 'dsh-baidu-mt',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    const SLOT = 'settings.section';
    const TRIGGER = 'x-dsh-baidu-mt';
    const BASE = '/__local/dsh-baidu-mt/';

    const DICTS = {
      en: {
        sectionLabel: 'Baidu Translate channel',
        credentialGroup: 'Credential',
        appidLabel: 'APP ID',
        secretLabel: 'Secret key',
        saveCredential: 'Save credential',
        current: 'Current',
        leaveBlank: 'leave blank to keep',
        modeGroup: 'Routing',
        modeLabel: 'Mode',
        modeFallback: 'Only content the AI cannot author itself goes to Baidu (default)',
        modeAll: 'Every translation may go to Baidu (restricted content still asks per session)',
        saveMode: 'Save mode',
        saveConcurrency: 'Save concurrency',
        concGroup: 'Concurrency',
        concLabel: 'Parallel channels',
        concHint: 'Basic tier parallel limit is 1; premium tier is 10.',
        concInvalid: 'Enter an integer between 1 and 100.',
        statusGroup: 'Status',
        refresh: 'Refresh',
        storage: 'Storage',
        version: 'Version',
        credentialState: 'Credential',
        configured: 'configured',
        missing: 'NOT configured',
        consentExplain: 'Batches claiming restricted content are first verified by an independent judge-model precheck: anything judged non-restricted is refused outright (no card bothers you). Only verified restricted batches raise the per-session confirmation card; one answer covers the whole session (asked again after a host restart). Every precheck, grant or decline lands in the local audit ledger. This panel cannot grant consent — by design.',
        auditRecent: 'Recent consent audits',
        noAudit: 'No records yet',
        saved: 'Saved ✓',
        loadFailed: 'Could not load status',
        saveFailed: 'Save failed',
        auditTypes: { grant: 'granted', decline: 'declined', error: 'error' },
      },
      zh: {
        sectionLabel: '百度机译通道',
        credentialGroup: '凭证',
        appidLabel: 'APP ID',
        secretLabel: '密钥',
        saveCredential: '保存凭证',
        current: '当前',
        leaveBlank: '留空不改',
        modeGroup: '路由',
        modeLabel: '模式',
        modeFallback: '仅 AI 翻译不了的内容走百度（默认）',
        modeAll: '全部翻译都允许走百度（受限内容仍会逐会话确认）',
        saveMode: '保存模式',
        saveConcurrency: '保存并发',
        concGroup: '并发',
        concLabel: '并发通道数',
        concHint: '基础版并行限制是1，高级版并行限制是10。',
        concInvalid: '请输入 1-100 的整数。',
        statusGroup: '状态',
        refresh: '刷新',
        storage: '存放位置',
        version: '版本',
        credentialState: '凭证',
        configured: '已配置',
        missing: '未配置',
        consentExplain: '声称受限的批次会先经独立评判模型预审查：判定非受限即直接拒绝（不会弹卡打扰你）；确属受限的批次才会在每个会话首次动用通道时向你弹原生确认卡，一次回答放行整个会话（宿主重启后再问）。每次预审查、许可或拒绝都记入本机审计台账。本面板不能替你授予许可——这是有意为之。',
        auditRecent: '最近的许可审计',
        noAudit: '暂无记录',
        saved: '已保存 ✓',
        loadFailed: '读取状态失败',
        saveFailed: '保存失败',
        auditTypes: { grant: '已许可', decline: '已拒绝', error: '出错' },
      },
    };

    async function callHost(action, options) {
      const opts = Object.assign({}, options, {
        credentials: 'same-origin',
        headers: Object.assign({ [TRIGGER]: action, 'content-type': 'application/json' }, (options && options.headers) || {}),
      });
      const res = await fetch(BASE + action, opts);
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch { /* non-JSON body */ }
      return { ok: res.ok, status: res.status, json, raw: text };
    }

    function Field(props) {
      const s = props.styles;
      return h('div', { style: s.row },
        h('span', { style: s.label }, props.label),
        props.control,
      );
    }

    function PolicyForm(props) {
      const t = props.translate;
      const localeCtx = props.localeCtx;
      const [policy, setPolicy] = React.useState(null);
      const [appid, setAppid] = React.useState('');
      const [secret, setSecret] = React.useState('');
      const [mode, setMode] = React.useState('fallback');
      const [msg, setMsg] = React.useState(null); // {kind:'ok'|'err', text}
      const [busy, setBusy] = React.useState(false);
      // Re-render when the active locale changes so labels stay fresh.
      const [, setLocaleTick] = React.useState(0);
      React.useEffect(() => {
        if (!localeCtx || typeof localeCtx.subscribe !== 'function') return undefined;
        return localeCtx.subscribe(() => setLocaleTick((x) => (x + 1) % 1000000));
      }, [localeCtx]);

      const refresh = React.useCallback(async (quiet) => {
        if (!quiet) setBusy(true);
        const r = await callHost('status');
        setBusy(false);
        if (!r.ok || !r.json || !r.json.ok) {
          setMsg({ kind: 'err', text: t('loadFailed') + ' HTTP ' + r.status + (r.json && r.json.error ? ': ' + r.json.error : '') });
          return;
        }
        setPolicy(r.json);
        setMode(r.json.mode === 'all' ? 'all' : 'fallback');
        setMsg(null);
      }, [t]);
      React.useEffect(() => { refresh(true); }, [refresh]);

      const saveCredential = async () => {
        if (!appid.trim() && !secret.trim()) return;
        setBusy(true);
        const r = await callHost('credential', { method: 'POST', body: JSON.stringify({ appid: appid.trim() || undefined, secret: secret.trim() || undefined }) });
        setBusy(false);
        if (r.ok && r.json && r.json.ok) {
          setPolicy(r.json); setAppid(''); setSecret('');
          setMsg({ kind: 'ok', text: t('saved') });
        } else {
          setMsg({ kind: 'err', text: t('saveFailed') + ' HTTP ' + r.status + (r.json && r.json.error ? ': ' + r.json.error : '') });
        }
      };

      const [conc, setConc] = React.useState('');
      const saveConcurrency = async () => {
        const n = Math.floor(Number(conc));
        if (!conc.trim() || !Number.isFinite(n) || n < 1 || n > 100) { setMsg({ kind: 'err', text: t('concInvalid') }); return; }
        setBusy(true);
        const r = await callHost('concurrency', { method: 'POST', body: JSON.stringify({ concurrency: n }) });
        setBusy(false);
        if (r.ok && r.json && r.json.ok) { setPolicy(r.json); setConc(''); setMsg({ kind: 'ok', text: t('saved') }); }
        else setMsg({ kind: 'err', text: t('saveFailed') + ' HTTP ' + r.status + (r.json && r.json.error ? ': ' + r.json.error : '') });
      };
      const saveMode = async () => {
        setBusy(true);
        const r = await callHost('mode', { method: 'POST', body: JSON.stringify({ mode }) });
        setBusy(false);
        if (r.ok && r.json && r.json.ok) {
          setPolicy(r.json);
          setMsg({ kind: 'ok', text: t('saved') });
        } else {
          setMsg({ kind: 'err', text: t('saveFailed') + ' HTTP ' + r.status + (r.json && r.json.error ? ': ' + r.json.error : '') });
        }
      };

      const s = {
        wrap: { padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: 620 },
        group: { display: 'flex', flexDirection: 'column', gap: '8px', padding: '10px 12px', borderRadius: 8, border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.25))' },
        groupTitle: { fontSize: 12, fontWeight: 600, opacity: 0.85 },
        row: { display: 'flex', alignItems: 'center', gap: '8px' },
        label: { minWidth: 88, fontSize: 12, color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,0.9))' },
        input: { flex: 1, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.3))', background: 'var(--dsw-alias-bg-sunken, rgba(127,127,127,0.08))', color: 'inherit', fontSize: 13 },
        btn: { padding: '6px 14px', borderRadius: 6, border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.3))', background: 'var(--dsw-alias-bg-raised, rgba(127,127,127,0.15))', color: 'inherit', cursor: 'pointer', fontSize: 13 },
        note: { fontSize: 12, opacity: 0.72, lineHeight: 1.55 },
        mono: { fontFamily: 'var(--dsw-font-mono, monospace)', fontSize: 12 },
        ok: { fontSize: 12, color: 'var(--dsw-alias-state-success-primary, #2e7d32)' },
        err: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #c62828)' },
      };

      const audits = policy && Array.isArray(policy.grantsRecent) ? policy.grantsRecent : [];
      const typeWord = (ty) => (t('auditTypes') && t('auditTypes')[ty]) || ty;

      return h('div', { style: s.wrap },
        // ---- credential group (user-only writes) ----
        h('div', { style: s.group },
          h('div', { style: s.groupTitle }, t('credentialGroup')),
          h(Field, { styles: s, label: t('appidLabel'), control: h('input', { style: s.input, placeholder: policy && policy.appidMasked ? t('current') + ' ' + policy.appidMasked + ' (' + t('leaveBlank') + ')' : t('appidLabel'), value: appid, onChange: (e) => setAppid(e.target.value) }) }),
          h(Field, { styles: s, label: t('secretLabel'), control: h('input', { style: s.input, type: 'password', placeholder: policy && policy.secretSet ? t('current') + ' **** (' + t('leaveBlank') + ')' : t('secretLabel'), value: secret, onChange: (e) => setSecret(e.target.value) }) }),
          h('div', { style: s.row },
            h('button', { type: 'button', style: s.btn, disabled: busy, onClick: saveCredential }, t('saveCredential')),
          ),
        ),
        // ---- routing mode ----
        h('div', { style: s.group },
          h('div', { style: s.groupTitle }, t('modeGroup')),
          h(Field, { styles: s, label: t('modeLabel'), control: h('select', { style: s.input, value: mode, onChange: (e) => setMode(e.target.value) },
            h('option', { value: 'fallback' }, t('modeFallback')),
            h('option', { value: 'all' }, t('modeAll')),
          ) }),
          h('div', { style: s.row },
            h('button', { type: 'button', style: s.btn, disabled: busy, onClick: saveMode }, t('saveMode')),
            h('button', { type: 'button', style: s.btn, disabled: busy, onClick: () => refresh(false) }, t('refresh')),
          ),
        ),
        // ---- concurrency group (user-set parallel channels) ----
        h('div', { style: s.group },
          h('div', { style: s.groupTitle }, t('concGroup')),
          h(Field, { styles: s, label: t('concLabel'), control: h('input', { style: s.input, type: 'number', min: 1, max: 100, step: 1, placeholder: policy && policy.concurrency ? t('current') + ': ' + policy.concurrency : '1-100', value: conc, onChange: (e) => setConc(e.target.value) }) }),
          h('div', { style: s.note }, t('concHint')),
          h('div', { style: s.row },
            h('button', { type: 'button', style: s.btn, disabled: busy, onClick: saveConcurrency }, t('saveConcurrency')),
          ),
        ),
        // ---- status ----
        h('div', { style: s.group },
          h('div', { style: s.groupTitle }, t('statusGroup')),
          policy
            ? h('div', { style: Object.assign({}, s.note, s.mono) },
                t('credentialState') + ': ' + (policy.credentialConfigured ? t('configured') : t('missing'))
                  + (policy.appidMasked ? ' (' + policy.appidMasked + ')' : ''),
              )
            : h('div', { style: s.note }, '…'),
          policy
            ? h('div', { style: Object.assign({}, s.note, s.mono) },
                t('storage') + ': ' + (policy.storage || '?') + ' · ' + t('concLabel') + ': ' + (policy.concurrency != null ? policy.concurrency : '?') + ' · ' + t('version') + ': ' + (policy.version || '?'),
              )
            : null,
          h('div', { style: s.note },
            t('auditRecent') + ': ',
            audits.length
              ? audits.map((a, i) => typeWord(a.type) + ' ' + String(a.session || '') + (i < audits.length - 1 ? ' · ' : ''))
              : t('noAudit'),
          ),
          h('div', { style: s.note }, t('consentExplain')),
          msg ? h('div', { style: msg.kind === 'ok' ? s.ok : s.err }, msg.text) : null,
        ),
      );
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.locale.register('baiduMt', 'en', DICTS.en);
        ctx.locale.register('baiduMt', 'zh', DICTS.zh);
        ctx.locale.register('baiduMt', 'zh-CN', DICTS.zh);
        const translate = ctx.locale.bind('baiduMt');
        ctx.slots.inject(SLOT, () =>
          ctx.slots.register(
            { name: SLOT, id: 'baidu-mt', order: 90, label: () => translate('sectionLabel') },
            (slotProps) => h(PolicyForm, Object.assign({}, slotProps, { translate, localeCtx: ctx.locale })),
          ),
        );
      },
    };
  },
});