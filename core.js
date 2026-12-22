// dsh-baidu-mt core logic v3.3.1 (ESM, node >= 18). Pure functions + runner; no cordis deps.
// Lessons distilled from production runs of the Baidu Translate API:
//  * sign = md5(APPID + q + salt + SECRET)   (APPID prefix REQUIRED)
//  * from='auto', to='zh'                    (explicit from='ja' rejected: 58001)
//  * send RAW source text (private-use sentinel chars POISON Baidu)
//  * post-validate ctrl multiset / newline count / %placeholders; quarantine mismatches
//  * 54004 = quota exhausted -> stop chunk cleanly; 54003 = rate limit -> adaptive cooldown
//  * global QPS slot scheduler + worker pool (cap 100, v3.3 default 10)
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

export const PLUGIN_VERSION = '3.3.1';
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
//                 NOTE: the merge stage still re-validates strictly, so any
//                 ctrl-dropped result is reverted to the ledger and never shipped.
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
  if (!found) return { error: 'checkpoint-not-found', path: ckptPath, cwd: process.cwd() };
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
// ---- file-format adapters (v3.2): json / csv / tsv / srt / text --------------
// The work pool is no longer tied to one file convention. Every adapter yields
// UNITS {id, src, ...position} for untranslated positions and writes results
// back while preserving everything else (precise-first stays universal: an
// existing real translation is never overwritten). The checkpoint remains keyed
// by source TEXT, so resume works across formats and duplicate sources pay once.
export const FORMATS = ['json', 'csv', 'tsv', 'srt', 'text'];

export function detectFormat(filePath, explicit) {
  if (explicit && explicit !== 'auto') {
    const f = String(explicit).toLowerCase();
    if (!FORMATS.includes(f)) throw new Error('unknown format: ' + explicit + ' (known: ' + FORMATS.join(', ') + ')');
    return f;
  }
  const ext = path.extname(String(filePath)).toLowerCase();
  if (ext === '.json') return 'json';
  if (ext === '.csv') return 'csv';
  if (ext === '.tsv') return 'tsv';
  if (ext === '.srt') return 'srt';
  if (ext === '.txt' || ext === '.md' || ext === '.log') return 'text';
  try {
    const head = fs.readFileSync(filePath, 'utf8').slice(0, 4096).trimStart();
    if (head.startsWith('{') || head.startsWith('[')) return 'json';
    if (/\d{2}:\d{2}:\d{2}[,.]\d{3}\s*-->/.test(head)) return 'srt';
    if (head.includes('\t')) return 'tsv';
    if (head.includes(',')) return 'csv';
    return 'text';
  } catch { return 'json'; }
}

// Minimal RFC4180-ish delimited parser/serializer (quotes, doubled quotes,
// embedded newlines). CR is ignored; LF terminates rows.
export function parseDelimited(text, delim) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQ = false;
      } else field += c;
    } else if (c === '"' && field === '') { inQ = true; }
    else if (c === delim) { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}
