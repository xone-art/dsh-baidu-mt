// Golden fixtures for dsh-baidu-mt core — every landmine from production runs
// of the Baidu Translate API gets a regression test here. Run: node --test tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  PLUGIN_VERSION, CKPT_SCHEMA_VERSION, sign, validate, isUntranslated, normalizeDigits,
  clean, classifyResult, loadCkpt, statsOf, compactCkpt, runMerge, decideGate,
  asBool, buildReviewSample, parseVerdict, clampConcurrency,
  detectFormat, parseDelimited, serializeDelimited, parseColumns, readUnits, applyUnits, okResults,
} from '../core.js';

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'baidu-mt-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function writeJsonl(file, recs) {
  fs.writeFileSync(file, recs.map(r => JSON.stringify(r)).join('\n') + '\n', 'utf8');
}
function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

test('version constants', () => {
  assert.equal(PLUGIN_VERSION, '3.3.0');
  assert.equal(CKPT_SCHEMA_VERSION, 2);
});

test('clampConcurrency: integer 1..100 with safe fallback', () => {
  assert.equal(clampConcurrency(7), 7);
  assert.equal(clampConcurrency('50'), 50);
  assert.equal(clampConcurrency(3.7), 3);
  assert.equal(clampConcurrency(0), 1);
  assert.equal(clampConcurrency(-5), 1);
  assert.equal(clampConcurrency(101), 100);
  assert.equal(clampConcurrency(100), 100);
  assert.equal(clampConcurrency('abc'), 10);
  assert.equal(clampConcurrency(undefined), 10);
  assert.equal(clampConcurrency(null), 10);
  assert.equal(clampConcurrency(NaN), 10);
  assert.equal(clampConcurrency('', 20), 20);
});

test('sign = md5(appid + q + salt + secret), utf8 — APPID prefix required', () => {
  const expected = crypto.createHash('md5').update('2021APP' + '確認テスト。' + '12345' + 'sec', 'utf8').digest('hex');
  assert.equal(sign('2021APP', '確認テスト。', '12345', 'sec'), expected);
});

test('normalizeDigits maps fullwidth to ASCII', () => {
  assert.equal(normalizeDigits('３つ'), '3つ');
  assert.equal(normalizeDigits('０１２'), '012');
  assert.equal(normalizeDigits('abc123'), 'abc123');
});

test('validate: ctrl multiset / newline count / % placeholders', () => {
  assert.deepEqual(validate('\\c[2]宝\\c[0]', '\\c[2]宝\\c[0]'), []);
  assert.deepEqual(validate('\\c[2]宝\\c[0]', '宝'), ['ctrl-lost']);
  assert.deepEqual(validate('a\n\nb', 'a'), ['nl-2>0']);
  assert.deepEqual(validate('%1と%2', '%1と'), ['pct-lost']);
  assert.deepEqual(validate('\\c[2]a\nb%1', 'x'), ['ctrl-lost', 'nl-1>0', 'pct-lost']);
});

test('clean: curly quotes restored to 「」', () => {
  const r = clean('x', '“你好”');
  assert.equal(r.text, '「你好」');
  assert.ok(r.stats.includes('quotes'));
});

test('clean: hallucinated digits scrubbed, legitimate conversions kept', () => {
  assert.equal(clean('３つ', '5つ').text, 'つ');    // 5 not in {3} -> scrubbed
  assert.equal(clean('3つ', '3つ').text, '3つ');    // same digit kept
  assert.equal(clean('3つ', '３つ').text, '３つ');  // fullwidth dst of halfwidth src kept (v3 fix)
  assert.equal(clean('abc', 'a5c').text, 'ac');
});

test('clean: ctrl token interiors are sacred', () => {
  assert.ok(clean('\\c[9]', '\\c[9]文本\\c[0]').text.includes('\\c[9]'));
  assert.ok(clean('\\c[9]', '\\c[9]文本\\c[0]').text.includes('\\c[0]'));
  // digits inside a ctrl token survive even when src carries none
  assert.equal(clean('x', '\\c[18]文本').text, '\\c[18]文本');
});

