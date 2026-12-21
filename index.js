// dsh-baidu-mt v3.0.0 — 补译小灶 · 百度机译通道 (host layer)
// BOUNDARY CONTRACT: translation GENERATION happens on the USER'S OWN external
// Baidu Translate service (user-supplied credential). The plugin only prepares
// inputs, transports requests, validates structure, cleans MT artifacts and
// merges results (precise-first). Never used for authoring restricted content.
//
// CONSENT MODEL (v3 — per-session interactive confirmation):
//   * restricted content (restricted=true) requires a grant for the CALLING
//     session. The first gated call of a session raises a NATIVE user question
//     (ctx.userQuestions.ask): the user answers directly on a question card, so
//     the agent can neither answer nor fabricate the consent. Decline — or a
//     missing question channel — blocks the call.
//   * grants live for the host-process lifetime; after a restart the session
//     asks again. Every outcome is appended to ~/.dsh/credentials/baidu-mt.grants.jsonl.
//   * ordinary content is not gated. mode (all/fallback) is routing GUIDANCE
//     set by the USER in the settings page — no agent tool can change it.
//
// STORAGE (v3): appid/secret live in the DSH credentials service (record
//   'dsh-baidu-mt/main'). The legacy ~/.dsh/credentials/baidu-mt.json is
//   migrated once at activation and then becomes a tombstone. Compositions
//   without a credentials service (headless) keep using the legacy file.
//
// SETTINGS TRANSPORT (v3): same-origin routes on the DSH web server
//   (/__local/dsh-baidu-mt/*) replace the old standalone 127.0.0.1:47613
//   server — browsers blocked it as cross-origin and it had no authentication.
//   Routes require a custom trigger header (forces CORS preflight) and an
//   Origin whose host matches the request host when present.
import fs from 'node:fs';
import path from 'node:path';
import * as core from './core.js';

const RECORD_KEY = 'dsh-baidu-mt/main';
const TRIGGER_HEADER = 'x-dsh-baidu-mt';
const ALLOW_LABEL = '允许（本会话）';
const DECLINE_LABEL = '拒绝';

const textRender = (_args, value) => [{ type: 'text', text: value }];
export const inject = ['tools'];

// Redact anything credential-shaped from UI action cards, forever.
const SECRET_KEYS = /^(appid|secret|token|password|apikey|api_key|key)$/i;
function safeRaw(a) {
  if (!a || typeof a !== 'object') return a;
  const o = {};
  for (const [k, v] of Object.entries(a)) o[k] = SECRET_KEYS.test(k) ? '****' : v;
  return o;
}

function ckptFor(file) { return file + '.baidu_ckpt.jsonl'; }

function readSrcs(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const srcs = [];
  for (const [k, v] of Object.entries(data)) {
    if (k.startsWith('MTool_Meta')) continue;
    const sv = (v === undefined || v === null) ? v : String(v);
    if (core.isUntranslated(sv, k)) srcs.push(k);
  }
  return { srcs, total: Object.keys(data).length };
}

