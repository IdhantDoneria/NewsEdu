/** Questions about the brief as a whole ("What should I watch this week?") always have an answer in the brief. */

import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { answerChat } from '../lib/intelligence/chat.mjs';
import { rankAskedFor, retrieve } from '../lib/intelligence/retrieval.mjs';
import { resetLlmState, setTestModels } from '../lib/intelligence/llm.mjs';
import { fixturesAvailable, loadPools } from './golden/golden.mjs';

const skip = !fixturesAvailable();
const pools = skip ? {} : loadPools();

afterEach(() => {
  setTestModels(null);
  resetLlmState();
});

let prompt;
/** The model answers with `reply`; what it was sent ends up in `prompt`. */
function model(reply) {
  setTestModels([{ provider: 'gemini', model: 'pretend', call: async (p) => ((prompt = p), reply) }]);
}
const REFUSAL = {
  answer: "The brief's current sources don't cover a specific weekly outlook.",
  claims: [],
  inScope: true,
  sourcesSufficient: false,
  missing: 'a weekly outlook',
  followUps: ['What is new in Cuba?'],
};
const ask = (message, more = {}) => answerChat({ articles: pools.geopolitics, edition: 'geopolitics', message, ...more });

test('every question the app itself suggests is matched by the brief', { skip }, () => {
  const source = readFileSync(new URL('../components/ChatWidget.jsx', import.meta.url), 'utf8');
  for (const edition of ['geopolitics', 'finance']) {
    const list = new RegExp(`  ${edition}: \\[([^\\]]+)\\]`).exec(source)[1];
    const questions = [...list.matchAll(/'([^'\n]+)',|"([^"\n]+)",/g)].map((m) => m[1] || m[2]);
    assert.equal(questions.length, 4);
    for (const q of questions) assert.equal(retrieve(pools[edition], q).meta.lowRelevance, false, q);
  }
});

test('other ways to ask for the whole brief get its top stories, each story once', { skip }, () => {
  for (const q of ['What should I keep an eye on?', 'What did I miss?', 'What matters most today?', 'Catch me up', 'Summarise everything in 5 bullets', 'What should I be worried about?', 'Any good news?']) {
    const { sources, meta } = retrieve(pools.geopolitics, q);
    assert.ok(meta.overview && !meta.lowRelevance, q);
    assert.equal(new Set(sources.map((a) => a.clusterId || a.id)).size, sources.length, q);
  }
});

test('a real topic is still a topic, and what the brief lacks is still said to be missing', { skip }, () => {
  for (const q of ['What is happening in Bhutan?', 'who won the 2010 world cup final']) {
    const { meta } = retrieve(pools.geopolitics, q);
    assert.ok(meta.lowRelevance && !meta.overview, q);
  }
  const haiti = retrieve(pools.geopolitics, 'What are the risks in Haiti this week?');
  assert.equal(haiti.meta.overview, false);
  assert.match(haiti.sources[0].title, /Haiti/);
});

test('conflicts are picked for a question about conflicts', { skip }, () => {
  const { sources } = retrieve(pools.geopolitics, 'Which conflicts are escalating?');
  assert.match(sources.slice(0, 4).map((a) => a.title).join(' '), /Yemen/);
});

test('in a conversation "what could happen next?" stays with its topic', { skip }, () => {
  const { sources, meta } = retrieve(pools.geopolitics, 'What could happen next?', { priorUserText: 'Why did Haiti postpone its elections?' });
  assert.equal(meta.overview, false);
  assert.match(sources[0].title, /Haiti/);
});

test('stories named by their place in the ranking', { skip }, () => {
  assert.deepEqual(
    ['Explain the #1 story in simple terms', 'the second headline?', 'story no. 3', "How could today's top story affect markets?", 'What are the top stories?', 'Is China the #1 economy?', 'the first story about Iran', 'the top story in India', 'the top story in one line'].map(rankAskedFor),
    [1, 2, 3, 1, 0, 0, 0, 0, 1]
  );
  const ranked = [...pools.geopolitics].sort((a, b) => b.score - a.score);
  for (const [q, i] of [['Explain the #1 story in simple terms', 0], ['Explain the second story', 1]]) {
    assert.equal(retrieve(pools.geopolitics, q).sources[0].id, ranked[i].id);
  }
  // Extra articles brought in from the other edition do not change what "top" means.
  const mixed = [...pools.finance, ...pools.geopolitics.map((a) => ({ ...a, score: 1000 }))];
  const top = [...pools.finance].sort((a, b) => b.score - a.score)[0];
  assert.equal(retrieve(mixed, "How could today's top story affect markets?", { ownCount: pools.finance.length }).meta.asked.id, top.id);
});

test('the model is told to answer, and which story is meant', { skip }, async () => {
  model(REFUSAL);
  await ask('What should I watch this week?');
  assert.match(prompt, /WHOLE-BRIEF QUESTION/);
  await ask('Explain the #1 story in simple terms');
  assert.doesNotMatch(prompt, /WHOLE-BRIEF QUESTION/);
  assert.match(prompt, /the reader means: "[^"]+" \[S1\]/);
  await ask('Why did Haiti postpone its elections?');
  assert.doesNotMatch(prompt, /WHOLE-BRIEF QUESTION|the reader means/);
});

test('a model that refuses anyway is overruled: the stories are listed, no web search is offered', { skip }, async () => {
  for (const reply of [REFUSAL, { ...REFUSAL, sourcesSufficient: true }, { ...REFUSAL, inScope: false }]) {
    model(reply);
    const res = await ask('What should I watch this week?');
    assert.doesNotMatch(res.answer, /don't cover/);
    assert.equal(res.citations.length, 5);
    assert.equal(res.needsWeb, undefined);
    assert.equal(res.outOfScope, undefined);
    assert.equal(res.notice, undefined);
  }
});

test('a good answer is kept as it is, and a missing topic still offers the web', { skip }, async () => {
  const top = retrieve(pools.geopolitics, 'What should I watch this week?').sources[0];
  const quote = top.title.split(' ').slice(0, 8).join(' ');
  model({ answer: `Watch this [S1].`, claims: [{ ref: 'S1', quote }], sourcesSufficient: false });
  const good = await ask('What should I watch this week?');
  assert.equal(good.answer, 'Watch this [1].');
  assert.equal(good.needsWeb, undefined);

  model(REFUSAL);
  assert.ok((await ask('What is happening in Bhutan?')).needsWeb);
});
