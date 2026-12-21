// dsh-baidu-mt client: settings form for 补译小灶 · 百度机译通道.
// Talks to the host plugin's localhost policy server (127.0.0.1:POLICY_PORT).
// Writes here are USER acts (settings UI): credentials/mode/consent persist to
// ~/.dsh/credentials/baidu-mt.json on the user's own machine (share-safe).
window.__ModuleLoader__.load({
  id: 'dsh-baidu-mt',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const PORT = 47613;
    const base = 'http://127.0.0.1:' + PORT + '/baidu-mt/policy';

    async function readJson(r) {
      const text = await r.text();
      try { return { ok: r.ok, json: JSON.parse(text), raw: text }; }
      catch { return { ok: r.ok, json: null, raw: text }; }
    }

    function PolicyForm() {
      const [policy, setPolicy] = React.useState(null);
      const [appid, setAppid] = React.useState('');
      const [secret, setSecret] = React.useState('');
      const [mode, setMode] = React.useState('fallback');
      const [consent, setConsent] = React.useState(false);
      const [msg, setMsg] = React.useState('');
      const [busy, setBusy] = React.useState(false);

      const refresh = React.useCallback(async () => {
        try {
          const r = await fetch(base, { cache: 'no-store' });
          const res = await readJson(r);
          if (!res.ok || !res.json) { setMsg('设置服务 HTTP ' + r.status + '：' + (res.raw || '').slice(0, 90)); return; }
          setPolicy(res.json);
          setMode(res.json.mode || 'fallback');
          setConsent(!!res.json.consent);
        } catch (e) {
          setMsg('无法连接设置服务：' + (e && e.message ? e.message : e) + '（插件重载后可重试；也可直接编辑凭证文件）');
        }
      }, []);
      React.useEffect(() => { refresh(); }, [refresh]);

      const save = async () => {
        setBusy(true); setMsg('');
        try {
          const body = { mode };
          if (appid.trim()) body.appid = appid.trim();
          if (secret.trim()) body.secret = secret.trim();
          body.consent = !!consent;
          if (consent) body.note = 'settings-ui';
          const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
          const res = await readJson(r);
          if (res.ok && res.json && res.json.ok) { setPolicy(res.json.policy); setMsg('已保存 ✓'); setAppid(''); setSecret(''); }
          else setMsg('保存失败 HTTP ' + r.status + '：' + ((res.json && JSON.stringify(res.json)) || res.raw || '').slice(0, 110));
        } catch (e) {
          setMsg('保存失败：' + (e && e.message ? e.message : e));
        }
        setBusy(false);
      };

      const s = {
        wrap: { padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: '10px', maxWidth: 560 },
        row: { display: 'flex', alignItems: 'center', gap: '8px' },
        label: { minWidth: 88, fontSize: 12, opacity: 0.75 },
        input: { flex: 1, padding: '6px 8px', borderRadius: 6, border: '1px solid var(--dsw-alias-border, #444)', background: 'var(--dsw-alias-bg-sunken, rgba(127,127,127,0.08))', color: 'inherit' },
        btn: { padding: '6px 14px', borderRadius: 6, border: '1px solid var(--dsw-alias-border, #444)', background: 'var(--dsw-alias-bg-raised, rgba(127,127,127,0.15))', color: 'inherit', cursor: 'pointer' },
        note: { fontSize: 12, opacity: 0.7, lineHeight: 1.5 },
        err: { fontSize: 12, color: '#d66' },
      };

      return h('div', { style: s.wrap },
        h('div', { style: s.row },
          h('span', { style: s.label }, 'APP ID'),
          h('input', { style: s.input, placeholder: policy && policy.appid ? '当前：' + policy.appid + '（留空不改）' : '填入你的百度 APP ID', value: appid, onChange: (e) => setAppid(e.target.value) }),
        ),
        h('div', { style: s.row },
          h('span', { style: s.label }, '密钥'),
          h('input', { style: s.input, type: 'password', placeholder: policy && policy.secretSet ? '当前：' + policy.secretMasked + '（留空不改）' : '填入你的百度密钥', value: secret, onChange: (e) => setSecret(e.target.value) }),
        ),
        h('div', { style: s.row },
          h('span', { style: s.label }, '路由开关'),
          h('select', { style: s.input, value: mode, onChange: (e) => setMode(e.target.value) },
            h('option', { value: 'fallback' }, '仅 AI 翻译不了的内容走百度（默认）'),
            h('option', { value: 'all' }, '全部翻译走百度'),
          ),
        ),
        h('div', { style: s.row },
          h('span', { style: s.label }, '同意门'),
          h('button', {
            type: 'button', role: 'switch', 'aria-checked': !!consent, style: s.btn,
            onClick: () => setConsent(!consent),
          }, consent ? '已同意：受限内容可经百度' : '未同意：受限内容不走百度'),
        ),
        h('div', { style: s.row },
          h('button', { type: 'button', style: s.btn, disabled: busy, onClick: save }, busy ? '保存中…' : '保存设置'),
          h('button', { type: 'button', style: s.btn, onClick: refresh }, '刷新状态'),
        ),
        msg ? h('div', { style: s.err }, msg) : null,
        h('div', { style: s.note },
          policy
            ? ('当前策略：mode=' + policy.mode + '，consent=' + String(policy.consent) + (policy.consentAt ? '（' + policy.consentAt + '）' : '') + '；凭证文件 ' + (policy.file || ''))
            : '读取中…',
          h('br'),
          '凭证只存本机 ~/.dsh/credentials/baidu-mt.json，不进插件包体；分享他人时对方自行填写自己的密钥。同意门为 user-only：仅此处或会话中你亲口同意后方可记录。',
        ),
      );
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config', key: 'dsh-baidu-mt',
        }, PolicyForm));
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section', id: 'baidu-mt', order: 90, label: '补译小灶 · 百度机译',
        }, PolicyForm));
      },
    };
  },
});