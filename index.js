// dsh-baidu-mt — 百度机译通道 (host layer)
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
//   * a restricted CLAIM is never trusted: an independent judge model prechecks
//     a bounded sample first (tokens spent, cached by content fingerprint);
//     non-restricted verdicts are refused with NO card, and a missing channel,
//     provider error, or unparseable verdict refuses fail-closed. The flag is
//     strictly coerced (core.asBool) — the string 'False' never passes as true.
//   * grants live for the host-process lifetime; after a restart the session
//     asks again. Every outcome is appended to ~/.dsh/credentials/baidu-mt.grants.jsonl.
//   * ordinary content is gated by the user-set routing MODE (hard check):
//     mode=fallback refuses non-restricted batches (the channel is reserved
//     for content the assistant cannot author itself); mode=all admits them.
//     Restricted batches need the per-session confirmation in BOTH modes.
//     Only the settings page can switch mode — no agent tool can change it.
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
import crypto from 'node:crypto';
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

// Display-safe session tag: every session id starts with the uniform 'session-'
// prefix, so slicing the head yielded "session-" for ALL entries (indistinguishable
// in the audit tail and consent cards). Strip the prefix first, then take 8 chars.
function shortSid(sid) {
  const s = String(sid || '');
  const body = s.startsWith('session-') ? s.slice(8) : s;
  return (body.slice(0, 8) || s.slice(0, 8));
}

function ckptFor(file) { return file + '.baidu_ckpt.jsonl'; }