export function serializeDelimited(rows, delim) {
  return rows.map((r) => r.map((f) => {
    const s = String(f ?? '');
    return (s.includes('"') || s.includes('\n') || s.includes('\r') || s.includes(delim))
      ? '"' + s.replace(/"/g, '""') + '"'
      : s;
  }).join(delim)).join('\n');
}
export function parseColumns(spec) {
  if (!spec) return { source: 0, target: 1, header: false };
  const parts = String(spec).split(',').map((s) => s.trim()).filter(Boolean);
  const nums = parts.filter((p) => /^-?\d+$/.test(p)).map(Number);
  return {
    source: nums.length > 0 ? nums[0] : 0,
    target: nums.length > 1 ? nums[1] : 1,
    header: parts.some((p) => p.toLowerCase() === 'header'),
  };
}

function getByPtr(root, ptr) {
  let n = root;
  for (const seg of ptr) {
    if (n === null || typeof n !== 'object') return undefined;
    n = n[seg];
  }
  return n;
}
function setByPtr(root, ptr, value) {
  let node = root;
  for (let i = 0; i < ptr.length - 1; i++) {
    const seg = ptr[i];
    const nextIsIndex = /^\d+$/.test(String(ptr[i + 1]));
    if (node[seg] === undefined || node[seg] === null || typeof node[seg] !== 'object') {
      node[seg] = nextIsIndex ? [] : {};
    }
    node = node[seg];
  }
  node[ptr[ptr.length - 1]] = value;
  return root;
}

// Self-contained JSON (MTool heritage, generalized): object leaves whose value
// is empty/null or echoes the immediate key are candidates; the SOURCE text is
// the key itself. Meta keys are skipped; array-element leaves are skipped (no
// derivable source). Identifier-keyed files belong in paired mode instead.
function jsonSelfUnits(data) {
  const units = [];
  let total = 0;
  const walk = (node, ptr) => {
    if (Array.isArray(node)) return; // array leaves: no derivable source; skipped
    if (node && typeof node === 'object') {
      for (const [k, v] of Object.entries(node)) {
        if (k.startsWith('MTool_Meta')) continue;
        walk(v, ptr.concat(k));
      }
      return;
    }
    if (typeof node !== 'string' && node !== null) return; // numbers/booleans: not text
    if (!ptr.length) return; // bare root scalar: no key to source from
    total++;
    const key = String(ptr[ptr.length - 1]);
    if (node === null || node === '' || node === key) units.push({ id: ptr.join('\u0001'), src: key, ptr });
  };
  walk(data, []);
  return { units, total };
}

// Paired JSON: a source file supplies leaf strings (aligned by property path);
// the target file's missing/empty/echoing leaves become units. This is the
// general i18n pattern (en.json + zh.json) and works at any nesting depth.
function collectSourceLeaves(node, ptr, out) {
  if (Array.isArray(node)) { node.forEach((v, i) => collectSourceLeaves(v, ptr.concat(i), out)); return out; }
  if (node && typeof node === 'object') {
    for (const [k, v] of Object.entries(node)) {
      if (k.startsWith('MTool_Meta')) continue;
      collectSourceLeaves(v, ptr.concat(k), out);
    }
    return out;
  }
  if (typeof node === 'string' && node.trim() !== '' && ptr.length) out.push({ ptr, src: node });
  return out;
}
function jsonPairedUnits(srcData, tgtData) {
  const units = [];
  const srcLeaves = collectSourceLeaves(srcData, [], []);
  for (const { ptr, src } of srcLeaves) {
    const tv = getByPtr(tgtData, ptr);
    const key = String(ptr[ptr.length - 1]);
    const untranslated = tv === undefined || tv === null || tv === '' || (typeof tv === 'string' && tv === key);
    if (untranslated) units.push({ id: ptr.join('\u0001'), src, ptr });
  }
  return { units, total: srcLeaves.length };
}

function delimUnits(rows, cols, all) {
  const units = [];
  const start = cols.header ? 1 : 0;
  let total = 0;
  for (let r = start; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length <= Math.max(cols.source, cols.target)) continue;
    total++;
    const src = String(row[cols.source] ?? '');
    const tgt = String(row[cols.target] ?? '');
    if (!src.trim()) continue; // no source -> nothing to translate
    if (all || tgt.trim() === '') units.push({ id: 'r' + r, src, row: r, col: cols.target });
  }
  return { units, total };
}

function parseSrtBlocks(text) {
  const norm = text.replace(/\r\n/g, '\n');
  return norm.split(/\n\n+/).map((b, i) => {
    const lines = b.split('\n');
    const t = lines.findIndex((l) => l.includes('-->'));
    if (t === -1) return { i, kind: 'other', lines };
    const textLines = lines.slice(t + 1);
    // A file-final newline leaves a phantom empty last line inside the final
    // cue; drop trailing empties so cue source text is exactly the caption.
    while (textLines.length && textLines[textLines.length - 1] === '') textLines.pop();
    return { i, kind: 'cue', indexLines: lines.slice(0, t), timeLine: lines[t], textLines };
  });
}
function srtUnits(blocks) {
  const units = [];
  let total = 0;
  for (const b of blocks) {
    if (b.kind !== 'cue') continue;
    const src = b.textLines.join('\n');
    if (!src.trim()) continue; // empty cue: nothing to translate
    total++;
    units.push({ id: 'c' + b.i, src, block: b.i });
  }
  return { units, total };
}
function textUnits(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(eol === '\r\n' ? /\r\n/ : /\n/);
  const units = [];
  lines.forEach((l, i) => { if (l.trim() !== '') units.push({ id: 'l' + i, src: l, line: i }); });
  return { units, total: lines.length, eol, trailingNl: /\n$/.test(text) };
}