test('clean: backslash hygiene', () => {
  assert.equal(clean('x', '\\\\c[2]宝').text, '\\c[2]宝'); // literal double backslash collapsed
  const r2 = clean('x', 'a\\、b');                          // 、 not in KEEP_AFTER_BS
  assert.equal(r2.text, 'a、b');
  assert.ok(r2.stats.includes('lone-bslash'));
  assert.equal(clean('x', 'ab\\').text, 'ab');              // trailing stray backslash dropped
  assert.equal(clean('x', 'a\\b').text, 'a\\b');            // letters kept after backslash
});

test('classifyResult: buckets are distinct', () => {
  assert.deepEqual(classifyResult('src', ''), { ok: false, probs: ['api-empty'], degraded: false });
  assert.deepEqual(classifyResult('src', '', new Error('boom')), { ok: false, probs: ['net-fail'], degraded: false });
  const good = classifyResult('a', '甲');
  assert.equal(good.ok, true);
  assert.equal(good.degraded, false);
  const deg = classifyResult('\\c[2]宝\\c[0]', '宝石');
  assert.equal(deg.ok, true);
  assert.equal(deg.degraded, true);
  assert.deepEqual(deg.probs, ['ctrl-dropped-degraded']);
  const quar = classifyResult('\\c[2]宝\\c[0]%1', '宝石1');
  assert.equal(quar.ok, false);
  assert.ok(quar.probs.includes('ctrl-lost'));
  const partial = classifyResult('\\c[2]宝\\c[0]', '\\c[2]宝'); // one ctrl survives, one missing
  assert.equal(partial.ok, false);
});

test('isUntranslated: one predicate for readSrcs and runMerge', () => {
  assert.equal(isUntranslated(undefined, 'k'), true);
  assert.equal(isUntranslated(null, 'k'), true);
  assert.equal(isUntranslated('', 'k'), true);
  assert.equal(isUntranslated('k', 'k'), true);
  assert.equal(isUntranslated(' ', 'k'), false); // whitespace counts as a real translation
  assert.equal(isUntranslated('中文', 'k'), false);
});

test('loadCkpt: deterministic winner rule + poison normalization', (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'ck.jsonl');
  writeJsonl(f, [
    { src: 'a', dst: '', ok: true, probs: [] },                   // v1 poison record
    { src: 'a', dst: '译A', ok: true },                           // ok beats poison
    { src: 'a', dst: '失败', ok: false, probs: ['ctrl-lost'] },   // failure never displaces ok
    { src: 'b', dst: 'fail1', ok: false, probs: ['api-empty'] },  // first failure holds the slot
    { src: 'b', dst: '', ok: false, probs: ['net-fail'] },
    { src: 'c', dst: 'okC1', ok: true },
    { src: 'c', dst: 'okC2', ok: true },                          // last-ok-wins
  ]);
  const { best, malformed, found } = loadCkpt(f);
  assert.equal(found, true);
  assert.equal(malformed, 1);
  assert.equal(best.a.dst, '译A');
  assert.equal(best.a.ok, true);
  assert.equal(best.b.dst, 'fail1');
  assert.deepEqual(best.b.probs, ['api-empty']);
  assert.equal(best.c.dst, 'okC2');
});

test('loadCkpt: missing file reports found=false; unparseable lines counted', (t) => {
  const dir = tmpDir(t);
  const miss = loadCkpt(path.join(dir, 'nope.jsonl'));
  assert.equal(miss.found, false);
  const f = path.join(dir, 'x.jsonl');
  fs.writeFileSync(f, '{not json\n' + JSON.stringify({ src: 's', dst: 'd', ok: true }) + '\n', 'utf8');
  const r = loadCkpt(f);
  assert.equal(r.unparseable, 1);
  assert.equal(r.best.s.dst, 'd');
});

test('statsOf: checkpoint-not-found instead of silent zeros', (t) => {
  const s = statsOf(path.join(tmpDir(t), 'missing.jsonl'));
  assert.equal(s.error, 'checkpoint-not-found');
  assert.ok(s.path.endsWith('missing.jsonl'));
});

