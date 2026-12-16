// Drop AI — in-app LLM chatbox API (Phase E).
// Copyright by Dork Industry.
//
// Review-gated: buying a plan sets user.chatAccess = 'pending'; the boss
// approves in the admin panel → chat unlocks with the plan's token allowance.
// Per-user token metering: every call's usage.total_tokens is added to
// user.tokensUsed; when tokensLimit > 0 and used >= limit → 402.
//
// POST /api/chat — { message, history? } → { reply, usage }
// GET /api/chat/usage — { used, limit }
// GET /api/chat/status — { allowed, plan, chatAccess, reason }
// Auth: x-user-token header (same as downloads).
import { Router } from 'express';
import { User } from '../models/User.js';
import { Project } from '../models/Project.js';
import { getSetting } from '../models/Setting.js';
import { verifyUserToken } from '../lib/tokens.js';
import { userAuthSoft } from '../middleware/userAuth.js';

let poolIndex = 0;

async function llmConfig() {
  const [keys, apiUrl, model, systemPrompt] = await Promise.all([
    getSetting('llmApiKeys', []).catch(() => []),
    getSetting('llmApiUrl', '').catch(() => ''),
    getSetting('llmModel', '').catch(() => ''),
    getSetting('llmSystemPrompt', '').catch(() => ''),
  ]);
  return {
    keys: Array.isArray(keys) ? keys.filter(Boolean) : [],
    apiUrl: apiUrl || process.env.LLM_API_URL || 'https://api.openai.com/v1',
    model: model || process.env.LLM_MODEL || 'gpt-4o-mini',
    systemPrompt: systemPrompt || 'You are Drop AI, a helpful assistant for video editors using Premiere Pro. Keep answers concise and practical.',
  };
}

/** Returns { reply, usage } — usage is { prompt_tokens, completion_tokens, total_tokens }. */
async function callLlm(cfg, apiKey, messages) {
  const res = await fetch(`${cfg.apiUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: cfg.model,
      messages,
      max_tokens: 1024,
      temperature: 0.7,
    }),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new Error(`LLM API error ${res.status}: ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return {
    reply: data.choices?.[0]?.message?.content?.trim() || '',
    usage: {
      prompt_tokens: Number(data.usage?.prompt_tokens) || 0,
      completion_tokens: Number(data.usage?.completion_tokens) || 0,
      total_tokens: Number(data.usage?.total_tokens) || 0,
    },
  };
}

async function requireChatUser(req, res) {
  const token = req.headers['x-user-token'];
  if (!token) { res.status(401).json({ error: 'login required' }); return null; }
  let payload;
  try { payload = verifyUserToken(String(token)); }
  catch { res.status(401).json({ error: 'invalid token' }); return null; }
  const user = await User.findById(payload.sub);
  if (!user) { res.status(401).json({ error: 'user not found' }); return null; }
  return user;
}

export async function chatHandler(req, res, next) {
  try {
    const user = await requireChatUser(req, res);
    if (!user) return;

    // Review gate: chat unlocks only after the boss approves the purchase.
    if (user.chatAccess !== 'approved') {
      return res.status(403).json({
        error: 'CHAT_NOT_APPROVED',
        chatAccess: user.chatAccess || 'none',
        message: 'Your chat access is pending review. Contact support.',
      });
    }

    // Token budget: limit 0 = unlimited.
    if (user.tokensLimit > 0 && user.tokensUsed >= user.tokensLimit) {
      return res.status(402).json({
        error: 'TOKENS_EXHAUSTED',
        used: user.tokensUsed, limit: user.tokensLimit,
        message: 'You have used all your chat tokens. Upgrade your plan or contact support.',
      });
    }

    const message = String(req.body?.message || '').slice(0, 2000).trim();
    if (!message) return res.status(400).json({ error: 'message is required' });
    const history = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];

    const cfg = await llmConfig();
    if (!cfg.keys.length) {
      return res.status(503).json({ error: 'chatbox_not_configured', message: 'The AI chatbox is not configured yet.' });
    }

    const messages = [
      { role: 'system', content: cfg.systemPrompt },
      ...history.filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
        .map((m) => ({ role: m.role, content: m.content.slice(0, 2000) })),
      { role: 'user', content: message },
    ];

    // Round-robin across the key pool; try next key on 429/5xx.
    let lastErr = null;
    for (let attempt = 0; attempt < cfg.keys.length; attempt++) {
      const key = cfg.keys[(poolIndex + attempt) % cfg.keys.length];
      try {
        const { reply, usage } = await callLlm(cfg, key, messages);
        poolIndex = (poolIndex + attempt + 1) % cfg.keys.length;
        // Meter the call (atomic increment — concurrent chats can't lose count).
        const spent = usage.total_tokens || 0;
        if (spent > 0) {
          await User.updateOne({ _id: user._id }, { $inc: { tokensUsed: spent } });
        }
        return res.json({ reply, usage });
      } catch (err) {
        lastErr = err;
        if (err.status !== 429 && !(err.status >= 500)) throw err; // don't retry client errors
      }
    }
    throw lastErr || new Error('all LLM keys failed');
  } catch (err) { next(err); }
}

// GET /api/chat/status — can this user access the chatbox? (for the UI gate)
export async function chatStatusHandler(req, res, next) {
  try {
    const user = await requireChatUser(req, res);
    if (!user) return;
    const allowed = user.chatAccess === 'approved';
    const reason = allowed ? null : (user.chatAccess === 'pending' ? 'pending_review' : 'not_approved');
    res.json({
      allowed, plan: user.plan, chatAccess: user.chatAccess || 'none', reason,
      tokensUsed: user.tokensUsed || 0, tokensLimit: user.tokensLimit || 0,
    });
  } catch (err) { next(err); }
}

// GET /api/chat/usage — the user's token meter (x-user-token)
export async function chatUsageHandler(req, res, next) {
  try {
    const user = await requireChatUser(req, res);
    if (!user) return;
    res.json({ used: user.tokensUsed || 0, limit: user.tokensLimit || 0 });
  } catch (err) { next(err); }
}

/* ---------------- chat projects (per-user conversation folders) ---------------- */

export const chatProjectsRouter = Router();
chatProjectsRouter.use(userAuthSoft);

// GET /api/chat/projects → { projects: [{ id, name, createdAt }] }
chatProjectsRouter.get('/', async (req, res, next) => {
  try {
    const items = await Project.find({ user: req.user._id }).sort({ createdAt: -1 }).lean();
    res.json({
      projects: items.map((p) => ({ id: String(p._id), name: p.name, createdAt: p.createdAt })),
    });
  } catch (err) { next(err); }
});

// POST /api/chat/projects { name } → { project }
chatProjectsRouter.post('/', async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim().slice(0, 80);
    if (!name) return res.status(400).json({ error: 'name is required' });
    const p = await Project.create({ user: req.user._id, name });
    res.status(201).json({ project: { id: String(p._id), name: p.name, createdAt: p.createdAt } });
  } catch (err) { next(err); }
});

// DELETE /api/chat/projects/:id → { ok: true } (own projects only)
chatProjectsRouter.delete('/:id', async (req, res, next) => {
  try {
    const p = await Project.findOneAndDelete({ _id: req.params.id, user: req.user._id });
    if (!p) return res.status(404).json({ error: 'project not found' });
    res.json({ ok: true });
  } catch (err) { next(err); }
});