// Read the work pool of a file. Returns {format, mode?, units, total}.
export function readUnits(filePath, opts = {}) {
  const format = detectFormat(filePath, opts.format);
  if (format === 'json') {
    const tgt = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (opts.sourceFile) {
      const src = JSON.parse(fs.readFileSync(opts.sourceFile, 'utf8'));
      const { units, total } = jsonPairedUnits(src, tgt);
      return { format, mode: 'paired', units, total };
    }
    const { units, total } = jsonSelfUnits(tgt);
    return { format, mode: 'self', units, total };
  }
  if (format === 'csv' || format === 'tsv') {
    const delim = format === 'tsv' ? '\t' : ',';
    const rows = parseDelimited(fs.readFileSync(filePath, 'utf8'), delim);
    const { units, total } = delimUnits(rows, opts.columns || parseColumns(null), !!opts.all);
    return { format, units, total };
  }
  if (format === 'srt') {
    const { units, total } = srtUnits(parseSrtBlocks(fs.readFileSync(filePath, 'utf8')));
    return { format, units, total };
  }
  const tu = textUnits(fs.readFileSync(filePath, 'utf8'));
  return { format, units: tu.units, total: tu.total };
}

// Fill results (src -> dst) into a COPY of the work file at outPath (atomic).
// Positions holding a real translation are preserved (precise-first); paired
// mode creates missing target leaves. Returns fill/keep/miss counts.
export function applyUnits(filePath, outPath, results, opts = {}) {
  const work = readUnits(filePath, opts);
  const format = work.format;
  let filled = 0, kept = 0, missing = 0;
  if (format === 'json') {
    const tgt = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (opts.sourceFile) {
      const src = JSON.parse(fs.readFileSync(opts.sourceFile, 'utf8'));
      for (const { ptr, src: s } of collectSourceLeaves(src, [], [])) {
        const tv = getByPtr(tgt, ptr);
        const key = String(ptr[ptr.length - 1]);
        const alreadyTranslated = !(tv === undefined || tv === null || tv === '' || (typeof tv === 'string' && tv === key));
        if (alreadyTranslated) { kept++; continue; }
        const dst = results[s];
        if (dst === undefined) { missing++; continue; }
        setByPtr(tgt, ptr, dst); filled++;
      }
    } else {
      // Existing real translations are invisible to the unit set; count them
      // from the read snapshot so the kept figure is honest (B5).
      kept += Math.max(0, work.total - work.units.length);
      for (const u of work.units) {
        const cur = getByPtr(tgt, u.ptr);
        const key = String(u.ptr[u.ptr.length - 1]);
        if (!(cur === null || cur === undefined || cur === '' || cur === key)) continue; // raced edit: preserve
        const dst = results[u.src];
        if (dst === undefined) { missing++; continue; }
        setByPtr(tgt, u.ptr, dst); filled++;
      }
    }
    atomicWrite(outPath, JSON.stringify(tgt, null, 1));
    return { format, filled, kept, missing, outPath };
  }
  if (format === 'csv' || format === 'tsv') {
    const delim = format === 'tsv' ? '\t' : ',';
    const text = fs.readFileSync(filePath, 'utf8');
    const rows = parseDelimited(text, delim);
    const cols = opts.columns || parseColumns(null);
    const trailingNl = /\n$/.test(text);
    const { units } = delimUnits(rows, cols, true); // every sourced row gets positioned
    for (const u of units) {
      const cur = String(rows[u.row][u.col] ?? '');
      if (cur.trim() !== '' && !opts.all) { kept++; continue; }
      const dst = results[u.src];
      if (dst === undefined) { missing++; continue; }
      rows[u.row][u.col] = dst; filled++;
    }
    const serialized = serializeDelimited(rows, delim);
    atomicWrite(outPath, trailingNl ? serialized + '\n' : serialized);
    return { format, filled, kept, missing, outPath };
  }
  if (format === 'srt') {
    const text = fs.readFileSync(filePath, 'utf8');
    const blocks = parseSrtBlocks(text);
    for (const b of blocks) {
      if (b.kind !== 'cue') continue;
      const src = b.textLines.join('\n');
      if (!src.trim()) continue;
      const dst = results[src];
      if (dst === undefined) { missing++; continue; }
      b.lines = [...b.indexLines, b.timeLine, ...dst.split('\n')];
      filled++;
    }
    const outText = blocks.map((b) => b.lines.join('\n')).join('\n\n') + (/\n$/.test(text) ? '\n' : '');
    atomicWrite(outPath, outText);
    return { format, filled, kept, missing, outPath };
  }
  const text = fs.readFileSync(filePath, 'utf8');
  const tu = textUnits(text);
  const lines = text.split(tu.eol === '\r\n' ? /\r\n/ : /\n/);
  // A trailing EOL yields a phantom empty last element; pop it and re-append
  // the EOL after filling, so it is never double-counted.
  const hadTrailingEol = lines.length > 0 && lines[lines.length - 1] === '';
  if (hadTrailingEol) lines.pop();
  for (const u of tu.units) {
    const dst = results[u.src];
    if (dst === undefined) { missing++; continue; }
    lines[u.line] = dst; filled++;
  }
  atomicWrite(outPath, lines.join(tu.eol) + (hadTrailingEol ? tu.eol : ''));
  return { format, filled, kept, missing, outPath };
}