test('statsOf: counts every bucket and duplicates honestly', (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'ck.jsonl');
  writeJsonl(f, [
    { src: '1', dst: '一', ok: true },
    { src: '2', dst: '二', ok: true, degraded: true, probs: ['ctrl-dropped-degraded'] },
    { src: '3', dst: '', ok: false, probs: ['ctrl-lost'] },
    { src: '4', dst: '', ok: false, probs: ['net-fail'] },
    { src: '5', dst: '', ok: false, probs: [] },
    { src: '6', dst: '', ok: false, probs: ['api-empty'] },
    { src: '1', dst: '一', ok: true }, // duplicate line
  ]);
  const s = statsOf(f);
  assert.equal(s.ok, 1);
  assert.equal(s.degradedOk, 1);
  assert.equal(s.quarantined, 1);
  assert.equal(s.netFail, 1);
  assert.equal(s.apiEmpty, 2);
  assert.equal(s.unique, 6);
  assert.equal(s.lines, 7);
  assert.equal(s.duplicates, 1);
});

test('compactCkpt dedupes, normalizes poison, writes schema v2 atomically', (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'ck.jsonl');
  writeJsonl(f, [
    { src: 'a', dst: '甲', ok: true },
    { src: 'a', dst: '乙', ok: true },
    { src: 'b', dst: '', ok: false, probs: ['api-empty'] },
    { src: 'c', dst: '', ok: true, probs: [] }, // poison -> stays not-ok
  ]);
  const r = compactCkpt(f);
  assert.equal(r.beforeLines, 4);
  assert.equal(r.afterLines, 3);
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(lines.length, 3);
  const a = lines.find(l => l.src === 'a');
  assert.equal(a.dst, '乙'); // last-ok-wins
  assert.equal(a.v, CKPT_SCHEMA_VERSION);
  assert.equal(typeof a.ts, 'number');
  assert.equal(lines.find(l => l.src === 'c').ok, false);
  assert.deepEqual(fs.readdirSync(dir).filter(n => n.includes('.tmp-')), []);
});

test('runMerge: precise-first, unified predicate, degraded tracking, revert ledger', (t) => {
  const dir = tmpDir(t);
  const base = path.join(dir, 'base.json');
  const ck = path.join(dir, 'ck.jsonl');
  const out = path.join(dir, 'out.json');
  const ledger = path.join(dir, 'reverts.json');
  const baseData = { k1: '', k2: '既有译文', k3: ' ', k5: '', '\\c[2]宝\\c[0]': '' };
  fs.writeFileSync(base, JSON.stringify(baseData), 'utf8');
  writeJsonl(ck, [
    { src: 'k1', dst: '译1', ok: true },
    { src: 'k2', dst: '不该覆盖', ok: true },
    { src: 'k3', dst: '译3', ok: true },               // whitespace value = existing translation -> kept
    { src: 'k4', dst: '译4', ok: true },               // key absent from base -> filled
    { src: 'k5', dst: 'plain', ok: true, degraded: true, probs: ['ctrl-dropped-degraded'] },
    { src: 'k6', dst: '', ok: false, probs: ['ctrl-lost'] },
    { src: '\\c[2]宝\\c[0]', dst: '宝', ok: true, degraded: true, probs: ['ctrl-dropped-degraded'] },
  ]);
  const res = runMerge({ basePath: base, ckptPath: ck, outPath: out, revertLedger: ledger });
  const fin = readJson(out);
  assert.equal(fin.k1, '译1');
  assert.equal(fin.k2, '既有译文');                 // existing real translation wins
  assert.equal(fin.k3, ' ');                        // whitespace preserved (never overwrite)
  assert.equal(fin.k4, '译4');
  assert.equal(fin.k5, 'plain');
  assert.equal(fin['\\c[2]宝\\c[0]'], '');           // reverted -> base value kept verbatim
  assert.equal(res.fills, 3);
  assert.equal(res.keptExisting, 2);
  assert.equal(res.degradedFills, 1);
  assert.equal(res.revertedPostClean, 1);
  const rev = readJson(ledger);
  assert.equal(rev.length, 1);
  assert.ok(rev[0].probs.includes('ctrl-lost'));
  assert.deepEqual(readJson(base), baseData);     // base untouched
  assert.deepEqual(fs.readdirSync(dir).filter(n => n.includes('.tmp-')), []);
});

