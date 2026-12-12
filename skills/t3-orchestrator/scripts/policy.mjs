// "ready" counts independent outcomes that can start together, never build/review/fix stages.
// Budgets are prompts to reassess, in non-cache-read input + output tokens.
const perTrack = { small: 150_000, medium: 500_000, large: 1_500_000 };

export function decide({
  ready = 1, capacity = 4, size = 'medium', risk = false, offload = false,
  integration = false, unattended = false, coupled = false, singleBucket = false,
  solo = false, delegated = false, budget, spent = 0,
} = {}) {
  if (!Object.hasOwn(perTrack, size)) throw new Error('size must be small, medium or large');
  for (const [name, n] of Object.entries({ ready, capacity, spent })) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Invalid ${name}`);
  }
  const tracks = coupled ? Math.min(1, ready) : ready;
  const tokenBudget = budget ?? perTrack[size] * Math.max(1, tracks);
  if (!Number.isSafeInteger(tokenBudget) || tokenBudget < 1) throw new Error('Invalid budget');
  const remaining = Math.max(0, tokenBudget - spent);
  const result = (strategy, workers, reason) => ({
    strategy, workers, reason, tokenBudget, remaining,
    review: risk && strategy !== 'solo' ? 'independent' : risk ? 'self' : 'standard',
  });
  if (solo || delegated || !capacity || !tracks) return result('solo', 0, 'no independent dispatch');
  // Reserve room for the parent to verify. A small remaining budget should shrink the wave.
  const slots = Math.min(capacity, Math.floor(remaining / 100_000));
  if (!slots) return result('solo', 0, 'conserve remaining budget and verify locally');
  if (size !== 'small' && tracks >= 4 && slots >= 2 && !singleBucket && (integration || unattended)) {
    return result('swarm', Math.min(tracks, slots), 'dedicated integration or recovery across independent tracks');
  }
  if (tracks > 1 && slots >= 2 && size !== 'small') {
    return result('parallel', Math.min(tracks, slots), 'parent integrates independent work');
  }
  if (offload) return result('direct', 1, 'one bounded task benefits from a separate worker');
  if (risk) return result('review', 1, 'independent review of a consequential change');
  return result('solo', 0, 'keep context with the original agent');
}
