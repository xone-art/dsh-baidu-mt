// dsh-baidu-mt core logic v3.0.0 (ESM, node >= 18). Pure functions + runner; no cordis deps.
// Ported lessons from the 2026-12-21 NTRly localization campaign:
//  * sign = md5(APPID + q + salt + SECRET)   (APPID prefix REQUIRED)
//  * from='auto', to='zh'                    (explicit from='ja' rejected: 58001)
//  * send RAW source text (private-use sentinel chars POISON Baidu)
//  * post-validate ctrl multiset / newline count / %placeholders; quarantine mismatches
//  * 54004 = quota exhausted -> stop chunk cleanly; 54003 = rate limit -> adaptive cooldown
//  * global QPS slot scheduler + worker pool (cap 10)
//  * mechanical MT-artifact cleanup: curly-quote restore, hallucinated-digit scrub
//    (fullwidth-aware, token interiors sacred), double/lone backslash hygiene;
//    re-validate; revert ledger
//  * precise-first merge under ONE untranslated predicate (isUntranslated)
// v3 changes (2026-12-21 optimization pass):
//  * checkpoint schema v2 (ts on every record); tolerant loader: poisoned v1
//    records (ok=true with empty dst) are normalized, never trusted; the
//    winner rule is single and deterministic: last-ok-wins, failures keep slot
//  * statsOf reports checkpoint-not-found with the resolved path instead of
//    silent zeros; reports duplicates/malformed/unparseable honestly
//  * compactCkpt: dedupe + normalize + atomic rewrite
//  * degraded ctrl-drops form their own bucket (ctrl-dropped-degraded) and are
//    counted separately everywhere — never silent ok
//  * net-fail (transport/retry exhaustion) distinguished from api-empty
//    (HTTP 200 with no trans_result)
//  * runMerge: atomic write (tmp+rename); the base/readSrcs divergence on
//    whitespace values is gone — one predicate decides "untranslated"
//  * decideGate: pure per-session consent decision (restricted always needs a
//    grant; mode no longer exempts restricted content)
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PLUGIN_VERSION = '3.1.1';
export const CKPT_SCHEMA_VERSION = 2;

export const CTRL_RE = /(\\[A-Za-z](?:\[[^\]]*\])?)/g;
export const CTRL_RE_SINGLE = /(\\[A-Za-z](?:\[[^\]]*\])?)/;
export const PCT_RE = /(%\d)/g;
export const DIGIT_RUN = /\d+/g;
const FULLWIDTH_DIGITS = /[\uFF10-\uFF19]/g;
const KEEP_AFTER_BS = new Set([...('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'), '.', '}', '$', '!', '{', '|']);

export function credFilePath() {
  return path.join(os.homedir(), '.dsh', 'credentials', 'baidu-mt.json');
}

export function grantsLedgerPath() {
  return path.join(os.homedir(), '.dsh', 'credentials', 'baidu-mt.grants.jsonl');
}

