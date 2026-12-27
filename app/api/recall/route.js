import { NextResponse } from 'next/server';
import { api, newsUnavailable } from '@/lib/api.mjs';
import { findClusterById, getEditionClusters } from '@/lib/ingest';
import { getIntelForCluster, buildFallbackIntel, needsAnalysis } from '@/lib/intelligence/extract.mjs';
import { generateRecallQuestions, buildKnowledgeMap, signQuestion } from '@/lib/intelligence/recall.mjs';
import { asNumber, asText, asTextList, readJsonBounded } from '@/lib/intelligence/http.mjs';
import { hasAnyModel } from '@/lib/intelligence/llm.mjs';
import { chargeAnalysis } from '@/lib/intelligence/scope.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const MAX_HISTORY = 20;
const MAX_STORIES = 8;
// Missing analyses are written for the most recent stories only, side by side
// and within one wait; the rest use what is stored or the extractive brief.
const MAX_GENERATE = 3;
const GENERATE_MS = 15_000;

const LIMIT = { limit: 12, tooMany: 'You’re going through sessions quickly. Wait a minute and try again.' };

async function intelFor(cluster, headers, mayGenerate) {
  const stored = await getIntelForCluster(cluster, { allowGenerate: false });
  const atHand = stored || { intel: buildFallbackIntel(cluster) };
  if (!mayGenerate || !needsAnalysis(cluster, stored) || !hasAnyModel() || !(await chargeAnalysis(headers))) return atHand;
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(atHand), GENERATE_MS);
  });
  return Promise.race([getIntelForCluster(cluster), late]).finally(() => clearTimeout(timer));
}

/**
 * Weekly Recall — the client POSTs its local reading history
 * ({ clusterId, kind, title }) plus previously asked questions; the server
 * generates understanding-level questions and the causal knowledge map from
 * the same stored intelligence objects that power story pages.
 */
export const POST = api('recall', LIMIT, async (request) => {
  const read = await readJsonBounded(request);
  if (read.error) {
    return NextResponse.json({ error: read.error }, { status: read.status });
  }
  const body = read.body;

  const history = (Array.isArray(body?.history) ? body.history : [])
    .filter((h) => typeof h?.clusterId === 'string')
    .slice(0, MAX_HISTORY);
  const excludeQuestions = asTextList(body?.askedQuestions, { max: 30, len: 400 });
  const count = Math.min(8, Math.max(1, Math.floor(asNumber(body?.count, 5)) || 5));

  if (history.length === 0) {
    return NextResponse.json({
      questions: [],
      knowledgeMap: [],
      emptyHistory: true,
      generatedAt: Date.now(),
    });
  }

  const [geo, fin] = await Promise.all([
    getEditionClusters('geopolitics'),
    getEditionClusters('finance'),
  ]);
  const clusters = [...geo.clusters, ...fin.clusters];
  if (clusters.length === 0) return newsUnavailable();
  const byId = new Map();
  for (const c of clusters) for (const id of c.aliases || []) byId.set(id, c); // ids the story had before
  for (const c of clusters) byId.set(c.id, c);

  // Resolve history entries against live stories and those that have dropped out of the ranking;
  // stories that have left the window are skipped.
  const found = new Map();
  for (const h of history) {
    if (found.size >= MAX_STORIES) break;
    const cluster = byId.get(h.clusterId) || (await findClusterById(h.clusterId));
    if (cluster && !found.has(cluster.id)) {
      found.set(cluster.id, { cluster, kind: asText(h.kind, 16) || 'read' });
    }
  }
  const entries = await Promise.all(
    [...found.values()].map(async (e, i) => ({
      ...e,
      intelRecord: await intelFor(e.cluster, request.headers, i < MAX_GENERATE),
    }))
  );

  const useModel = entries.length > 0 && hasAnyModel() && (await chargeAnalysis(request.headers));
  const questions = await generateRecallQuestions(entries, count, excludeQuestions, { useModel });

  return NextResponse.json({
    questions: questions.map((q, i) => ({ id: `q${Date.now().toString(36)}${i}`, ...q, sig: signQuestion(q) })),
    knowledgeMap: buildKnowledgeMap(entries),
    resolvedStories: entries.length,
    requestedStories: history.length,
    generatedAt: Date.now(),
  });
});