test('decideGate: restricted content always needs a session grant', () => {
  assert.deepEqual(decideGate({ taskKind: 'restricted', hasGrant: false }), { action: 'ask' });
  assert.deepEqual(decideGate({ taskKind: 'restricted', hasGrant: true }), { action: 'allow' });
  assert.deepEqual(decideGate({ taskKind: 'any', hasGrant: false }), { action: 'allow' });
  assert.deepEqual(decideGate(), { action: 'allow' });
});

test('asBool: strict coercion — the "False"-string trap can never pass', () => {
  assert.equal(asBool(true), true);
  assert.equal(asBool(false), false);
  assert.equal(asBool('true'), true);
  assert.equal(asBool(' TRUE '), true);
  assert.equal(asBool('1'), true);
  assert.equal(asBool('yes'), true);
  assert.equal(asBool('False'), false); // ← the exact production trap (a truthy STRING)
  assert.equal(asBool('FALSE'), false);
  assert.equal(asBool('false'), false);
  assert.equal(asBool('0'), false);
  assert.equal(asBool('no'), false);
  assert.equal(asBool(''), false);
  assert.equal(asBool(undefined), false);
  assert.equal(asBool(null), false);
  assert.equal(asBool(1), false);       // numbers are not flags
  assert.equal(asBool({}), false);
});

test('buildReviewSample: bounded sampling', () => {
  const many = Array.from({ length: 50 }, (_, i) => 's' + i);
  assert.equal(buildReviewSample(many).covered, 30); // maxStrings cap
  assert.equal(buildReviewSample(many, { maxStrings: 5 }).covered, 5);
  const long = ['x'.repeat(1500), 'y'.repeat(1500), 'z'];
  const r2 = buildReviewSample(long, { maxStrings: 30, maxChars: 3000 });
  assert.equal(r2.covered, 2); // the third string would breach the char cap
  assert.deepEqual(buildReviewSample([]), { sample: [], total: 0, covered: 0, chars: 0 });
});

test('parseVerdict: defensive extraction', () => {
  assert.deepEqual(parseVerdict('{"restricted": true, "reason": "explicit"}'), { restricted: true, reason: 'explicit' });
  assert.deepEqual(parseVerdict('Sure!\n{"restricted": false, "reason": "daily talk"}\nDone.'), { restricted: false, reason: 'daily talk' });
  assert.equal(parseVerdict('no json here'), null);
  assert.equal(parseVerdict('{"reason": "missing flag"}'), null);
  assert.equal(parseVerdict('{"restricted": "yes"}'), null); // must be a real boolean
  assert.equal(parseVerdict(''), null);
  assert.equal(parseVerdict('{broken'), null);
});

// ---- v3.2 file-format adapters ------------------------------------------------

test('detectFormat: extension map, sniffing, explicit override', (t) => {
  const dir = tmpDir(t);
  const w = (name, content) => { const p = path.join(dir, name); fs.writeFileSync(p, content, 'utf8'); return p; };
  assert.equal(detectFormat(w('a.json', '{}')), 'json');
  assert.equal(detectFormat(w('a.csv', 'x,y')), 'csv');
  assert.equal(detectFormat(w('a.tsv', 'x\ty')), 'tsv');
  assert.equal(detectFormat(w('a.srt', '1\n00:00:01,000 --> 00:00:02,000\nhi')), 'srt');
  assert.equal(detectFormat(w('a.txt', 'hello')), 'text');
  assert.equal(detectFormat(w('blob', '{"k":1}')), 'json');   // content-sniffed
  assert.equal(detectFormat(w('blob2', 'a\tb\nc\td')), 'tsv'); // tab-sniffed
  assert.equal(detectFormat(w('a.json', '{}'), 'csv'), 'csv'); // explicit wins
  assert.throws(() => detectFormat('x.json', 'excel'));
});

