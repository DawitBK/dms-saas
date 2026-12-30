/**
 * GET  /search/content?q=  — passages inside documents the caller may read, by words and meaning. Nothing is sent to a language model.
 * POST /ai/ask             — a question answered from those passages only, with the documents it used. The passages do go to the
 *                            configured AI provider, so the tenant's AI consent and AI Controls apply.
 */
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config/env.js';
import { PERMISSIONS } from '../../config/permissions.js';
import { AppError } from '../../core/AppError.js';
import { asyncHandler } from '../../shared/asyncHandler.js';
import { requirePermission } from '../../shared/auth.js';
import { authorizeAiRequest, recordAiUsage } from '../ai/aiPolicy.service.js';
import { isAiConfigured } from '../ai/llmClient.js';
import { answerFromDocuments } from './answer.js';
import { retrievePassages } from './retrieval.js';

/** The same limit as a saved search's query. */
export const MAX_QUESTION_LENGTH = 1000;
const text = z.string().trim().min(2, 'Type at least two characters').max(MAX_QUESTION_LENGTH);

function requireEnabled() {
  if (!config.RAG_ENABLED) throw new AppError(404, 'ERR-NOT-FOUND', 'Search inside documents is switched off');
}

export const contentSearchRoutes = Router();

contentSearchRoutes.get(
  '/content',
  requirePermission(PERMISSIONS.SEARCH_READ),
  asyncHandler(async (req, res) => {
    requireEnabled();
    const { q } = z.object({ q: text }).parse(req.query);
    const found = await retrievePassages(req.user!, q, { limit: 5 });
    res.json({
      meaningUsed: found.meaningUsed,
      hits: found.passages.map((p) => ({
        documentId: p.documentId, title: p.title, documentName: p.documentName,
        excerpt: p.content.slice(0, 400), matched: p.matched,
      })),
    });
  }),
);

export const documentQuestionRoutes = Router();

documentQuestionRoutes.post(
  '/ask',
  requirePermission(PERMISSIONS.DOCUMENT_READ),
  requirePermission(PERMISSIONS.AI_USE),
  asyncHandler(async (req, res) => {
    requireEnabled();
    const { question } = z.object({ question: text }).parse(req.body);
    if (!isAiConfigured()) throw new AppError(503, 'ERR-AI-NOT-CONFIGURED', 'No AI provider is configured');
    const user = req.user!;
    await authorizeAiRequest({ tenantId: user.tenantId, userId: user.userId, feature: 'chat' });
    const result = await answerFromDocuments(user, question);
    await recordAiUsage({
      tenantId: user.tenantId, userId: user.userId, feature: 'chat', trigger: 'user', outcome: 'completed',
      inputTokens: result.usage?.inputTokens ?? null, outputTokens: result.usage?.outputTokens ?? null,
    });
    res.json({ data: result });
  }),
);
