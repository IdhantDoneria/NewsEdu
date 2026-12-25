import test from 'node:test';
import assert from 'node:assert/strict';
import { packBrief, unpackBrief } from '../lib/ingestion/pack.mjs';

const art = (id) => ({ id, title: `Title ${id}`, summary: 's'.repeat(200) });

test('a brief survives packing, with cluster articles that are not in the ranked list', () => {
  const [a, b, c] = ['a', 'b', 'c'].map(art);
  const brief = { edition: 'finance', generatedAt: 5, articles: [a, b], clusters: [{ id: 'k', articleIds: ['a', 'c'], articles: [a, c] }], feeds: [] };
  const packed = JSON.parse(JSON.stringify(packBrief(brief)));
  assert.equal(packed.pool.length, 3);
  const back = unpackBrief(packed);
  assert.deepEqual(back, brief);
  assert.equal(back.articles[0], back.clusters[0].articles[0], 'shared objects stay shared');
  assert.equal(brief.articles[0], a, 'the input is untouched');
});

test('junk in the store is rejected', () => {
  for (const bad of [null, {}, { pool: [] }, 'x', { pool: [], articles: [0] }]) assert.equal(unpackBrief(bad), null);
});
