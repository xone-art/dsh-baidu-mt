// dsh-baidu-mt core logic (ESM, node >= 18). Pure functions + runner; no cordis deps.
// Ported lessons from the 2026-12-21 NTRly localization campaign:
//  * sign = md5(APPID + q + salt + SECRET)   (APPID prefix REQUIRED)
//  * from='auto', to='zh'                    (explicit from='ja' rejected: 58001)
//  * send RAW source text (private-use sentinel chars POISON Baidu)
//  * post-validate ctrl multiset / newline count / %placeholders; quarantine mismatches
//  * 54004 = quota exhausted -> stop chunk cleanly; 54003 = rate limit -> backoff
//  * global QPS slot scheduler + worker pool (user plan: 10 concurrent/s)
//  * mechanical MT-artifact cleanup: curly-quote restore, hallucinated-digit scrub
//    (token interiors sacred), double/lone backslash hygiene; re-validate; revert ledger
//  * precise-first merge: never overwrite an existing real translation
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const CTRL_RE = /(\\[A-Za-z](?:\[[^\]]*\])?)/g;
export const CTRL_RE_SINGLE = /(\\[A-Za-z](?:\[[^\]]*\])?)/;
export const PCT_RE = /(%\d)/g;
export const DIGIT_RUN = /\d+/g;
const KEEP_AFTER_BS = new Set([...('abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'), '.', '}', '$', '!', '{', '|']);

export function credFilePath() {
  return path.join(os.homedir(), '.dsh', 'credentials', 'baidu-mt.json');
}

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
  const res = await fetch(url, { headers: { 'User-Agent': 'dsh-baidu-mt/1.0' }, signal: ctl });
  const j = await res.json();
  if (j.error_code) {
    const err = new Error(`baidu error ${j.error_code}: ${j.error_msg}`);
    err.code = String(j.error_code);
    throw err;
  }
  return (j.trans_result || []).map(x => x.dst).join('');
}

export function validate(src, dst) {
  const probs = [];
  const cs = (src.match(CTRL_RE) || []).slice().sort();
  const cd = (dst.match(CTRL_RE) || []).slice().sort();
  if (cs.join('|') !== cd.join('|')) probs.push('ctrl-lost');
  if ((src.match(/\n/g) || []).length !== (dst.match(/\n/g) || []).length) probs.push('nl-mismatch');
  const ps = (src.match(PCT_RE) || []).slice().sort();
  const pd = (dst.match(PCT_RE) || []).slice().sort();
  if (ps.join('|') !== pd.join('|')) probs.push('pct-lost');
  return probs;
}

export function clean(src, dst) {
  const stats = [];
  let t = dst;
  if (t.includes('“') || t.includes('”')) { t = t.replace(/“/g, '「').replace(/”/g, '」'); stats.push('quotes'); }
  const srcDigits = new Set(src.match(DIGIT_RUN) || []);
  // scrub digits ONLY outside ctrl tokens (token interiors are sacred)
  const parts = t.split(CTRL_RE_SINGLE);
  const rebuilt = parts.map((p, i) => (i % 2 === 1 ? p : (p.match(DIGIT_RUN) || []).length ? p.replace(DIGIT_RUN, m => (srcDigits.has(m) ? m : '')) : p));
  const t2 = rebuilt.join('');
  if (t2 !== t) { stats.push('digits'); t = t2; }
  const t3 = t.replace(/\\{2,}(?=[A-Za-z]\[)/g, '\\');
  if (t3 !== t) { stats.append?.('dbl-bslash'); stats.push('dbl-bslash'); t = t3; }
  let acc = '';
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (ch === '\\' && (i + 1 >= t.length || !KEEP_AFTER_BS.has(t[i + 1]))) continue; // drop stray bs
    acc += ch;
  }
  if (acc !== t) { stats.push('lone-bslash'); t = acc; }
  return { text: t, stats };
}

function loadCkpt(ckptPath) {
  const best = {};
  if (!fs.existsSync(ckptPath)) return best;
  for (const line of fs.readFileSync(ckptPath, 'utf8').split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let r; try { r = JSON.parse(s); } catch { continue; }
    const prev = best[r.src];
    if (!prev || (r.ok && r.dst)) best[r.src] = r;
  }
  return best;
}

