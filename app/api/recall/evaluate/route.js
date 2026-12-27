import { NextResponse } from 'next/server';
import { api } from '@/lib/api.mjs';
import { evaluateRecallAnswer, isIssuedQuestion } from '@/lib/intelligence/recall.mjs';
import { asText, readJsonBounded } from '@/lib/intelligence/http.mjs';
import { hasAnyModel } from '@/lib/intelligence/llm.mjs';
import { chargeAnalysis } from '@/lib/intelligence/scope.mjs';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 45;

/**
 * Grade one recall answer (paraphrase-tolerant). A model grades only questions
 * this server issued (`sig`), within the reader's daily budget; anything else is
 * graded by the word-overlap rubric.
 */
export const POST = api('recall-grade', { limit: 20 }, async (request) => {
  const read = await readJsonBounded(request, 16 * 1024);
  if (read.error) {
    return NextResponse.json({ error: read.error }, { status: read.status });
  }
  const body = read.body;

  const question = asText(body?.question, 500);
  const expectedAnswer = asText(body?.expectedAnswer, 1200);
  const userAnswer = asText(body?.userAnswer, 1500);

  if (!question || !expectedAnswer) {
    return NextResponse.json({ error: 'bad-request' }, { status: 400 });
  }

  const useModel =
    userAnswer.trim().length >= 2 &&
    hasAnyModel() &&
    isIssuedQuestion({ question, expectedAnswer, sig: body?.sig }) &&
    (await chargeAnalysis(request.headers));
  return NextResponse.json(await evaluateRecallAnswer({ question, expectedAnswer, userAnswer }, { useModel }));
});