// ---- credential resolution (file/env layer; the credentials-service layer
// ---- lives in index.js and layers on top of this) --------------------------------
export function resolveCredential(explicit = {}) {
  let fileCred = {};
  const fp = explicit.credFile || credFilePath();
  if (fs.existsSync(fp)) {
    try { fileCred = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { fileCred = {}; }
  }
  const appid = explicit.appid || process.env.BAIDU_MT_APPID || fileCred.appid || '';
  const secret = explicit.secret || process.env.BAIDU_MT_SECRET || fileCred.secret || '';
  return { appid, secret, source: explicit.appid ? 'args' : (process.env.BAIDU_MT_APPID ? 'env' : (fileCred.appid ? 'file' : 'none')) };
}

export function sign(appid, q, salt, secret) {
  return crypto.createHash('md5').update(appid + q + salt + secret, 'utf8').digest('hex');
}

export async function baiduCall(appid, secret, q, { from = 'auto', to = 'zh', timeoutMs = 20000 } = {}) {
  const salt = String(Math.floor(8000 + Math.random() * 90000));
  const params = new URLSearchParams({ q, from, to, appid, salt, sign: sign(appid, q, salt, secret) });
  const url = 'https://fanyi-api.baidu.com/api/trans/vip/translate?' + params.toString();
  const ctl = AbortSignal.timeout(timeoutMs);
  const res = await fetch(url, { headers: { 'User-Agent': 'dsh-baidu-mt/' + PLUGIN_VERSION }, signal: ctl });
  const text = await res.text();
  let j;
  try { j = JSON.parse(text); } catch {
    const e = new Error(`baidu http ${res.status}: ${text.slice(0, 80)}`);
    e.code = String(res.status);
    throw e;
  }
  if (j.error_code) {
    const err = new Error(`baidu error ${j.error_code}: ${j.error_msg}`);
    err.code = String(j.error_code);
    throw err;
  }
  return (j.trans_result || []).map(x => x.dst).join('');
}

// ---- structural validation -------------------------------------------------------
export function validate(src, dst) {
  const probs = [];
  const cs = (src.match(CTRL_RE) || []).slice().sort();
  const cd = (dst.match(CTRL_RE) || []).slice().sort();
  if (cs.join('|') !== cd.join('|')) probs.push('ctrl-lost');
  const sn = (src.match(/\n/g) || []).length;
  const dn = (dst.match(/\n/g) || []).length;
  if (sn !== dn) probs.push(`nl-${sn}>${dn}`);
  const ps = (src.match(PCT_RE) || []).slice().sort();
  const pd = (dst.match(PCT_RE) || []).slice().sort();
  if (ps.join('|') !== pd.join('|')) probs.push('pct-lost');
  return probs;
}

// ---- the ONE untranslated predicate (readSrcs and runMerge share it) -------------
// A value is untranslated when absent, empty, or echoing its own key. Anything
// else — including whitespace-only strings — counts as an existing real
// translation and is never overwritten by a merge.
export function isUntranslated(value, key) {
  return value === undefined || value === null || value === '' || value === key;
}

// Fullwidth digits (ＢＡＩＤＵ style Ｕ+FF10..FF19) normalize to ASCII so a
// legitimate ３つ→3个 conversion survives the hallucinated-digit scrub.
export function normalizeDigits(s) {
  return String(s).replace(FULLWIDTH_DIGITS, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFF10 + 0x30));
}

// ---- mechanical MT-artifact cleanup ----------------------------------------------
export function clean(src, dst) {
  const stats = [];
  let t = dst;
  if (t.includes('“') || t.includes('”')) { t = t.replace(/“/g, '「').replace(/”/g, '」'); stats.push('quotes'); }
  const srcDigits = new Set((normalizeDigits(src).match(DIGIT_RUN) || []));
  // scrub digits ONLY outside ctrl tokens (token interiors are sacred)
  const parts = t.split(CTRL_RE_SINGLE);
  const rebuilt = parts.map((p, i) => {
    if (i % 2 === 1) return p; // ctrl token interior: sacred
    const runs = p.match(DIGIT_RUN);
    if (!runs) return p;
    return p.replace(DIGIT_RUN, (m) => (srcDigits.has(normalizeDigits(m)) ? m : ''));
  });
  const t2 = rebuilt.join('');
  if (t2 !== t) { stats.push('digits'); t = t2; }
  const t3 = t.replace(/\\{2,}(?=[A-Za-z]\[)/g, '\\');
  if (t3 !== t) { stats.push('dbl-bslash'); t = t3; }
  let acc = '';
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '\\' && (i + 1 >= t.length || !KEEP_AFTER_BS.has(t[i + 1]))) continue; // drop stray bs
    acc += ch;
  }
  if (acc !== t) { stats.push('lone-bslash'); t = acc; }
  return { text: t, stats };
}

