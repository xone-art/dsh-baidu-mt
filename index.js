// dsh-baidu-mt v2.0 — 补译小灶 · 百度机译通道 (host layer)
// BOUNDARY CONTRACT: translation GENERATION happens on the USER'S OWN external
// Baidu Translate service (user-supplied credential). The agent/plugin only
// prepares inputs, transports requests, validates structure, cleans MT artifacts
// and merges results (precise-first). Never used for authoring restricted content.
//
// POLICY (user's switch):
//   mode='all'      -> every translation run may go through Baidu.
//   mode='fallback' -> Baidu serves ONLY content the assistant cannot author
//                      itself (restricted/adult material); each such use requires
//                      an explicit user consent flag in the policy file
//                      (granted by the user in chat or, once the settings UI lands,
//                      in the UI). The agent may READ consent but never fabricate it.
// POLICY STORAGE: ~/.dsh/credentials/baidu-mt.json  {appid, secret, mode, consent, consentAt}
//   (outside the package => share-safe: recipients fill their own keys)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import * as core from './core.js';

const textRender = (_args, value) => [{ type: 'text', text: value }];
export const POLICY_PORT = 47613;

function policyPath() { return core.credFilePath(); }
function readPolicy() {
  const fp = policyPath();
  let p = {};
  if (fs.existsSync(fp)) { try { p = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { p = {}; } }
  return {
    appid: p.appid || process.env.BAIDU_MT_APPID || '',
    secret: p.secret || process.env.BAIDU_MT_SECRET || '',
    mode: p.mode === 'all' ? 'all' : 'fallback',
    consent: !!p.consent,
    consentAt: p.consentAt || null,
    file: fp,
  };
}
function writePolicy(patch) {
  const fp = policyPath();
  let p = {};
  if (fs.existsSync(fp)) { try { p = JSON.parse(fs.readFileSync(fp, 'utf8')); } catch { p = {}; } }
  const np = { ...p, ...patch };
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, JSON.stringify(np, null, 2));
  return np;
}
function masked(p) {
  const s = p.secret || '';
  return { appid: p.appid ? p.appid.slice(0, 4) + '****' + p.appid.slice(-4) : null, secretSet: !!s, secretMasked: s ? s.slice(0, 2) + '****' : null, mode: p.mode, consent: p.consent, consentAt: p.consentAt, file: p.file };
}
function policyGate(p, taskKind) {
  // taskKind: 'any' (plain content) | 'restricted' (content the assistant must not author)
  if (!p.appid || !p.secret) return { ok: false, blocked: 'no-credential', remedy: 'Fill appid/secret in ' + p.file + ' (or pass per-call).' };
  if (p.mode === 'all') return { ok: true };
  if (taskKind !== 'restricted') return { ok: true };
  if (!p.consent) return { ok: false, blocked: 'consent-required', remedy: "mode='fallback': ask the user for consent, then call baidu_mt_policy {action:'set-consent', consent:true}; or set mode='all'." };
  return { ok: true };
}
function ckptFor(file) { return file + '.baidu_ckpt.jsonl'; }
function readSrcs(file) {
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const srcs = [];
  for (const [k, v] of Object.entries(data)) {
    if (k.startsWith('MTool_Meta')) continue;
    const sv = String(v ?? '');
    if (sv === '' || sv === k) srcs.push(k);
  }
  return { srcs, total: Object.keys(data).length };
}

export const inject = ['tools'];