// Checkpoint -> usable result map (ok records with dst, degraded included).
export function okResults(ckptPath) {
  const { best } = loadCkpt(ckptPath);
  const map = {};
  for (const [src, r] of Object.entries(best)) if (r.ok && r.dst) map[src] = r.dst;
  return map;
}

export async function runTranslate(opts) {
  const { appid, secret, srcs, workers = 10, qpsCap = 10, limit = 0, ckptPath, from = 'auto', to = 'zh' } = opts;
  const { best } = loadCkpt(ckptPath);
  // Resume rule: ok+dst records count as done — degraded (ctrl-dropped
  // accepted) ones included; they are usable plain text and re-running them
  // would only burn quota without recovering control codes.
  const goodSet = new Set(Object.entries(best).filter(([, r]) => r.ok && r.dst).map(([k]) => k));
  let todo = srcs.filter(s => !goodSet.has(s));
  if (limit) todo = todo.slice(0, limit);
  fs.mkdirSync(path.dirname(ckptPath), { recursive: true });
  const wBound = Math.max(1, Math.min(Math.floor(Number(workers) || 10), 100));
  const interval = 1000 / Math.max(0.1, Math.min(Math.max(0.1, Number(qpsCap) || wBound), 100));
  let nextSlot = 0;
  let stopped = false;
  let cooldownUntil = 0;
  let rateHits = 0;
  const cnt = { ok: 0, degraded: 0, quar: 0, netFail: 0, apiEmpty: 0 };
  const t0 = Date.now();
  let inflight = 0;
  let peakInflight = 0;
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
    inflight++;
    if (inflight > peakInflight) peakInflight = inflight;
    let out = '';
    let lastErr = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        out = await baiduCall(appid, secret, s, { from, to });
        rateHits = 0;
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const msg = String(e.message || e);
        console.log(`ERR[${s.slice(0, 16)}] ${msg.slice(0, 70)}`);
        if (/54004/.test(msg)) { stopped = true; console.log('QUOTA EXHAUSTED (54004) - stopping'); inflight--; return; }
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
    inflight--;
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
  const runners = Array.from({ length: Math.max(1, Math.min(wBound, queue.length || 1)) }, async () => {
    while (queue.length && !stopped) {
      const s = queue.shift();
      if (s === undefined) break;
      await worker(s);
    }
  });
  await Promise.all(runners);
  return { chunk: todo.length, ...cnt, elapsedMs: Date.now() - t0, peakInflight, stats: statsOf(ckptPath) };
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

// ---- per-session consent gate (pure REFERENCE decision; exported for tests — the
// ---- live ask flow AND the mode hard gate live in index.js / admitCall) ----------
// restricted content ALWAYS needs a grant for the calling session; mode no
// longer exempts it. Ordinary batches are governed there by the mode hard gate.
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

// ---- concurrency bounds (v3.3) ---------------------------------------------------
// Settings-driven parallel channel count: integer 1..100; empty/null/garbage -> fallback.
export function clampConcurrency(value, fallback = 10) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(1, Math.min(n, 100));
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