// ---- result classification --------------------------------------------------------
// ok            : structurally clean translation
// degraded      : translation kept although Baidu dropped EVERY ctrl code
//                 (render-safe plain text, but visually regressed — counted and
//                 reported separately, never mixed into clean ok)
// net-fail      : transport/retry exhaustion — retriable, not content-invalid
// api-empty     : HTTP 200 with no trans_result (often content filtering)
// quarantined   : structural mismatch (ctrl/nl/pct) — kept out of merges
export function classifyResult(src, out, lastErr = null) {
  if (!out || !out.trim()) {
    return lastErr
      ? { ok: false, probs: ['net-fail'], degraded: false }
      : { ok: false, probs: ['api-empty'], degraded: false };
  }
  const probs = validate(src, out);
  if (probs.length === 0) return { ok: true, probs: [], degraded: false };
  if (probs.length === 1 && probs[0] === 'ctrl-lost' && !(out.match(CTRL_RE) || []).length) {
    return { ok: true, probs: ['ctrl-dropped-degraded'], degraded: true };
  }
  return { ok: false, probs, degraded: false };
}

// ---- checkpoint loading (tolerant, deterministic) ---------------------------------
// Winner rule: the LAST ok record for a src wins; a non-ok record never
// displaces an existing entry, and the first failure keeps its slot for
// diagnostics. Poisoned v1 records (ok=true, empty dst) are normalized to
// not-ok and counted as malformed — they can never reach a merge.
export function loadCkpt(ckptPath) {
  const best = {};
  const state = { found: false, lines: 0, unparseable: 0, malformed: 0 };
  if (!fs.existsSync(ckptPath)) return { best, ...state };
  state.found = true;
  for (const line of fs.readFileSync(ckptPath, 'utf8').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    state.lines++;
    let r;
    try { r = JSON.parse(s); } catch { state.unparseable++; continue; }
    if (!r || typeof r.src !== 'string') { state.malformed++; continue; }
    if (r.ok && !(r.dst && String(r.dst).trim())) {
      r = { ...r, ok: false, probs: [...(r.probs || []), 'malformed-empty-result'] };
      state.malformed++;
    }
    const prev = best[r.src];
    const newGood = !!(r.ok && r.dst);
    if (!prev || newGood) best[r.src] = r; // last-ok-wins; failures hold their slot
  }
  return { best, ...state };
}

export function statsOf(ckptPath) {
  const { best, found, lines, unparseable, malformed } = loadCkpt(ckptPath);
  if (!found) return { error: 'checkpoint-not-found', path: ckptPath };
  let ok = 0, degradedOk = 0, quarantined = 0, netFail = 0, apiEmpty = 0;
  const reasons = {};
  for (const r of Object.values(best)) {
    if (r.ok && r.dst) {
      if (r.degraded) degradedOk++; else ok++;
      continue;
    }
    const probs = r.probs || [];
    if (probs.includes('net-fail')) { netFail++; }
    else if (probs.includes('api-empty')) { apiEmpty++; }
    else if (probs.length) { quarantined++; }
    else { apiEmpty++; } // defensive: not-ok without probs still counts as empty
    for (const p of probs) {
      const k = p.split('>')[0];
      reasons[k] = (reasons[k] || 0) + 1;
    }
  }
  const unique = Object.keys(best).length;
  return {
    path: ckptPath, ok, degradedOk, quarantined, netFail, apiEmpty,
    malformed, unparseable, lines, unique, duplicates: lines - unique, reasons,
  };
}

function atomicWrite(file, content) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
}