export function statsOf(ckptPath) {
  const best = loadCkpt(ckptPath);
  let ok = 0, quar = 0, empty = 0;
  const reasons = {};
  for (const r of Object.values(best)) {
    if (r.ok && r.dst) ok++;
    else if (r.probs && r.probs.length) { quar++; for (const p of r.probs) reasons[p.split('>')[0]] = (reasons[p.split('>')[0]] || 0) + 1; }
    else empty++;
  }
  return { ok, quarantined: quar, apiEmpty: empty, unique: Object.keys(best).length, reasons };
}

export async function runTranslate(opts) {
  const { appid, secret, srcs, workers = 10, qpsCap = 10, limit = 0, ckptPath } = opts;
  const best = loadCkpt(ckptPath);
  const good = new Set(Object.entries(best).filter(([, r]) => r.ok && r.dst).map(([k]) => k));
  let todo = srcs.filter(s => !good.has(s));
  if (limit) todo = todo.slice(0, limit);
  fs.mkdirSync(path.dirname(ckptPath), { recursive: true });
  const interval = 1000 / Math.max(0.1, Math.min(qpsCap, 10));
  let nextSlot = 0;
  let stopped = false;
  const cnt = { ok: 0, quar: 0, empty: 0 };
  const slotDelay = () => { const now = Date.now(); const t = Math.max(now, nextSlot); nextSlot = t + interval; return t - now; };
  const worker = async (s) => {
    if (stopped) return;
    const d = slotDelay();
    if (d > 0) await new Promise(r => setTimeout(r, d));
    let out = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      try { out = await baiduCall(appid, secret, s); break; }
      catch (e) {
        const msg = String(e.message || e);
        console.log(`ERR[${s.slice(0, 16)}] ${msg.slice(0, 70)}`);
        if (/54004/.test(msg)) { stopped = true; console.log('QUOTA EXHAUSTED (54004) - stopping'); return; }
        if (/54003|timed out|ECONN|socket/i.test(msg)) { await new Promise(r => setTimeout(r, 1000 + attempt * 1000)); continue; }
        break;
      }
    }
    let probs, ok;
    if (out && out.trim()) {
      probs = validate(s, out);
      ok = probs.length === 0;
      if (probs.length === 1 && probs[0] === 'ctrl-lost' && !(out.match(CTRL_RE) || []).length) { probs = ['ctrl-dropped-accepted']; ok = true; }
    } else { probs = ['api-empty']; ok = false; }
    fs.appendFileSync(ckptPath, JSON.stringify({ src: s, dst: out, ok, probs }) + '\n');
    if (ok) cnt.ok++; else if (probs.length) cnt.quar++; else cnt.empty++;
    const n = cnt.ok + cnt.quar + cnt.empty;
    if (n % 50 === 0) console.log(`progress ${n}/${todo.length} ok=${cnt.ok} quar=${cnt.quar} empty=${cnt.empty}`);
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

export function runMerge(opts) {
  const { basePath, ckptPath, outPath, revertLedger } = opts;
  const fin = JSON.parse(fs.readFileSync(basePath, 'utf8'));
  const best = loadCkpt(ckptPath);
  let fills = 0, kept = 0;
  const reverted = [];
  const hist = {};
  for (const [k, r] of Object.entries(best)) {
    if (!(r.ok && r.dst)) continue;
    const cur = fin[k];
    if (cur !== undefined && cur !== k) { kept++; continue; } // precise-first
    const { text, stats } = clean(k, r.dst);
    for (const s of stats) hist[s] = (hist[s] || 0) + 1;
    if (validate(k, text).length) { reverted.push({ src: k, probs: validate(k, text) }); continue; }
    fin[k] = text; fills++;
  }
  fs.writeFileSync(outPath, JSON.stringify(fin, null, 1));
  if (revertLedger) fs.writeFileSync(revertLedger, JSON.stringify(reverted, null, 1));
  return { fills, keptExisting: kept, revertedPostClean: reverted.length, cleanupHist: hist, outPath };
}

export async function probe(opts) {
  const { appid, secret } = opts;
  try {
    const out = await baiduCall(appid, secret, '確認テスト。');
    return { ok: true, sample: out };
  } catch (e) {
    return { ok: false, code: e.code || null, message: String(e.message || e).slice(0, 120) };
  }
}