test('parseDelimited / serializeDelimited: quotes, escapes, embedded commas', () => {
  const rows = parseDelimited('a,"b,c"\n"d""e",f\n', ',');
  assert.deepEqual(rows, [['a', 'b,c'], ['d"e', 'f']]);
  assert.deepEqual(parseDelimited(serializeDelimited(rows, ','), ','), rows);
  assert.equal(serializeDelimited([['x', 'y']], ','), 'x,y');
  assert.equal(serializeDelimited([['x', 'y,z']], ','), 'x,"y,z"');
});

test('parseColumns: numeric + header tokens', () => {
  assert.deepEqual(parseColumns(null), { source: 0, target: 1, header: false });
  assert.deepEqual(parseColumns('2,5,header'), { source: 2, target: 5, header: true });
});

test('readUnits json self: flat MTool-style, nested, echo, preserved, meta/array skipped', (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'a.json');
  fs.writeFileSync(f, JSON.stringify({
    '原文 sentence': '',        // flat style -> unit, src = key
    'echo key': 'echo key',     // echo -> unit
    already: '既有译文',          // preserved -> no unit
    MTool_Meta_v: 'x',          // meta skipped wholesale
    nest: { deep: '', num: 5, arr: ['skip-me'] },
  }), 'utf8');
  const r = readUnits(f, {});
  assert.equal(r.format, 'json');
  assert.equal(r.mode, 'self');
  const srcs = r.units.map(u => u.src);
  assert.ok(srcs.includes('原文 sentence'));
  assert.ok(srcs.includes('echo key'));
  assert.ok(srcs.includes('deep'));            // nested '' leaf, src = key (documented caveat)
  assert.ok(!srcs.includes('既有译文'));
  assert.ok(!srcs.includes('x'));               // meta skipped
  assert.ok(!srcs.includes('skip-me'));         // array leaf skipped
  assert.deepEqual(r.units.find(u => u.src === 'deep').ptr, ['nest', 'deep']);
});

test('readUnits json paired: source leaves vs target gaps', (t) => {
  const dir = tmpDir(t);
  const s = path.join(dir, 's.json'), g = path.join(dir, 'g.json');
  fs.writeFileSync(s, JSON.stringify({ ui: { title: 'Hello', body: 'World' }, list: ['One'] }), 'utf8');
  fs.writeFileSync(g, JSON.stringify({ ui: { title: '', body: '既有' }, extra: 'keep' }), 'utf8');
  const r = readUnits(g, { sourceFile: s });
  assert.equal(r.mode, 'paired');
  assert.equal(r.total, 3); // three source leaves examined
  const bySrc = Object.fromEntries(r.units.map(u => [u.src, u.ptr]));
  assert.deepEqual(bySrc['Hello'], ['ui', 'title']);
  assert.deepEqual(bySrc['One'], ['list', 0]); // array index segments are numeric by nature
  assert.ok(!('World' in bySrc)); // existing translation -> kept, not a unit
});