// Dedupe + normalize a checkpoint in place (atomically). Keeps the winning
// record per src under the documented winner rule; writes schema v2.
export function compactCkpt(ckptPath) {
  const { best, found, lines, unparseable } = loadCkpt(ckptPath);
  if (!found) return { error: 'checkpoint-not-found', path: ckptPath };
  const outLines = Object.values(best).map((r) => JSON.stringify({
    v: CKPT_SCHEMA_VERSION,
    ts: r.ts || Date.now(),
    src: r.src,
    dst: r.ok ? r.dst : (r.dst || ''),
    ok: !!r.ok && !!r.dst,
    probs: r.probs || [],
    degraded: !!r.degraded,
  }));
  atomicWrite(ckptPath, outLines.length ? outLines.join('\n') + '\n' : '');
  return { path: ckptPath, beforeLines: lines, afterLines: outLines.length, removed: lines - outLines.length, unparseableSkipped: unparseable };
}

// ---- translation runner ------------------------------------------------------------
export async function runTranslate(opts) {
  const { appid, secret, srcs, workers = 10, qpsCap = 10, limit = 0, ckptPath } = opts;
  const { best } = loadCkpt(ckptPath);
  // Resume rule: ok+dst records count as done — degraded (ctrl-dropped
  // accepted) ones included; they are usable plain text and re-running them
  // would only burn quota without recovering control codes.
  const goodSet = new Set(Object.entries(best).filter(([, r]) => r.ok && r.dst).map(([k]) => k));
  let todo = srcs.filter(s => !goodSet.has(s));
  if (limit) todo = todo.slice(0, limit);
  fs.mkdirSync(path.dirname(ckptPath), { recursive: true });
  const interval = 1000 / Math.max(0.1, Math.min(qpsCap, 10));
  let nextSlot = 0;
  let stopped = false;
  let cooldownUntil = 0;
  let rateHits = 0;
  const cnt = { ok: 0, degraded: 0, quar: 0, netFail: 0, apiEmpty: 0 };
  const sleep = (ms) => new Promise(r => setTimeout(r, Math.max(0, ms)));
  // Exactly one slot reservation per item; cooldown waiting consumes no slot.
  const acquireSlot = async () => {
    for (;;) {
      if (stopped) return false;
      const now = Date.now();
      if (now < cooldownUntil) { await sleep(Math.min(250, cooldownUntil - now)); continue; }
      const t = Math.max(now, nextSlot);
      nextSlot = t + interval;
      if (t > now) await sleep(t - now);
      return true;
    }
  };
  const worker = async (s) => {
    if (stopped) return;
    if (!(await acquireSlot())) return;
    let out = '';
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        out = await baiduCall(appid, secret, s);
        rateHits = 0;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const msg = String(e.message || e);
        console.log(`ERR[${s.slice(0, 16)}] ${msg.slice(0, 70)}`);
        if (/54004/.test(msg)) { stopped = true; console.log('QUOTA EXHAUSTED (54004) - stopping'); return; }
        if (/54003|timed out|ECONN|socket/i.test(msg)) {
          rateHits++;
          const backoff = Math.min(30000, 2000 * Math.pow(2, rateHits - 1));
          cooldownUntil = Math.max(cooldownUntil, Date.now() + backoff);
          await new Promise(r => setTimeout(r, backoff));
          continue;
        }
        break;
      }
    }
    const { ok, probs, degraded } = classifyResult(s, out, lastErr);
    fs.appendFileSync(ckptPath, JSON.stringify({ v: CKPT_SCHEMA_VERSION, ts: Date.now(), src: s, dst: out, ok, probs, degraded }) + '\n');
    if (ok && !degraded) cnt.ok++;
    else if (ok && degraded) cnt.degraded++;
    else if (probs.includes('net-fail')) cnt.netFail++;
    else if (probs.includes('api-empty') && probs.length === 1) cnt.apiEmpty++;
    else cnt.quar++;
    const n = cnt.ok + cnt.degraded + cnt.quar + cnt.netFail + cnt.apiEmpty;
    if (n % 50 === 0) console.log(`progress ${n}/${todo.length} ok=${cnt.ok} degraded=${cnt.degraded} quar=${cnt.quar} netFail=${cnt.netFail} empty=${cnt.apiEmpty}`);
  };
  const queue = todo.slice();
  const runners = Array.from({ length: Math.max(1, Math.min(workers, queue.length || 1)) }, async () => {
    while (queue.length && !stopped) {
      const s = queue.shift();
      if (s === undefined) break;
      await worker(s);
    }
  });
  await Promise.all(runners);
  return { chunk: todo.length, ...cnt, stats: statsOf(ckptPath) };
}

