// In PI 0.25 the preflight's raw-content estimate can omit compactionSummary.
// convertToLlm adds it back as a wrapped user message before the final check.
import { createHash } from 'node:crypto';
import context from '../lib/context.js';

// PI counts ~1/4 token per UTF-16 unit plus 3/4 per CJK character. A UTF-8
// byte cap of 3 * allowance bounds both ASCII and CJK. Leave room for PI's
// active/completed prefix, closing tag, rounding and our identity marker.
const WRAPPER_RESERVE = 256;
export function checkpointPlan(messages, budget) {
  if (!Array.isArray(messages) || !budget?.at || budget.at >= budget.limit) return;
  const checkpoints = messages.filter(m => m?.role === 'compactionSummary' && typeof m.summary === 'string');
  if (!checkpoints.length) return;
  const allowance = Math.floor((budget.limit - budget.at) / checkpoints.length) - WRAPPER_RESERVE;
  if (allowance < 512) return; // No meaningful excerpt. Let the native strategy decide.
  const targets = checkpoints.filter(m => Buffer.byteLength(m.summary, 'utf8') > allowance * 3 &&
    context.classifyCompactionMessage(m.summary) !== 'fresh_window');
  if (!targets.length) return;
  // Do not mutate AgentMessage objects, replay tools, or replace a persisted
  // checkpoint. The same input must have a stable signature even on retries.
  return () => ({ messages: messages.map(m => {
    if (!targets.includes(m)) return m;
    const id = createHash('sha256').update(m.summary).digest('hex').slice(0, 16);
    const label = `[ACP checkpoint ${id} · 本次请求摘要摘录，完整记录仍由宿主保留]\n`;
    const bytes = Math.min(34000, allowance * 3) - Buffer.byteLength(label);
    const text = context.clipCompactionSummary(m.summary, 28000 - label.length, bytes);
    return { ...m, summary: label + text };
  }) });
}