test('applyUnits json: paired fills & creates missing, preserves existing; self nested', (t) => {
  const dir = tmpDir(t);
  const s = path.join(dir, 's.json'), g = path.join(dir, 'g.json'), out = path.join(dir, 'out.json');
  fs.writeFileSync(s, JSON.stringify({ ui: { title: 'Hello', body: 'World' }, list: ['One'] }), 'utf8');
  fs.writeFileSync(g, JSON.stringify({ ui: { title: '', body: '既有' }, extra: 'keep' }), 'utf8');
  const res = applyUnits(g, out, { Hello: '你好', World: '世界', One: '一' }, { sourceFile: s });
  const fin = readJson(out);
  assert.equal(fin.ui.title, '你好');
  assert.equal(fin.ui.body, '既有');      // preserved
  assert.deepEqual(fin.list, ['一']);     // missing key/array created
  assert.equal(fin.extra, 'keep');
  assert.equal(res.filled, 2);
  assert.equal(res.kept, 1);
  const f2 = path.join(dir, 'self.json');
  const out2 = path.join(dir, 'out2.json');
  fs.writeFileSync(f2, JSON.stringify({ '原文': '', keep: '既有', nest: { d: '' } }), 'utf8');
  const res2 = applyUnits(f2, out2, { '原文': '译', d: 'd-译' }, {});
  const fin2 = readJson(out2);
  assert.equal(fin2['原文'], '译');
  assert.equal(fin2.keep, '既有');
  assert.equal(fin2.nest.d, 'd-译');
  assert.equal(res2.filled, 2);
});

test('applyUnits csv: header kept, quoting re-applied, kept vs missing counted', (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'a.csv');
  fs.writeFileSync(f, 'key,value\n"Hello, world",\nSecond,Second译文\n', 'utf8');
  const cols = parseColumns('0,1,header');
  const r = readUnits(f, { format: 'csv', columns: cols });
  assert.equal(r.units.length, 1);          // filled row kept out; header skipped
  assert.equal(r.units[0].src, 'Hello, world');
  const out = path.join(dir, 'out.csv');
  const res = applyUnits(f, out, { 'Hello, world': '你好, 世界' }, { format: 'csv', columns: cols });
  const text = fs.readFileSync(out, 'utf8');
  assert.ok(text.startsWith('key,value\n'));        // header preserved
  assert.ok(text.includes('"你好, 世界"'));          // ASCII-comma fill re-quoted (delimiter inside)
  assert.equal(res.filled, 1);
  assert.equal(res.kept, 1);                        // Second row: existing translation kept
  const rAll = readUnits(f, { format: 'csv', columns: cols, all: true });
  assert.equal(rAll.units.length, 2);               // all-flag makes filled rows candidates too
});

test('applyUnits srt: cue text units, timestamps and structure preserved', (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'a.srt');
  fs.writeFileSync(f, '1\n00:00:01,000 --> 00:00:02,000\nHello there\n\n2\n00:00:03,000 --> 00:00:04,000\n第一行\n第二行\n', 'utf8');
  const r = readUnits(f, {});
  assert.equal(r.format, 'srt');
  assert.equal(r.units.length, 2);
  assert.equal(r.units[1].src, '第一行\n第二行'); // multiline cue joined
  const out = path.join(dir, 'out.srt');
  const res = applyUnits(f, out, { 'Hello there': '你好', '第一行\n第二行': '首行\n次行' }, {});
  const text = fs.readFileSync(out, 'utf8');
  assert.ok(text.includes('00:00:01,000 --> 00:00:02,000'));
  assert.ok(text.includes('你好'));
  assert.ok(text.includes('首行\n次行'));
  assert.equal(res.filled, 2);
});

test('applyUnits text: non-blank lines replaced, CRLF/blank/trailing preserved', (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'a.txt');
  fs.writeFileSync(f, 'first line\r\n\r\nsecond line\r\n', 'utf8');
  const r = readUnits(f, {});
  assert.equal(r.units.length, 2); // blank line skipped
  const out = path.join(dir, 'out.txt');
  const res = applyUnits(f, out, { 'first line': '第一行', 'second line': '第二行' }, {});
  assert.equal(fs.readFileSync(out, 'utf8'), '第一行\r\n\r\n第二行\r\n');
  assert.equal(res.filled, 2);
});

test('okResults: only ok records with dst (degraded included)', (t) => {
  const dir = tmpDir(t);
  const f = path.join(dir, 'ck.jsonl');
  writeJsonl(f, [
    { src: 'a', dst: '甲', ok: true },
    { src: 'b', dst: '', ok: false, probs: ['api-empty'] },
    { src: 'c', dst: '丙', ok: true, degraded: true },
  ]);
  assert.deepEqual(okResults(f), { a: '甲', c: '丙' });
});