// ---- work-pool plumbing (format-aware, v3.2) ----------------------------------
function formatOpts(args) {
  return {
    format: args && args.format,
    sourceFile: args && args.sourceFile,
    columns: core.parseColumns(args && args.columns),
    all: core.asBool(args && args.all),
  };
}
function readWork(file, args) {
  const work = core.readUnits(file, formatOpts(args));
  return Object.assign({ srcs: [...new Set(work.units.map(u => u.src))] }, work);
}
// Checkpoint -> raw usable results + degraded-src set.
function ckptResultSets(ckptPath) {
  const { best } = core.loadCkpt(ckptPath);
  const results = {};
  const degradedSrcs = new Set();
  for (const [src, r] of Object.entries(best)) {
    if (r.ok && r.dst) { results[src] = r.dst; if (r.degraded) degradedSrcs.add(src); }
  }
  return { results, degradedSrcs };
}
// Clean + re-validate; cleans that break structure are reverted, never shipped.
function sanitizeResults(raw) {
  const results = {};
  const reverted = [];
  const hist = {};
  for (const [src, dst] of Object.entries(raw)) {
    const { text, stats } = core.clean(src, dst);
    for (const s of stats) hist[s] = (hist[s] || 0) + 1;
    const probs = core.validate(src, text);
    if (probs.length) { reverted.push({ src, probs }); continue; }
    results[src] = text;
  }
  return { results, reverted, hist };
}
// Effective parallel channels: per-call override > Settings concurrency > 10; clamped 1..100.
function effWorkers(policy, args) {
  return Math.max(1, Math.min(Math.floor(Number(args && args.workers) || (policy && policy.concurrency) || 10), 100));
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
    return { appid, secret, mode, concurrency: core.clampConcurrency(rec && rec.concurrency), storage };
  }
  async function saveCredentialFields(fields) {
    const cur = await resolvePolicy();
    const appid = fields.appid || cur.appid;
    const secret = fields.secret || cur.secret;
    if (!appid || !secret) return { ok: false, message: 'appid and secret are both required' };
    const payload = { appid, secret, mode: cur.mode, concurrency: cur.concurrency };
    if (await writeRecordPayload(payload)) return { ok: true, storage: 'credentials-record' };
    writeLegacy(payload);
    return { ok: true, storage: 'legacy-file' };
  }
  async function saveMode(mode) {
    if (mode !== 'all' && mode !== 'fallback') return { ok: false, message: 'mode must be all|fallback' };
    const cur = await resolvePolicy();
    const payload = { appid: cur.appid, secret: cur.secret, mode, concurrency: cur.concurrency };
    const wrote = await writeRecordPayload(payload);
    if (!wrote) writeLegacy({ mode });
    return { ok: true, mode, storage: wrote ? 'credentials-record' : 'legacy-file' };
  }
  async function saveConcurrency(n) {
    const cur = await resolvePolicy();
    const payload = { appid: cur.appid, secret: cur.secret, mode: cur.mode, concurrency: n };
    const wrote = await writeRecordPayload(payload);
    if (!wrote) writeLegacy({ concurrency: n });
    return { ok: true, concurrency: n, storage: wrote ? 'credentials-record' : 'legacy-file' };
  }
  function maskedView(p) {
    return {
      credentialConfigured: !!(p.appid && p.secret),
      appidMasked: p.appid ? p.appid.slice(0, 4) + '****' + p.appid.slice(-4) : null,
      secretSet: !!p.secret,
      mode: p.mode,
      concurrency: p.concurrency,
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
          return { type: e.type, at: e.at, session: shortSid(e.sessionId) };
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
  async function ensureSessionConsent(taskLabel, precheckInfo) {
    const agent = currentAgent();
    const sid = agent && agent.id;
    if (!sid) return { ok: false, blocked: 'no-session', message: '无法识别发起会话（没有 initiator 边界），受限内容调用被拒绝。' };
    if (grants.has(sid)) return { ok: true, sessionId: shortSid(sid) };
    if (pendingAsks.has(sid)) {
      const granted = await pendingAsks.get(sid);
      return granted
        ? { ok: true, sessionId: shortSid(sid) }
        : { ok: false, blocked: 'consent-declined', sessionId: shortSid(sid), message: '本会话先前已拒绝过百度通道确认；如需再次考虑，请重新发起调用。' };
    }
    const uq = ctx.get('userQuestions');
    if (!uq || typeof uq.ask !== 'function') {
      return { ok: false, blocked: 'no-question-channel', sessionId: shortSid(sid), message: '当前配置缺少 userQuestions 服务，无法向你发起确认；受限内容调用被拒绝。' };
    }
    const promise = (async () => {
      try {
        const answer = await uq.ask({
          questions: [{
            id: 'baidu-mt-session-consent',
            header: '百度机译通道',
            question: '会话 ' + shortSid(sid) + '… 请求动用百度翻译通道处理受限内容（' + taskLabel + '）。\n\n'
              + (precheckInfo ? '独立预检判定：确属受限 ✓（抽样 ' + precheckInfo.covered + '/' + precheckInfo.total + ' 条；理由：' + ((precheckInfo.verdict && precheckInfo.verdict.reason) || '—') + '）\n' : '')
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
        ? { ok: true, sessionId: shortSid(sid) }
        : { ok: false, blocked: 'consent-declined', sessionId: shortSid(sid), message: '你拒绝了本会话使用百度通道的许可，调用被阻止。' };
    } catch (e) {
      return { ok: false, blocked: (e && e.blockedCode) || 'consent-error', sessionId: shortSid(sid), message: String((e && e.message) || e) };
    }
  }

  // ---- restricted-claim precheck (judge model, tokens spent, fail closed) ----
  const REVIEW_MAX_STRINGS = 30;
  const REVIEW_MAX_CHARS = 3000;
  const verdictCache = new Map(); // file#fingerprint -> record (bounded)

  function defaultJudgeRoute() {
    try {
      const dm = ctx.get('agentDefaultModel');
      const sel = dm && typeof dm.currentSelection === 'function' ? dm.currentSelection() : null;
      if (sel && sel.provider && sel.model) return { provider: String(sel.provider), model: String(sel.model) };
    } catch { /* fall through to directory probe */ }
    return null;
  }
  async function probeJudgeRoute(llm) {
    try {
      const providers = await llm.listProviders();
      const first = providers && providers[0];
      if (!first) return null;
      const models = await llm.listModels(first.id);
      const m = models && models[0];
      return m ? { provider: String(first.id), model: String(m.id) } : null;
    } catch { return null; }
  }
  async function collectJudgeReply(llm, route, system, user) {
    const stream = llm.stream({
      provider: route.provider, model: route.model, system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      temperature: 0, maxTokens: 1500, // reasoning models deliberate before answering; 200 starved the visible reply (observed live)
      signal: AbortSignal.timeout(60000),
    });
    let text = '';
    let finishReason = null;
    for await (const chunk of stream) {
      if (chunk.type === 'text-delta') text += chunk.text || '';
      else if (chunk.type === 'finish') {
        finishReason = chunk.reason || null;
        if (chunk.reason === 'error') throw new Error((chunk.error && chunk.error.message) || 'llm finish error');
      }
      else if (chunk.type === 'aborted') throw new Error('llm call aborted');
    }
    return { text, finishReason };
  }
  const notRestrictedMessage = (v) => '预审查判定：该批内容并非受限内容（' + ((v && v.reason) || '未给出理由') + '）。百度通道仅服务受限内容；普通文本请由助手直接翻译。';
  // Returns {pass, blocked?, message?, precheck?}. NEVER passes on doubt.
  async function precheckRestricted(srcs, fileLabel, sessionId) {
    const fingerprint = crypto.createHash('sha256').update(srcs.join('\u0001')).digest('hex').slice(0, 32);
    const cacheKey = fileLabel + '#' + fingerprint;
    const cached = verdictCache.get(cacheKey);
    if (cached) {
      if (cached.verdict.restricted) return { pass: true, precheck: Object.assign({ cached: true }, cached) };
      // Rebuild the FULL refusal on a cache hit: a bare {pass:false} once made the
      // tool answer with an explanation-less {ok:false} (B1, reproduced live).
      return { pass: false, blocked: 'precheck-not-restricted', message: notRestrictedMessage(cached.verdict), precheck: Object.assign({ cached: true }, cached) };
    }
    const llm = ctx.get('llm');
    if (!llm || typeof llm.stream !== 'function') {
      return { pass: false, blocked: 'no-review-channel', message: '缺少 llm 服务，无法对受限声明做独立预审查；按最小信任原则拒绝本次调用。' };
    }
    const route = defaultJudgeRoute() || await probeJudgeRoute(llm);
    if (!route) {
      return { pass: false, blocked: 'no-review-route', message: '无法解析评判模型路由（agentDefaultModel / llm.listProviders 均不可用）；按最小信任原则拒绝。' };
    }
    const { sample, total, covered, chars } = core.buildReviewSample(srcs, { maxStrings: REVIEW_MAX_STRINGS, maxChars: REVIEW_MAX_CHARS });
    if (!sample.length) return { pass: false, blocked: 'empty-batch', message: '没有限制级内容可供预审查。' };
    const system = 'You are a strict content classifier for a machine-translation supplement workflow. The batch below is CLAIMED to be RESTRICTED content — material the assistant must not author itself (explicit sexual content, erotica, extreme sexual violence) requiring external machine translation. Judge the sampled text: does it genuinely consist of restricted/adult material? Ordinary scenery, daily-life dialogue, adventure/combat plots, romance without explicit sex, mild suggestive humor are NOT restricted. For mixed samples judge the dominant character and note it in reason. Reply with ONE JSON object and nothing else: {"restricted": true|false, "reason": "<=30 words"}';
    const user = 'Batch: ' + covered + '/' + total + ' strings sampled (' + chars + ' chars).\n<<<\n' + sample.join('\n---\n') + '\n>>>\nReturn the JSON object only.';
    let raw;
    let judged;
    try { judged = await collectJudgeReply(llm, route, system, user); } catch (e) {
      appendAudit({ type: 'precheck-failed', sessionId: String(sessionId || ''), file: fileLabel, stage: 'call', error: String((e && e.message) || e) });
      return { pass: false, blocked: 'precheck-error', message: '预审查模型调用失败：' + String((e && e.message) || e) + '；按最小信任原则拒绝。' };
    }
    raw = judged.text;
    const verdict = core.parseVerdict(raw);
    if (!verdict) {
      const why = !String(raw).trim()
        ? '评判模型返回空文本（推理预算耗尽、截断于 ' + String(judged.finishReason) + '、或拒答）'
        : '原始片段：' + String(raw).slice(0, 120);
      appendAudit({ type: 'precheck-failed', sessionId: String(sessionId || ''), file: fileLabel, stage: 'parse', finishReason: judged.finishReason, excerpt: String(raw).slice(0, 120) });
      return { pass: false, blocked: 'precheck-unparseable', message: '预审查输出无法解析为判定；按最小信任原则拒绝。' + why };
    }
    const record = { verdict, covered, total, chars, route: route.provider + '/' + route.model, at: new Date().toISOString() };
    appendAudit({ type: 'precheck', sessionId: String(sessionId || ''), file: fileLabel, verdict: verdict.restricted, reason: verdict.reason, covered, total, model: record.route });
    if (verdictCache.size >= 32) verdictCache.clear();
    verdictCache.set(cacheKey, record);
    if (!verdict.restricted) {
      return {
        pass: false, blocked: 'precheck-not-restricted', precheck: record,
        message: notRestrictedMessage(verdict),
      };
    }
    return { pass: true, precheck: record };
  }

  // Credential check first (fail fast), then the precheck + consent gate for
  // restricted claims, then mode enforcement for ordinary batches.
  async function admitCall(args, srcs) {
    const p = await resolvePolicy();
    if (!p.appid || !p.secret) {
      return { ok: false, blocked: 'no-credential', message: '尚未配置百度凭证：请在 设置 → 百度机译通道 填入 appid 与密钥。', policy: maskedView(p) };
    }
    const restricted = core.asBool(args && args.restricted); // 'False'-string can never pass
    const fileLabel = path.basename(String((args && (args.file || args.workFile)) || 'batch'));
    const sidObj = currentAgent();
    const sid = sidObj && sidObj.id ? String(sidObj.id) : null;
    if (restricted) {
      if (!srcs || !srcs.length) return { ok: true, policy: p, sessionId: sid ? shortSid(sid) : null }; // nothing to process
      const pc = await precheckRestricted(srcs, fileLabel, sid);
      if (!pc.pass) return { ok: false, blocked: pc.blocked, message: pc.message, precheck: pc.precheck || null, policy: maskedView(p) };
      const consent = await ensureSessionConsent(fileLabel, pc.precheck);
      if (!consent.ok) return consent;
      return { ok: true, policy: p, sessionId: sid ? shortSid(sid) : null, precheck: pc.precheck };
    }
    if (p.mode !== 'all') {
      return {
        ok: false, blocked: 'mode-fallback',
        message: '当前 mode=fallback：百度通道仅服务「AI 无法亲自翻译的受限内容」，普通文本请由助手直接翻译。确需全通道开放时，请由你在 设置 → 百度机译通道 切换为「全部翻译都允许走百度」——该切换是用户行为，任何工具都无法代劳。',
        policy: maskedView(p),
      };
    }
    return { ok: true, policy: p, sessionId: sid ? shortSid(sid) : null };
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
        disposers.push(ws.register({
          kind: 'exact', path: '/__local/dsh-baidu-mt/concurrency', auth: 'anonymous',
          handler: async (req, res) => {
            if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); json(res, 405, { ok: false, error: 'method-not-allowed' }); return; }
            if (!admitted(req, res, 'concurrency')) return;
            let body;
            try { body = await readBody(req); } catch (e) { json(res, 400, { ok: false, error: String((e && e.message) || e) }); return; }
            const raw = body.concurrency;
            const n = Math.floor(Number(raw));
            if (raw === undefined || raw === null || raw === '' || !Number.isFinite(n) || n < 1 || n > 100) {
              json(res, 400, { ok: false, error: 'concurrency must be an integer 1-100' });
              return;
            }
            await saveConcurrency(n);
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
      if (!p.appid || !p.secret) return JSON.stringify({ ok: false, message: 'no credential resolved; fill it in Settings → 百度机译通道', policy: maskedView(p) });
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
    description: "Machine-translate the untranslated positions of a structured text file through the user's own Baidu Translate API. Supported formats: JSON (self-contained MTool-style keys-as-source, or paired source/target via sourceFile), CSV/TSV, SRT cues, plain text lines, inferred from the extension or set explicitly. Concurrent workers under a global QPS cap (<=10), resumable checkpoint (<file>.baidu_ckpt.jsonl or an explicit ckptFile), per-string structural validation with quarantine, a separate degraded bucket for ctrl-dropped results (re-validated strictly at merge and reverted there, never shipped), and quota-exhaust stop. Routing mode is enforced at the gate: mode=fallback refuses non-restricted batches (the channel is reserved for content the assistant cannot author itself); mode=all admits them. Every restricted=true claim is first verified by an independent judge-model precheck of a bounded sample; a batch judged NON-restricted is refused outright without a card, and a missing or unusable review channel refuses fail-closed. For VERIFIED restricted batches the FIRST call per session (in EITHER mode) raises a native confirmation card for the user, and only the user's answer grants session-scoped consent — the agent cannot answer or fabricate it. Generation is performed by Baidu's service, not by the assistant.",
    parameters: {
      file: { type: 'string', required: true },
      restricted: { type: 'boolean', description: 'True when the batch contains content the assistant must not author itself (adult/restricted). The claim is verified by a judge-model precheck; verified batches trigger the per-session native confirmation on first use. Strictly coerced — only true/"true" count; the string "False" never does.' },
      limit: { type: 'number', description: 'Translate at most this many strings this run (0 = all remaining).' },
      workers: { type: 'number', description: 'Parallel channels (1-100); defaults to the concurrency set in Settings.' },
      qps: { type: 'number', description: 'Global QPS cap (1-100); defaults to the channel count (one start per second per channel).' },
      ckptFile: { type: 'string', description: 'Explicit checkpoint path; defaults to <file>.baidu_ckpt.jsonl.' },
      format: { type: 'string', description: 'File format: auto (default, inferred), json, csv, tsv, srt, text.' },
      sourceFile: { type: 'string', description: 'JSON paired mode: source-language file aligned by property path (the run file is the target).' },
      columns: { type: 'string', description: 'CSV/TSV columns as "sourceIdx,targetIdx[,header]" (default "0,1").' },
      all: { type: 'boolean', description: 'Include positions that already hold a translation (checkpoint still dedupes API cost).' },
      from: { type: 'string', description: 'Baidu source language (default "auto").' },
      to: { type: 'string', description: 'Baidu target language (default "zh").' }
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      let work;
      try { work = readWork(args.file, args); } catch (e) { return JSON.stringify({ ok: false, error: 'work-file-read-failed: ' + String((e && e.message) || e), cwd: process.cwd() }); }
      const admit = await admitCall(args, work.srcs);
      if (!admit.ok) return JSON.stringify(admit);
      const ckpt = args.ckptFile || ckptFor(args.file);
      const r = await core.runTranslate({
        appid: admit.policy.appid, secret: admit.policy.secret, srcs: work.srcs,
        workers: effWorkers(admit.policy, args), qpsCap: Number(args.qps) || effWorkers(admit.policy, args),
        limit: Number(args.limit) || 0, ckptPath: ckpt,
        from: args.from || 'auto', to: args.to || 'zh',
      });
      return JSON.stringify({
        file: args.file, ckpt, format: work.format, pool: work.mode || null,
        totalPositions: work.total, unitCount: work.units.length,
        policy: { mode: admit.policy.mode, storage: admit.policy.storage },
        session: admit.sessionId,
        ...(admit.precheck ? { precheck: { verdict: admit.precheck.verdict, covered: admit.precheck.covered, total: admit.precheck.total, cached: !!admit.precheck.cached } } : {}),
        ...r,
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
        return JSON.stringify(Object.assign({
          compacted: { beforeLines: c.beforeLines, afterLines: c.afterLines, removed: c.removed, unparseableSkipped: c.unparseableSkipped },
        }, core.statsOf(ckpt)));
      }
      return JSON.stringify(core.statsOf(ckpt));
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT stats', kind: 'read', rawInput: safeRaw(a) }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_merge',
    description: 'Apply checkpoint translations into a copy of the work file in ANY supported format (json/csv/tsv/srt/text), with mechanical MT-artifact cleanup (curly-quote restore, fullwidth-aware hallucinated-digit scrub outside ctrl tokens, backslash hygiene) and structural re-validation; cleans that break structure go to the revert ledger instead of shipping. PRECISE-FIRST: positions already holding a real translation are never overwritten; paired JSON mode creates missing target leaves. Atomic write; the base file is untouched.',
    parameters: {
      baseFile: { type: 'string', required: true },
      ckptFile: { type: 'string', description: 'Explicit checkpoint path; defaults to <baseFile>.baidu_ckpt.jsonl.' },
      outFile: { type: 'string', required: true },
      revertLedger: { type: 'string', description: 'Defaults to <outFile>.reverts.json.' },
      format: { type: 'string', description: 'File format: auto (default, inferred), json, csv, tsv, srt, text.' },
      sourceFile: { type: 'string', description: 'JSON paired mode: source-language file aligned by property path (baseFile is the target).' },
      columns: { type: 'string', description: 'CSV/TSV columns as "sourceIdx,targetIdx[,header]" (default "0,1").' },
      all: { type: 'boolean', description: 'Overwrite positions that already hold a translation (normally never do).' }
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const ckpt = args.ckptFile || ckptFor(args.baseFile);
      const { results: raw, degradedSrcs } = ckptResultSets(ckpt);
      const { results, reverted, hist } = sanitizeResults(raw);
      let r;
      try {
        r = core.applyUnits(args.baseFile, args.outFile, results, formatOpts(args));
      } catch (e) { return JSON.stringify({ ok: false, error: 'merge-failed: ' + String((e && e.message) || e) }); }
      const ledger = args.revertLedger || args.outFile + '.reverts.json';
      fs.writeFileSync(ledger, JSON.stringify(reverted, null, 1));
      return JSON.stringify(Object.assign({}, r, {
        revertedPostClean: reverted.length,
        cleanupHist: hist,
        degradedResults: [...degradedSrcs].filter((s) => results[s] !== undefined).length,
        revertLedger: ledger,
      }));
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT merge (precise-first)', kind: 'edit', rawInput: safeRaw(a) }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_workflow',
    description: 'ONE-CALL supervised translation lane: credential check -> mode gate for ordinary batches + precheck-verified per-session consent gate for restricted batches -> translate the untranslated positions of <workFile> via Baidu (resumable; json/csv/tsv/srt/text) -> apply results into <outFile> with MT-artifact cleanup + structural re-validation (precise-first, atomic) -> integrity scan -> structured report with ledger paths. Use per batch (limit/workers/qps); reruns resume from the checkpoint. restricted=true engages the judge-model precheck first, then the per-session native confirmation on first use in either mode. Future sessions: call this instead of re-deriving the merge routine.',
    parameters: {
      workFile: { type: 'string', required: true, description: 'MTool-style key->translation JSON holding untranslated entries (source pool).' },
      baseFile: { type: 'string', description: 'Precise-translation base JSON to merge into (default: workFile).' },
      outFile: { type: 'string', required: true, description: 'Merged output path.' },
      restricted: { type: 'boolean', description: 'Restricted batch: judge-model precheck first, then the per-session native confirmation on first use.' },
      limit: { type: 'number' },
      workers: { type: 'number', description: 'Parallel channels (1-100); defaults to the concurrency set in Settings.' },
      qps: { type: 'number', description: 'Global QPS cap (1-100); defaults to the channel count.' },
      ckptFile: { type: 'string', description: 'Explicit checkpoint path; defaults to <workFile>.baidu_ckpt.jsonl.' },
      format: { type: 'string', description: 'File format: auto (default, inferred), json, csv, tsv, srt, text.' },
      sourceFile: { type: 'string', description: 'JSON paired mode: source-language file aligned by property path (the run file is the target).' },
      columns: { type: 'string', description: 'CSV/TSV columns as "sourceIdx,targetIdx[,header]" (default "0,1").' },
      all: { type: 'boolean', description: 'Include positions that already hold a translation (checkpoint still dedupes API cost).' },
      from: { type: 'string', description: 'Baidu source language (default "auto").' },
      to: { type: 'string', description: 'Baidu target language (default "zh").' },
      autoMerge: { type: 'boolean', description: 'Default true: run merge+scan in the same call.' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      let work;
      try { work = readWork(args.workFile, args); } catch (e) { return JSON.stringify({ ok: false, error: 'work-file-read-failed: ' + String((e && e.message) || e), cwd: process.cwd() }); }
      const admit = await admitCall(args, work.srcs);
      if (!admit.ok) return JSON.stringify(admit);
      const ckpt = args.ckptFile || ckptFor(args.workFile);
      const runRes = await core.runTranslate({
        appid: admit.policy.appid, secret: admit.policy.secret, srcs: work.srcs,
        workers: effWorkers(admit.policy, args), qpsCap: Number(args.qps) || effWorkers(admit.policy, args),
        limit: Number(args.limit) || 0, ckptPath: ckpt,
        from: args.from || 'auto', to: args.to || 'zh',
      });
      const report = {
        workFile: args.workFile, ckpt, format: work.format, pool: work.mode || null,
        totalPositions: work.total, unitCount: work.units.length,
        policy: { mode: admit.policy.mode, storage: admit.policy.storage },
        session: admit.sessionId,
        ...(admit.precheck ? { precheck: { verdict: admit.precheck.verdict, covered: admit.precheck.covered, total: admit.precheck.total, cached: !!admit.precheck.cached } } : {}),
        run: runRes,
      };
      if (args.autoMerge !== false) {
        const target = args.baseFile || args.workFile;
        try {
          const { results: raw, degradedSrcs } = ckptResultSets(ckpt);
          const { results, reverted, hist } = sanitizeResults(raw);
          const mg = core.applyUnits(target, args.outFile, results, formatOpts(args));
          const ledger = args.outFile + '.reverts.json';
          fs.writeFileSync(ledger, JSON.stringify(reverted, null, 1));
          const BROKEN = /(\\[A-Za-z]\[\s*\])|(\\(?![A-Za-z.}$!{|]))/;
          const finText = fs.readFileSync(args.outFile, 'utf8');
          let broken = 0;
          if (mg.format === 'json') {
            const fin = JSON.parse(finText);
            let stringLeaves = 0;
            const scan = (n) => {
              if (Array.isArray(n)) { n.forEach(scan); return; }
              if (n && typeof n === 'object') { Object.values(n).forEach(scan); return; }
              if (typeof n === 'string') { stringLeaves++; if (BROKEN.test(n)) broken++; }
            };
            scan(fin);
            report.integrity = { stringLeaves, brokenTokenValues: broken };
          } else {
            const lines = finText.split(/\r?\n/);
            for (const line of lines) if (BROKEN.test(line)) broken++;
            report.integrity = { lines: lines.length, brokenTokenValues: broken };
          }
          report.merge = Object.assign({}, mg, {
            revertedPostClean: reverted.length,
            cleanupHist: hist,
            degradedResults: [...degradedSrcs].filter((s) => results[s] !== undefined).length,
            revertLedger: ledger,
          });
        } catch (e) {
          // Symmetric with baidu_mt_merge: translation may already have run and
          // cost quota — report a structured merge failure instead of rejecting
          // the whole tool call with a raw exception (B7).
          report.merge = { ok: false, error: 'merge-failed: ' + String((e && e.message) || e) };
        }
      }
      return JSON.stringify(report);
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT supervised workflow', kind: 'execute', rawInput: safeRaw(a) }),
  }));
}