export function apply(ctx, config = {}) {
  void config; // tunables arrive per call (workers/qps/limit); defaults live in core.js

  // ---------- storage layer: credentials record -> env -> legacy file --------
  function credentialsService() {
    try { return ctx.get('credentials') || null; } catch { return null; }
  }
  function readLegacy() {
    try { return JSON.parse(fs.readFileSync(core.credFilePath(), 'utf8')); } catch { return {}; }
  }
  function writeLegacy(patch) {
    const fp = core.credFilePath();
    const np = { ...readLegacy(), ...patch };
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, JSON.stringify(np, null, 2));
    return np;
  }
  async function readRecordPayload() {
    const c = credentialsService();
    if (!c) return null;
    try {
      const rec = await c.readRecord(RECORD_KEY);
      return rec && rec.payload ? rec.payload : null;
    } catch { return null; }
  }
  async function writeRecordPayload(payload) {
    const c = credentialsService();
    if (!c) return false;
    try {
      await c.modifyRecord(RECORD_KEY, async () => ({ kind: 'grant', payload }));
      return true;
    } catch (e) {
      console.log('[dsh-baidu-mt] credentials record write failed: ' + (e && e.message));
      return false;
    }
  }
  async function resolvePolicy() {
    const rec = await readRecordPayload();
    const legacy = readLegacy();
    const appid = (rec && rec.appid) || process.env.BAIDU_MT_APPID || legacy.appid || '';
    const secret = (rec && rec.secret) || process.env.BAIDU_MT_SECRET || legacy.secret || '';
    const rawMode = (rec && rec.mode) || legacy.mode;
    const mode = rawMode === 'all' ? 'all' : 'fallback';
    const storage = rec ? 'credentials-record'
      : (legacy.appid ? 'legacy-file' : (process.env.BAIDU_MT_APPID ? 'env' : 'none'));
    return { appid, secret, mode, storage };
  }
  async function saveCredentialFields(fields) {
    const cur = await resolvePolicy();
    const appid = fields.appid || cur.appid;
    const secret = fields.secret || cur.secret;
    if (!appid || !secret) return { ok: false, message: 'appid and secret are both required' };
    const payload = { appid, secret, mode: cur.mode };
    if (await writeRecordPayload(payload)) return { ok: true, storage: 'credentials-record' };
    writeLegacy(payload);
    return { ok: true, storage: 'legacy-file' };
  }
  async function saveMode(mode) {
    if (mode !== 'all' && mode !== 'fallback') return { ok: false, message: 'mode must be all|fallback' };
    const cur = await resolvePolicy();
    const payload = { appid: cur.appid, secret: cur.secret, mode };
    const wrote = await writeRecordPayload(payload);
    if (!wrote) writeLegacy({ mode });
    return { ok: true, mode, storage: wrote ? 'credentials-record' : 'legacy-file' };
  }
  function maskedView(p) {
    return {
      credentialConfigured: !!(p.appid && p.secret),
      appidMasked: p.appid ? p.appid.slice(0, 4) + '****' + p.appid.slice(-4) : null,
      secretSet: !!p.secret,
      mode: p.mode,
      storage: p.storage,
      version: core.PLUGIN_VERSION,
    };
  }

  // One-time migration: legacy JSON file -> credentials record, verified, then
  // the old file becomes a tombstone (no secret backup copies are left behind).
  ctx.effect(() => {
    (async () => {
      const c = credentialsService();
      if (!c) return;
      try {
        const existing = await c.readRecord(RECORD_KEY);
        if (existing && existing.payload && existing.payload.appid) return;
        const fp = core.credFilePath();
        if (!fs.existsSync(fp)) return;
        let legacy;
        try { legacy = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { return; }
        if (!legacy.appid || !legacy.secret) return;
        const payload = { appid: String(legacy.appid), secret: String(legacy.secret), mode: legacy.mode === 'all' ? 'all' : 'fallback' };
        await c.modifyRecord(RECORD_KEY, async () => ({ kind: 'grant', payload }));
        const verify = await c.readRecord(RECORD_KEY);
        if (!verify || !verify.payload || verify.payload.appid !== payload.appid || verify.payload.secret !== payload.secret) {
          console.log('[dsh-baidu-mt] legacy migration verification failed; legacy file kept untouched');
          return;
        }
        fs.writeFileSync(fp, JSON.stringify({
          migratedAt: new Date().toISOString(),
          migratedTo: 'credentials:' + RECORD_KEY,
          note: 'appid/secret moved into the DSH credentials store; mode travels with the record.',
        }, null, 2));
        console.log('[dsh-baidu-mt] migrated legacy credential file into credentials record ' + RECORD_KEY);
      } catch (e) {
        console.log('[dsh-baidu-mt] legacy migration skipped: ' + (e && e.message));
      }
    })();
    return () => {};
  });

  // ---------- per-session consent gate --------------------------------------
  const grants = new Map();      // sessionId -> { grantedAt }
  const pendingAsks = new Map(); // sessionId -> Promise<boolean> (dedupe concurrent asks)

  function appendAudit(entry) {
    try {
      const fp = core.grantsLedgerPath();
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.appendFileSync(fp, JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
    } catch (e) {
      console.log('[dsh-baidu-mt] audit append failed: ' + (e && e.message));
    }
  }
  function auditTail(n) {
    try {
      const fp = core.grantsLedgerPath();
      if (!fs.existsSync(fp)) return [];
      return fs.readFileSync(fp, 'utf8').split('\n').filter(Boolean).slice(-n).map((l) => {
        try {
          const e = JSON.parse(l);
          return { type: e.type, at: e.at, session: String(e.sessionId || '').slice(0, 8) };
        } catch { return null; }
      }).filter(Boolean);
    } catch { return []; }
  }
  function currentAgent() {
    try {
      const a = ctx.get('agents');
      return a && typeof a.currentInitiator === 'function' ? a.currentInitiator() : null;
    } catch { return null; }
  }

  // Raises the native question card; resolves ONLY through the user's answer.
  async function ensureSessionConsent(taskLabel) {
    const agent = currentAgent();
    const sid = agent && agent.id;
    if (!sid) return { ok: false, blocked: 'no-session', message: '无法识别发起会话（没有 initiator 边界），受限内容调用被拒绝。' };
    if (grants.has(sid)) return { ok: true, sessionId: sid };
    if (pendingAsks.has(sid)) {
      const granted = await pendingAsks.get(sid);
      return granted
        ? { ok: true, sessionId: sid }
        : { ok: false, blocked: 'consent-declined', sessionId: sid, message: '本会话先前已拒绝过百度通道确认；如需再次考虑，请重新发起调用。' };
    }
    const uq = ctx.get('userQuestions');
    if (!uq || typeof uq.ask !== 'function') {
      return { ok: false, blocked: 'no-question-channel', sessionId: sid, message: '当前配置缺少 userQuestions 服务，无法向你发起确认；受限内容调用被拒绝。' };
    }
    const promise = (async () => {
      try {
        const answer = await uq.ask({
          questions: [{
            id: 'baidu-mt-session-consent',
            header: '补译小灶 · 百度机译',
            question: '会话 ' + String(sid).slice(0, 8) + '… 请求动用百度翻译通道处理受限内容（' + taskLabel + '）。\n\n'
              + '允许：本会话后续调用不再询问（宿主重启后会再问一次）。\n'
              + '拒绝：本次调用被阻止。\n'
              + '每一次许可与否都会写入本机审计台账。',
            options: [
              { label: ALLOW_LABEL, description: '仅本会话有效；许可会记入审计台账' },
              { label: DECLINE_LABEL, description: '本次调用被阻止；之后可重新发起以再次询问' },
            ],
          }],
          agent,
        });
        const item = answer && answer.answers && answer.answers[0];
        const granted = !!(item && Array.isArray(item.selected) && item.selected.some((s) => String(s).trim() === ALLOW_LABEL));
        if (granted) grants.set(sid, { grantedAt: new Date().toISOString() });
        appendAudit({ type: granted ? 'grant' : 'decline', sessionId: String(sid), via: 'native-question', task: taskLabel });
        return granted;
      } catch (e) {
        const code = (e && e.code) || '';
        appendAudit({ type: 'error', sessionId: String(sid), via: 'native-question', task: taskLabel, code: String(code || (e && e.message) || e) });
        const err = new Error(String((e && e.message) || e));
        err.blockedCode = code === 'DELEGATED_CALLER' ? 'subagent-origin'
          : code === 'ASK_ABORTED' ? 'consent-aborted' : 'consent-error';
        if (err.blockedCode === 'subagent-origin') err.message = '子代理不能代主会话请求百度通道许可；请由主会话发起本次调用。';
        throw err;
      } finally {
        pendingAsks.delete(sid);
      }
    })();
    pendingAsks.set(sid, promise);
    try {
      const granted = await promise;
      return granted
        ? { ok: true, sessionId: sid }
        : { ok: false, blocked: 'consent-declined', sessionId: sid, message: '你拒绝了本会话使用百度通道的许可，调用被阻止。' };
    } catch (e) {
      return { ok: false, blocked: (e && e.blockedCode) || 'consent-error', sessionId: sid, message: String((e && e.message) || e) };
    }
  }

  // Credential check first (fail fast), then the consent gate for restricted work.
  async function admitCall(args) {
    const p = await resolvePolicy();
    if (!p.appid || !p.secret) {
      return { ok: false, blocked: 'no-credential', message: '尚未配置百度凭证：请在 设置 → 补译小灶 · 百度机译 填入 appid 与密钥。', policy: maskedView(p) };
    }
    if (args && args.restricted) {
      const label = path.basename(String(args.file || args.workFile || 'batch'));
      const consent = await ensureSessionConsent(label);
      if (!consent.ok) return consent;
    }
    return { ok: true, policy: p, sessionId: currentAgent()?.id ? String(currentAgent().id).slice(0, 8) : null };
  }

  // ---------- settings routes on the DSH web server (same-origin) ------------
  // webServer may not be mounted yet when this plugin activates on a cold
  // start — a one-shot ctx.get('webServer') then skipped registration forever
  // (observed live as 404/405 from the static fallback). Attach as soon as the
  // service appears, polling briefly; the agent tools keep working either way.
  ctx.effect(() => {
    const json = (res, status, body) => {
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(body));
    };
    // The Desktop webview may omit Sec-Fetch-Site, so same-origin cannot be
    // required outright. Cross-site abuse stays blocked: the custom trigger
    // header forces a CORS preflight this route never grants, and any Origin
    // present must match the request host.
    const admitted = (req, res, action) => {
      if (req.headers.origin) {
        try {
          if (new URL(req.headers.origin).host !== req.headers.host) { json(res, 403, { ok: false, error: 'origin-mismatch' }); return false; }
        } catch { json(res, 403, { ok: false, error: 'bad-origin' }); return false; }
      }
      if (req.headers[TRIGGER_HEADER] !== action) { json(res, 403, { ok: false, error: 'missing-trigger-header' }); return false; }
      return true;
    };
    const readBody = (req, limit = 65536) => new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body-too-large')); req.destroy(); return; } chunks.push(c); });
      req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(e); } });
      req.on('error', reject);
    });
    const disposers = [];
    let stopped = false;
    let pollTimer = null;
    const attach = (ws) => {
      try {
        disposers.push(ws.register({
          kind: 'exact', path: '/__local/dsh-baidu-mt/status', auth: 'anonymous',
          handler: async (req, res) => {
            if (req.method !== 'GET') { res.setHeader('Allow', 'GET'); json(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
            if (!admitted(req, res, 'status')) return;
            const p = await resolvePolicy();
            json(res, 200, { ok: true, ...maskedView(p), grantsRecent: auditTail(5) });
          },
        }));
        disposers.push(ws.register({
          kind: 'exact', path: '/__local/dsh-baidu-mt/credential', auth: 'anonymous',
          handler: async (req, res) => {
            if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); json(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
            if (!admitted(req, res, 'credential')) return;
            let body;
            try { body = await readBody(req); } catch (e) { json(res, 400, { ok: false, error: String((e && e.message) || e) }); return; }
            const appid = typeof body.appid === 'string' && body.appid.trim() ? body.appid.trim() : null;
            const secret = typeof body.secret === 'string' && body.secret.trim() ? body.secret.trim() : null;
            if (!appid && !secret) { json(res, 400, { ok: false, error: 'nothing-to-save' }); return; }
            const r = await saveCredentialFields({ appid, secret });
            if (!r.ok) { json(res, 400, { ok: false, error: r.message }); return; }
            json(res, 200, { ok: true, ...(maskedView(await resolvePolicy())) });
          },
        }));
        disposers.push(ws.register({
          kind: 'exact', path: '/__local/dsh-baidu-mt/mode', auth: 'anonymous',
          handler: async (req, res) => {
            if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); json(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
            if (!admitted(req, res, 'mode')) return;
            let body;
            try { body = await readBody(req); } catch (e) { json(res, 400, { ok: false, error: String((e && e.message) || e) }); return; }
            const r = await saveMode(typeof body.mode === 'string' ? body.mode.trim() : '');
            if (!r.ok) { json(res, 400, { ok: false, error: r.message }); return; }
            json(res, 200, { ok: true, ...(maskedView(await resolvePolicy())) });
          },
        }));
      } catch (e) {
        console.log('[dsh-baidu-mt] route registration failed: ' + (e && e.message));
        stopped = true;
        return true;
      }
      console.log('[dsh-baidu-mt] settings routes on /__local/dsh-baidu-mt/*');
      return true;
    };
    const tryAttach = () => {
      const ws = ctx.get('webServer');
      return ws ? attach(ws) : false;
    };
    if (!tryAttach()) {
      let attempts = 0;
      const poll = () => {
        if (stopped) return;
        if (++attempts > 240) {
          console.log('[dsh-baidu-mt] no webServer within 60s; settings routes skipped (tools unaffected)');
          return;
        }
        if (!tryAttach()) pollTimer = setTimeout(poll, 250);
      };
      pollTimer = setTimeout(poll, 250);
    }
    return () => {
      stopped = true;
      if (pollTimer) clearTimeout(pollTimer);
      for (const d of disposers) { try { d(); } catch { /* already gone */ } }
    };
  });

  // ---------- agent tools -----------------------------------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_probe',
    description: 'Test the resolved Baidu Translate credential with one tiny request. The credential comes from the credentials record, the environment, or the legacy file — never from call arguments. Reports the masked routing policy alongside the result (error codes: 54001 sign, 54003 rate, 54004 quota).',
    parameters: {},
    output: { schema: { type: 'string' }, render: textRender },
    async execute() {
      const p = await resolvePolicy();
      if (!p.appid || !p.secret) return JSON.stringify({ ok: false, message: 'no credential resolved; fill it in Settings → 补译小灶 · 百度机译', policy: maskedView(p) });
      const r = await core.probe({ appid: p.appid, secret: p.secret });
      return JSON.stringify({ policy: maskedView(p), ...r });
    },
    presentCall: () => ({ card: 'generic', title: 'Probe Baidu credential', kind: 'read', rawInput: {} }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_policy',
    description: 'Read the masked routing policy: mode, credential storage/source, and the most recent per-session consent outcomes from the audit ledger. READ-ONLY by design: switching mode or editing credentials is a user action performed in the settings page, and consent for restricted content is given by the user on a native question card. No agent tool can grant consent or change mode.',
    parameters: {},
    output: { schema: { type: 'string' }, render: textRender },
    async execute() {
      const p = await resolvePolicy();
      return JSON.stringify({ ok: true, ...maskedView(p), grantsRecent: auditTail(5) });
    },
    presentCall: () => ({ card: 'generic', title: 'Baidu MT routing policy (read-only)', kind: 'read', rawInput: {} }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_run',
    description: "Machine-translate the UNTRANSLATED entries (value empty or == key) of an MTool-style key->translation JSON through the user's Baidu Translate API. Concurrent workers under a global QPS cap (<=10), resumable checkpoint (<file>.baidu_ckpt.jsonl or an explicit ckptFile), per-string structural validation with quarantine, a separate degraded bucket for ctrl-dropped acceptances, and quota-exhaust stop. restricted=true marks content the assistant must not author itself: the FIRST such call per session raises a native confirmation card for the user, and only the user's answer grants session-scoped consent — the agent cannot answer or fabricate it. Generation is performed by Baidu's service, not by the assistant.",
    parameters: {
      file: { type: 'string', required: true },
      restricted: { type: 'boolean', description: 'True when the batch contains content the assistant must not author itself (adult/restricted). Triggers the per-session native confirmation on first use.' },
      limit: { type: 'number', description: 'Translate at most this many strings this run (0 = all remaining).' },
      workers: { type: 'number' },
      qps: { type: 'number', description: 'Global QPS cap, clamped to <=10.' },
      ckptFile: { type: 'string', description: 'Explicit checkpoint path; defaults to <file>.baidu_ckpt.jsonl.' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const admit = await admitCall(args);
      if (!admit.ok) return JSON.stringify(admit);
      const { srcs, total } = readSrcs(args.file);
      const ckpt = args.ckptFile || ckptFor(args.file);
      const r = await core.runTranslate({
        appid: admit.policy.appid, secret: admit.policy.secret, srcs,
        workers: Number(args.workers) || 10, qpsCap: Number(args.qps) || 10,
        limit: Number(args.limit) || 0, ckptPath: ckpt,
      });
      return JSON.stringify({
        file: args.file, ckpt, totalKeys: total,
        policy: { mode: admit.policy.mode, storage: admit.policy.storage },
        session: admit.sessionId, ...r,
      });
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT run', kind: 'execute', rawInput: safeRaw(a) }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_stats',
    description: 'Checkpoint stats for a translated file — honest about a missing checkpoint (reports checkpoint-not-found with the resolved path) instead of silent zeros. Buckets: ok / degradedOk / quarantined / netFail / apiEmpty / malformed / duplicates. Pass compact:true to dedupe and normalize the checkpoint in place first.',
    parameters: {
      file: { type: 'string', required: true, description: 'The source JSON the run was pointed at.' },
      ckptFile: { type: 'string', description: 'Explicit checkpoint path; defaults to <file>.baidu_ckpt.jsonl.' },
      compact: { type: 'boolean', description: 'Dedupe + normalize the checkpoint (atomic rewrite) before reporting.' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const ckpt = args.ckptFile || ckptFor(args.file);
      if (args.compact) {
        const c = core.compactCkpt(ckpt);
        if (c.error) return JSON.stringify(c);
      }
      return JSON.stringify(core.statsOf(ckpt));
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT stats', kind: 'read', rawInput: safeRaw(a) }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_merge',
    description: 'Merge Baidu checkpoint translations into a base JSON with PRECISE-FIRST priority under one untranslated predicate (empty, null, or echoing the key — anything else is an existing real translation and is never overwritten). Applies mechanical MT-artifact cleanup (curly-quote restore, fullwidth-aware hallucinated-digit scrub outside ctrl tokens, backslash hygiene) and re-validates; invalid fills are reverted to a ledger. Writes the output atomically and does not touch the base.',
    parameters: {
      baseFile: { type: 'string', required: true },
      ckptFile: { type: 'string', description: 'Explicit checkpoint path; defaults to <baseFile>.baidu_ckpt.jsonl.' },
      outFile: { type: 'string', required: true },
      revertLedger: { type: 'string', description: 'Defaults to <outFile>.reverts.json.' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const r = core.runMerge({
        basePath: args.baseFile,
        ckptPath: args.ckptFile || ckptFor(args.baseFile),
        outPath: args.outFile,
        revertLedger: args.revertLedger || args.outFile + '.reverts.json',
      });
      return JSON.stringify(r);
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT merge (precise-first)', kind: 'edit', rawInput: safeRaw(a) }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_workflow',
    description: 'ONE-CALL supervised supplement lane (the NTRly campaign SOP baked in): credential check -> per-session consent gate for restricted batches -> translate untranslated entries of <workFile> via Baidu (resumable) -> precise-first merge into <outFile> with MT-artifact cleanup + re-validation -> structural integrity scan -> structured report with ledger paths. Use per batch (limit/workers/qps); reruns resume from the checkpoint. restricted=true engages the per-session native confirmation on first use. Future sessions: call this instead of re-deriving the merge routine.',
    parameters: {
      workFile: { type: 'string', required: true, description: 'MTool-style key->translation JSON holding untranslated entries (source pool).' },
      baseFile: { type: 'string', description: 'Precise-translation base JSON to merge into (default: workFile).' },
      outFile: { type: 'string', required: true, description: 'Merged output path.' },
      restricted: { type: 'boolean', description: 'Restricted batch: triggers the per-session native confirmation on first use.' },
      limit: { type: 'number' }, workers: { type: 'number' }, qps: { type: 'number' },
      ckptFile: { type: 'string', description: 'Explicit checkpoint path; defaults to <workFile>.baidu_ckpt.jsonl.' },
      autoMerge: { type: 'boolean', description: 'Default true: run merge+scan in the same call.' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const admit = await admitCall(args);
      if (!admit.ok) return JSON.stringify(admit);
      const { srcs, total } = readSrcs(args.workFile);
      const ckpt = args.ckptFile || ckptFor(args.workFile);
      const runRes = await core.runTranslate({
        appid: admit.policy.appid, secret: admit.policy.secret, srcs,
        workers: Number(args.workers) || 10, qpsCap: Number(args.qps) || 10,
        limit: Number(args.limit) || 0, ckptPath: ckpt,
      });
      const report = {
        workFile: args.workFile, ckpt, totalKeys: total,
        policy: { mode: admit.policy.mode, storage: admit.policy.storage },
        session: admit.sessionId, run: runRes,
      };
      if (args.autoMerge !== false) {
        const base = args.baseFile || args.workFile;
        const mg = core.runMerge({
          basePath: base, ckptPath: ckpt, outPath: args.outFile,
          revertLedger: args.outFile + '.reverts.json',
        });
        const fin = JSON.parse(fs.readFileSync(args.outFile, 'utf8'));
        let broken = 0;
        const BROKEN = /(\\[A-Za-z]\[\s*\])|(\\(?![A-Za-z.}$!{|]))/;
        for (const v of Object.values(fin)) if (typeof v === 'string' && BROKEN.test(v)) broken++;
        report.merge = mg;
        report.integrity = { keys: Object.keys(fin).length, brokenTokenValues: broken };
      }
      return JSON.stringify(report);
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT supervised workflow', kind: 'execute', rawInput: safeRaw(a) }),
  }));
}