export function apply(ctx, config = {}) {
  // ---- localhost policy server for the settings UI (self-built bridge) -------
  ctx.effect(() => {
    const server = http.createServer((req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'content-type');
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      const origin = req.headers.origin || '';
      const originOk = origin === '' || origin === 'null' || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin);
      if (!originOk) { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, message: 'origin denied', seenOrigin: origin || '(empty)', seenHost: req.headers.host || '' })); return; }
      if (req.url === '/baidu-mt/policy' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(masked(readPolicy())));
        return;
      }
      if (req.url === '/baidu-mt/policy' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          try {
            const b = JSON.parse(body || '{}');
            const patch = {};
            if (typeof b.appid === 'string' && b.appid.trim()) patch.appid = b.appid.trim();
            if (typeof b.secret === 'string' && b.secret.trim()) patch.secret = b.secret.trim();
            if (b.mode === 'all' || b.mode === 'fallback') patch.mode = b.mode;
            if (b.consent === true) { patch.consent = true; patch.consentAt = new Date().toISOString(); patch.consentNote = (typeof b.note === 'string' && b.note) ? b.note : 'ui'; }
            if (b.consent === false) { patch.consent = false; patch.consentAt = null; }
            writePolicy(patch);
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, policy: masked(readPolicy()) }));
          } catch (e) {
            res.writeHead(400, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: false, message: String(e && e.message ? e.message : e).slice(0, 120) }));
          }
        });
        return;
      }
      res.writeHead(404); res.end();
    });
    server.listen(POLICY_PORT, '127.0.0.1', () => console.log('[dsh-baidu-mt] policy server on 127.0.0.1:' + POLICY_PORT));
    server.on('error', (e) => console.log('[dsh-baidu-mt] policy server failed: ' + (e && e.message)));
    return () => server.close();
  });

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_probe',
    description: 'Test the Baidu Translate credential (policy file ~/.dsh/credentials/baidu-mt.json, env BAIDU_MT_APPID/BAIDU_MT_SECRET, or tool args) with one tiny request. Returns ok/sample or error code (54001 sign, 54003 rate, 54004 quota). Also reports routing policy (mode/consent).',
    parameters: { appid: { type: 'string' }, secret: { type: 'string' } },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const p = readPolicy();
      const appid = args?.appid || p.appid, secret = args?.secret || p.secret;
      if (!appid || !secret) return JSON.stringify({ ok: false, message: 'no credential resolved; fill ' + p.file, policy: masked(p) });
      const r = await core.probe({ appid, secret });
      return JSON.stringify({ credential: masked(p), ...r });
    },
    presentCall: (a) => ({ card: 'generic', title: 'Probe Baidu credential', kind: 'read', rawInput: a }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_policy',
    description: "Read or set the routing policy in ~/.dsh/credentials/baidu-mt.json. mode: 'all' = every translation goes through Baidu; 'fallback' = Baidu serves only content the assistant cannot author itself, and restricted-content use then requires consent=true. set-consent records the USER's explicit consent (the agent must have obtained it from the user in conversation first; it may not invent it).",
    parameters: {
      action: { type: 'string', enum: ['get', 'set-mode', 'set-consent'], required: true },
      mode: { type: 'string', enum: ['all', 'fallback'] },
      consent: { type: 'boolean' },
      note: { type: 'string', description: 'Free-text audit note for consent grants (what the user agreed to).' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const p = readPolicy();
      if (args.action === 'get') return JSON.stringify(masked(p));
      if (args.action === 'set-mode') {
        if (args.mode !== 'all' && args.mode !== 'fallback') return JSON.stringify({ ok: false, message: 'mode must be all|fallback' });
        writePolicy({ mode: args.mode });
        return JSON.stringify({ ok: true, policy: masked(readPolicy()) });
      }
      if (args.action === 'set-consent') {
        if (args.consent !== true) return JSON.stringify({ ok: false, message: 'pass consent:true to record user consent' });
        writePolicy({ consent: true, consentAt: new Date().toISOString(), consentNote: args.note || '' });
        return JSON.stringify({ ok: true, policy: masked(readPolicy()) });
      }
      return JSON.stringify({ ok: false, message: 'unknown action' });
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT routing policy', kind: 'edit', rawInput: a }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_run',
    description: "Machine-translate the UNTRANSLATED entries (value empty or == key) of an MTool-style key->translation JSON through the user's Baidu Translate API. Honors routing policy (mode/consent gate for restricted content). Concurrent workers under a global QPS cap (<=10), resumable checkpoint (<file>.baidu_ckpt.jsonl), per-string structural validation with quarantine ledger, quota-exhaust stop. Generation is performed by Baidu's service, not by the assistant.",
    parameters: {
      file: { type: 'string', required: true },
      restricted: { type: 'boolean', description: 'True when the batch contains content the assistant must not author itself (adult/restricted). Triggers the consent gate in fallback mode.' },
      limit: { type: 'number' }, workers: { type: 'number' }, qps: { type: 'number' },
      appid: { type: 'string' }, secret: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const p = readPolicy();
      const gate = policyGate(p, args.restricted ? 'restricted' : 'any');
      if (!gate.ok) return JSON.stringify(gate);
      const appid = args?.appid || p.appid, secret = args?.secret || p.secret;
      const { srcs, total } = readSrcs(args.file);
      const r = await core.runTranslate({
        appid, secret, srcs,
        workers: Number(args.workers) || 10, qpsCap: Number(args.qps) || 10,
        limit: Number(args.limit) || 0, ckptPath: ckptFor(args.file),
      });
      return JSON.stringify({ file: args.file, totalKeys: total, policy: { mode: p.mode, consent: p.consent }, ...r });
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT run', kind: 'execute', rawInput: a }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_stats',
    description: 'Show checkpoint stats (ok / quarantined / api-empty / unique) for a translated file produced by baidu_mt_run.',
    parameters: { file: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) { return JSON.stringify(core.statsOf(ckptFor(args.file))); },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT stats', kind: 'read', rawInput: a }),
  }));

  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_merge',
    description: "Merge Baidu checkpoint translations into a base JSON with PRECISE-FIRST priority (existing real translations are never overwritten), applying mechanical MT-artifact cleanup (curly-quote restore, hallucinated-digit scrub outside ctrl tokens, backslash hygiene) and re-validation; invalid fills are reverted to a ledger. Writes the merged file (does not touch the base).",
    parameters: { baseFile: { type: 'string', required: true }, ckptFile: { type: 'string' }, outFile: { type: 'string', required: true }, revertLedger: { type: 'string' } },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const r = core.runMerge({
        basePath: args.baseFile, ckptPath: args.ckptFile || ckptFor(args.baseFile), outPath: args.outFile,
        revertLedger: args.revertLedger || args.outFile + '.reverts.json',
      });
      return JSON.stringify(r);
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT merge (precise-first)', kind: 'edit', rawInput: a }),
  }));

  // ---- one-call SOP: the campaign experience baked in -------------------------
  ctx.effect(() => ctx.tools.register({
    name: 'baidu_mt_workflow',
    description: "ONE-CALL supervised supplement lane (the NTRly campaign SOP baked in): policy-gated -> translate untranslated entries of <workFile> via Baidu (resumable) -> stats -> precise-first merge into <outFile> with MT-artifact cleanup + re-validation -> structural integrity scan -> structured report with ledger paths. Use per batch (limit/workers/qps); reruns resume from checkpoint. Future sessions: call this instead of re-deriving the merge routine. restricted=true engages the consent gate in fallback mode.",
    parameters: {
      workFile: { type: 'string', required: true, description: 'MTool-style key->translation JSON holding untranslated entries (source pool)' },
      baseFile: { type: 'string', description: 'Precise-translation base JSON to merge into (default: workFile)' },
      outFile: { type: 'string', required: true, description: 'Merged output path' },
      restricted: { type: 'boolean' }, limit: { type: 'number' }, workers: { type: 'number' }, qps: { type: 'number' },
      autoMerge: { type: 'boolean', description: 'Default true: run merge+scan in the same call.' },
    },
    output: { schema: { type: 'string' }, render: textRender },
    async execute(args) {
      const p = readPolicy();
      const gate = policyGate(p, args.restricted ? 'restricted' : 'any');
      if (!gate.ok) return JSON.stringify(gate);
      const appid = p.appid, secret = p.secret;
      const { srcs, total } = readSrcs(args.workFile);
      const runRes = await core.runTranslate({
        appid, secret, srcs,
        workers: Number(args.workers) || 10, qpsCap: Number(args.qps) || 10,
        limit: Number(args.limit) || 0, ckptPath: ckptFor(args.workFile),
      });
      const report = { workFile: args.workFile, totalKeys: total, policy: { mode: p.mode, consent: p.consent }, run: runRes };
      if (args.autoMerge !== false) {
        const base = args.baseFile || args.workFile;
        const mg = core.runMerge({
          basePath: base, ckptPath: ckptFor(args.workFile), outPath: args.outFile,
          revertLedger: args.outFile + '.reverts.json',
        });
        // structural integrity scan over merged output
        const fin = JSON.parse(fs.readFileSync(args.outFile, 'utf8'));
        let broken = 0;
        const BROKEN = /(\\[A-Za-z]\[\s*\])|(\\(?![A-Za-z.}$!{|]))/;
        for (const v of Object.values(fin)) if (typeof v === 'string' && BROKEN.test(v)) broken++;
        report.merge = mg;
        report.integrity = { keys: Object.keys(fin).length, brokenTokenValues: broken };
      }
      return JSON.stringify(report);
    },
    presentCall: (a) => ({ card: 'generic', title: 'Baidu MT supervised workflow', kind: 'execute', rawInput: a }),
  }));
}