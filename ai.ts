import Anthropic from '@anthropic-ai/sdk';

const BROKER = process.env.SANTAI_AI_BASE_URL;
const TOKEN = process.env.SANTAI_AI_TOKEN;   // identifies this app; not a provider key
// maxRetries 0: the SDK would otherwise silently repeat failed calls, which would break "one AI call per attempt".
const broker = new Anthropic({ baseURL: BROKER, apiKey: TOKEN, maxRetries: 0 });
// Only used if the author switches this app to their own key.
const OWN_KEY_MODEL = 'claude-haiku-5-5';
// Room for the five fields plus every rule, document and fee. 1024 would cut long announcements off.
const MAX_OUTPUT_TOKENS = 8192;

export class AiUnavailable extends Error {}
export type Turn = { role: 'user' | 'assistant'; content: string };

// Cached for a few seconds so every call doesn't ask the Hub which path to use.
let path: { provider: 'santai' | 'own_key'; at: number } = { provider: 'santai', at: 0 };
async function currentProvider() {
  if (Date.now() - path.at < 5_000) return path.provider;
  try {
    const res = await fetch(`${BROKER}/provider`, { headers: { 'x-api-key': TOKEN ?? '' } });
    if (res.ok) path = { provider: (await res.json()).provider, at: Date.now() };
  } catch { /* keep the last answer */ }
  return path.provider;
}

export async function complete(system: string, messages: Turn[], opts: { signal?: AbortSignal } = {}): Promise<string> {
  let msg: Anthropic.Message;
  if ((await currentProvider()) === 'own_key') {
    const key = process.env.ANTHROPIC_API_KEY;
    // Never fall back to the broker here: that would bill the owner for a path they switched off.
    if (!key) throw new AiUnavailable("The app is set to your own API key, but ANTHROPIC_API_KEY isn't set (in the preview it also needs the secret's 'Use in the preview too' switch).");
    msg = await new Anthropic({ apiKey: key, maxRetries: 0 }).messages.create({ model: OWN_KEY_MODEL, max_tokens: MAX_OUTPUT_TOKENS, system, messages }, { signal: opts.signal });
  } else {
    // The broker runs every call on the app's set model; this id is a placeholder.
    msg = await broker.messages.create({ model: 'anthropic-claude-bedrock-haiku5.5', max_tokens: MAX_OUTPUT_TOKENS, system, messages }, { signal: opts.signal });
  }
  // A reply that hit the length limit is cut off mid-JSON; fail clearly instead of parsing half of it.
  if (msg.stop_reason === 'max_tokens') throw new Error('The AI reply was cut off by the length limit');
  return msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
}

// True when the Hub or provider refused the call, so the visitor gets a plain message instead of a crash.
export function isRefusal(err: unknown): boolean {
  return err instanceof AiUnavailable ||
    (err instanceof Anthropic.APIError && (err.status === 401 || err.status === 402 || err.status === 403));
}

export type ModelName = { label: string; identity: string | null };
// The model the app runs on right now, or null if unknown.
export async function currentModelName(): Promise<ModelName | null> {
  if ((await currentProvider()) === 'own_key') return { label: 'Claude Haiku 5.5', identity: null };
  try {
    const res = await fetch(`${BROKER}/model`, { headers: { 'x-api-key': TOKEN ?? '' } });
    if (res.ok) { const { label, identity } = await res.json(); return { label, identity }; }
  } catch { /* unknown */ }
  return null;
}
