/**
 * Bit-for-bit parity test verifying ZotSeek's pure TypeScript JiebaTokenizer
 * against Python jieba.cut_for_search + RileyWen/zotero-mcp's qdrant_sparse.py.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { JiebaTokenizer, crc32HashToken } from '../src/core/jieba-sparse';

const rootDir = path.resolve(__dirname, '..');
const dictGzPath = path.join(rootDir, 'content', 'jieba', 'dict.txt.gz');
const hmmGzPath = path.join(rootDir, 'content', 'jieba', 'hmm.json.gz');

const TEST_SENTENCES = [
  '养老金替代率与灵活就业人员参保意愿的生命周期一般均衡分析',
  '在维持自愿参保原则下，单纯下调缴费基数下限仅能小幅提升边际参保率。',
  '异质性主体模型（HA-OLG）中的非凸优化与DC-EGM上包络算法',
  '企业配缴与财政补贴对零工经济劳动供给的挤出效应研究（2026年修订版）',
  'The Transformer architecture with QQQ/SPY ticker, course_0174, and p < 0.05.',
  '中华人民共和国社会保险法第三十五条与延迟退休政策模拟',
  '未登录词测试：博雅一号超算集群与跨网段零信任代理分流机制',
  '单字与短语：税率、利率、养老、替代、非单调性、预防性储蓄',
];

function loadTokenizer(): JiebaTokenizer {
  const dictText = zlib.gunzipSync(fs.readFileSync(dictGzPath)).toString('utf8');
  const hmm = JSON.parse(zlib.gunzipSync(fs.readFileSync(hmmGzPath)).toString('utf8'));
  return new JiebaTokenizer(dictText, hmm);
}

test('pure TS jieba-sparse loads dict.txt.gz and hmm.json.gz cleanly', () => {
  const tok = loadTokenizer();
  const tokens = tok.tokenize('养老金替代率与灵活就业 DC-EGM');
  assert.ok(tokens.includes('养老金'));
  assert.ok(tokens.includes('dc-egm'));
  assert.ok(crc32HashToken('养老金') > 0);
});

test('bit-for-bit parity with Python zotero_mcp/qdrant_sparse.py (when Python jieba available)', (t) => {
  const pyCandidates = [
    path.resolve(rootDir, '..', '..', '..', 'repos', 'PKU-Gig-Model', '.venv', 'Scripts', 'python.exe'),
    'python3',
    'python',
  ];
  const zoteroMcpSrc = path.resolve(rootDir, '..', 'zotero-mcp', 'src');
  if (!fs.existsSync(zoteroMcpSrc)) {
    t.skip('Sibling zotero-mcp repo not found');
    return;
  }

  let pyExe: string | null = null;
  for (const cand of pyCandidates) {
    const probe = spawnSync(cand, ['-c', 'import jieba; print("ok")'], { encoding: 'utf8' });
    if (probe.status === 0 && (probe.stdout || '').trim() === 'ok') {
      pyExe = cand;
      break;
    }
  }
  if (!pyExe) {
    t.skip('Python with jieba not available in PATH');
    return;
  }

  const pyScript = `
import json, sys
sys.path.insert(0, ${JSON.stringify(zoteroMcpSrc)})
from zotero_mcp.qdrant_sparse import tokenize, build_sparse_vector
sentences = json.loads(sys.stdin.read())
out = []
for s in sentences:
    di, dv = build_sparse_vector(s, is_query=False)
    qi, qv = build_sparse_vector(s, is_query=True)
    out.append({"tokens": tokenize(s), "doc_i": di, "doc_v": dv, "q_i": qi, "q_v": qv})
print(json.dumps(out, ensure_ascii=False))
`;
  const res = spawnSync(pyExe, ['-c', pyScript], {
    input: JSON.stringify(TEST_SENTENCES),
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, `Python reference script failed: ${res.stderr}`);
  const expected = JSON.parse(res.stdout);

  const tok = loadTokenizer();
  TEST_SENTENCES.forEach((sentence, idx) => {
    const exp = expected[idx];
    const actualTokens = tok.tokenize(sentence);
    assert.deepEqual(actualTokens, exp.tokens, `Token mismatch on sentence #${idx}: ${sentence}`);

    const actualDoc = tok.buildSparseVector(sentence, false);
    assert.deepEqual(actualDoc.indices, exp.doc_i, `Doc sparse indices mismatch on sentence #${idx}`);
    assert.equal(actualDoc.values.length, exp.doc_v.length);
    for (let j = 0; j < actualDoc.values.length; j++) {
      assert.ok(
        Math.abs(actualDoc.values[j] - exp.doc_v[j]) < 1e-12,
        `Doc weight mismatch at #${idx}[${j}]: ${actualDoc.values[j]} vs ${exp.doc_v[j]}`,
      );
    }

    const actualQ = tok.buildSparseVector(sentence, true);
    assert.deepEqual(actualQ.indices, exp.q_i, `Query sparse indices mismatch on sentence #${idx}`);
    for (let j = 0; j < actualQ.values.length; j++) {
      assert.ok(
        Math.abs(actualQ.values[j] - exp.q_v[j]) < 1e-12,
        `Query weight mismatch at #${idx}[${j}]: ${actualQ.values[j]} vs ${exp.q_v[j]}`,
      );
    }
  });
});