// ---- precise-first merge ------------------------------------------------------------
export function runMerge(opts) {
  const { basePath, ckptPath, outPath, revertLedger } = opts;
  const fin = JSON.parse(fs.readFileSync(basePath, 'utf8'));
  const { best } = loadCkpt(ckptPath);
  let fills = 0, kept = 0, degradedFills = 0;
  const reverted = [];
  const hist = {};
  for (const [k, r] of Object.entries(best)) {
    if (!(r.ok && r.dst)) continue;
    const cur = fin[k];
    if (!isUntranslated(cur, k)) { kept++; continue; } // precise-first, one predicate
    const { text, stats } = clean(k, r.dst);
    for (const s of stats) hist[s] = (hist[s] || 0) + 1;
    if (validate(k, text).length) { reverted.push({ src: k, probs: validate(k, text) }); continue; }
    fin[k] = text; fills++;
    if (r.degraded) degradedFills++;
  }
  atomicWrite(outPath, JSON.stringify(fin, null, 1));
  if (revertLedger) fs.writeFileSync(revertLedger, JSON.stringify(reverted, null, 1));
  return { fills, keptExisting: kept, degradedFills, revertedPostClean: reverted.length, cleanupHist: hist, outPath };
}

// ---- per-session consent gate (pure decision; the ask flow lives in index.js) ------
// restricted content ALWAYS needs a grant for the calling session; mode no
// longer exempts it. Ordinary content is allowed (routing policy is guidance).
export function decideGate({ taskKind = 'any', hasGrant = false } = {}) {
  if (taskKind === 'restricted' && !hasGrant) return { action: 'ask' };
  return { action: 'allow' };
}

// ---- strict boolean coercion (the 'False'-string trap) ------------------------
// Tool transports may deliver booleans as strings. ONLY genuine booleans and
// unambiguous spellings count; anything else — including the string 'False',
// which is truthy in JS and once masqueraded as restricted=true in production
// (observed live 2026-12-21) — coerces to false. Fail-closed for the
// restricted claim: an unrecognized flag never buys a confirmation card.
export function asBool(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const s = value.trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes') return true;
    if (s === '' || s === 'false' || s === '0' || s === 'no') return false;
  }
  return false;
}

// ---- precheck sampling (pure, bounded) -----------------------------------------
// A restricted claim is never taken at face value: the batch is sampled and an
// independent judge model verifies it. Sampling caps keep the token cost small.
export function buildReviewSample(srcs, { maxStrings = 30, maxChars = 3000 } = {}) {
  const sample = [];
  let chars = 0;
  for (const s of srcs) {
    const str = String(s ?? '');
    if (sample.length >= maxStrings) break;
    if (chars + str.length > maxChars && sample.length > 0) break;
    sample.push(str);
    chars += str.length;
  }
  return { sample, total: srcs.length, covered: sample.length, chars };
}

// Defensive verdict extraction: the judge must reply with a JSON object; we
// accept it bare or embedded in prose, and require an explicit boolean.
export function parseVerdict(text) {
  if (!text) return null;
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (!j || typeof j.restricted !== 'boolean') return null;
    return { restricted: j.restricted, reason: String(j.reason || '').slice(0, 200) };
  } catch { return null; }
}

export async function probe(opts) {
  const { appid, secret } = opts;
  try {
    const out = await baiduCall(appid, secret, '確認テスト。');
    return { ok: true, sample: out, version: PLUGIN_VERSION };
  } catch (e) {
    return { ok: false, code: e.code || null, message: String(e.message || e).slice(0, 120), version: PLUGIN_VERSION };
  }
}
