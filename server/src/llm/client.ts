// Ein Client für alle OpenAI-kompatiblen APIs (/v1/chat/completions mit Streaming).
import { t, type Provider, type ProviderModel, type RenderedMessage } from '@novelmaker/shared';
import { Agent, fetch, type Response } from 'undici';

// Lokale Modelle (LM Studio, Ollama) verarbeiten lange Prompts oft viele Minuten, bevor das erste Token kommt.
// Das eingebaute fetch bricht nach 5 Minuten ohne Daten ab („terminated“), daher hier ohne Zeitlimit.
// Abbrechen geht weiterhin über das AbortSignal (Stopp-Knopf, Job abbrechen).
const llmAgent = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

export class LlmError extends Error {
  constructor(
    message: string,
    public status?: number,
  ) {
    super(message);
  }
}

function headers(p: Provider): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' };
  if (p.apiKey) h.Authorization = `Bearer ${p.apiKey}`;
  if (p.kind === 'openrouter') {
    h['HTTP-Referer'] = 'http://localhost:3000';
    h['X-Title'] = 'Novelmaker';
  }
  return h;
}

async function errorText(res: Response): Promise<string> {
  const body = await res.text().catch(() => '');
  try {
    const j = JSON.parse(body);
    const msg = j?.error?.message ?? j?.message ?? j?.error ?? body;
    const raw = j?.error?.metadata?.raw;
    return `${typeof msg === 'string' ? msg : JSON.stringify(msg)}${raw ? ` (${String(raw).slice(0, 300)})` : ''}`;
  } catch {
    return body.slice(0, 500) || res.statusText;
  }
}

/**
 * Netzwerkfehler lesbar machen: fetch meldet nur „fetch failed“ bzw. „terminated“, der eigentliche Grund
 * (z. B. „connect ECONNREFUSED …“, „other side closed“) steht in `cause`.
 * `connected`: Die Verbindung stand schon (Antwort lief bereits), die Gegenseite hat sie beendet.
 */
function networkError(p: Provider, e: Error, connected = false): LlmError {
  const cause = (e as { cause?: Error & { code?: string } }).cause;
  const error = cause?.message || cause?.code || e.message;
  const vars = { name: p.name, error };
  if (connected || cause?.code === 'UND_ERR_SOCKET') return new LlmError(t('The connection to {name} was interrupted ({error})', vars));
  return new LlmError(t('{name} is unreachable ({error})', vars));
}

export async function fetchModels(p: Provider): Promise<ProviderModel[]> {
  let res: Response;
  try {
    res = await fetch(`${p.baseUrl}/models`, { headers: headers(p), signal: AbortSignal.timeout(20000) });
  } catch (e) {
    throw networkError(p, e as Error);
  }
  if (!res.ok) throw new LlmError(`${p.name}: ${res.status} ${await errorText(res)}`, res.status);
  const j = (await res.json()) as { data?: any[]; models?: any[] };
  const list = j.data ?? j.models ?? [];
  return list
    .map((m: any): ProviderModel => {
      const pricing =
        m.pricing && (m.pricing.prompt != null || m.pricing.completion != null)
          ? { prompt: Number(m.pricing.prompt) || 0, completion: Number(m.pricing.completion) || 0 }
          : undefined;
      const maxOutput = Number(m.top_provider?.max_completion_tokens);
      return {
        id: String(m.id ?? m.name ?? m.model),
        name: m.name && m.name !== m.id ? String(m.name) : undefined,
        contextLength: m.context_length ?? m.top_provider?.context_length ?? m.max_context_length ?? undefined,
        maxOutput: maxOutput > 0 ? maxOutput : undefined,
        pricing,
      };
    })
    .filter((m: ProviderModel) => m.id && m.id !== 'undefined')
    .sort((a: ProviderModel, b: ProviderModel) => a.id.localeCompare(b.id));
}

/** Werkzeugaufruf im OpenAI-Format – geht unverändert als tool_calls zurück an den Anbieter. */
export interface ToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** Neben den gerenderten Prompt-Nachrichten: die Nachrichten einer Werkzeugrunde (agentischer Modus). */
export type ChatMessage =
  | RenderedMessage
  | { role: 'assistant'; content: string | null; tool_calls: ToolCall[]; reasoning_details?: unknown[] }
  | { role: 'tool'; tool_call_id: string; content: string };

export type StreamEvent =
  | { type: 'delta'; text: string }
  | { type: 'reasoning'; text: string }
  /** am Ende der Antwort; reasoningDetails muss der Anbieter (OpenRouter) mit dem Aufruf unverändert zurückbekommen */
  | { type: 'tool_calls'; calls: ToolCall[]; reasoningDetails: unknown[] }
  | { type: 'usage'; promptTokens: number | null; completionTokens: number | null; cost: number | null }
  | { type: 'finish'; reason: string };

export interface ChatRequest {
  provider: Provider;
  model: string;
  messages: ChatMessage[];
  params?: Record<string, unknown>;
  signal?: AbortSignal;
}

/** Streamt eine Chat-Completion. Wirft LlmError bei HTTP- oder API-Fehlern. */
export async function* streamChat(req: ChatRequest): AsyncGenerator<StreamEvent> {
  const { provider, model, messages, params, signal } = req;
  const body: Record<string, unknown> = { ...(params ?? {}), model, messages, stream: true };
  if (provider.kind === 'openrouter') {
    body.usage = { include: true };
    body.stream_options = { include_usage: true };
  }
  let res: Response;
  try {
    res = await fetch(`${provider.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: headers(provider),
      body: JSON.stringify(body),
      signal,
      dispatcher: llmAgent,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw networkError(provider, e as Error);
  }
  if (!res.ok || !res.body) throw new LlmError(`${provider.name}: ${res.status} ${await errorText(res)}`, res.status);

  const ctype = res.headers.get('content-type') ?? '';
  if (!ctype.includes('event-stream') && ctype.includes('json')) {
    // Server ignoriert stream=true
    const j = (await res.json()) as any;
    if (j.error) throw new LlmError(String(j.error.message ?? j.error));
    const msg = j.choices?.[0]?.message;
    const text = msg?.content ?? '';
    if (text) yield { type: 'delta', text };
    if (msg?.tool_calls?.length) yield { type: 'tool_calls', calls: msg.tool_calls, reasoningDetails: msg.reasoning_details ?? [] };
    if (j.usage) yield { type: 'usage', promptTokens: j.usage.prompt_tokens ?? null, completionTokens: j.usage.completion_tokens ?? null, cost: j.usage.cost ?? null };
    return;
  }

  const reader = res.body.getReader();
  const read = () =>
    reader.read().catch((e: Error) => {
      if (e.name === 'AbortError') throw e;
      throw networkError(provider, e, true);
    });
  const decoder = new TextDecoder();
  let buf = '';
  const calls: ToolCall[] = [];
  const details: any[] = [];
  try {
    read: for (;;) {
      const { value, done } = await read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data) continue;
        if (data === '[DONE]') break read;
        let j: any;
        try {
          j = JSON.parse(data);
        } catch {
          continue;
        }
        if (j.error) throw new LlmError(String(j.error.message ?? JSON.stringify(j.error)));
        const choice = j.choices?.[0];
        const delta = choice?.delta ?? {};
        if (typeof delta.content === 'string' && delta.content) yield { type: 'delta', text: delta.content };
        const reasoning = delta.reasoning ?? delta.reasoning_content;
        if (typeof reasoning === 'string' && reasoning) yield { type: 'reasoning', text: reasoning };
        if (choice?.text && typeof choice.text === 'string') yield { type: 'delta', text: choice.text };
        // Werkzeugaufrufe kommen in Stücken: Name und ID im ersten, die Argumente verteilt
        for (const tc of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
          const call = (calls[tc.index ?? 0] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
          if (tc.id) call.id = tc.id;
          if (tc.function?.name) call.function.name = tc.function.name;
          call.function.arguments += tc.function?.arguments ?? '';
        }
        for (const d of Array.isArray(delta.reasoning_details) ? delta.reasoning_details : []) {
          const last = details[details.length - 1];
          // Textstücke desselben Blocks zusammensetzen – zurück muss der Block als Ganzes
          if (d.type === 'reasoning.text' && last?.type === 'reasoning.text' && (last.index ?? 0) === (d.index ?? 0)) {
            last.text = (last.text ?? '') + (d.text ?? '');
            last.signature = last.signature || d.signature;
          } else details.push({ ...d });
        }
        if (choice?.finish_reason) yield { type: 'finish', reason: choice.finish_reason };
        if (j.usage)
          yield {
            type: 'usage',
            promptTokens: j.usage.prompt_tokens ?? null,
            completionTokens: j.usage.completion_tokens ?? null,
            cost: typeof j.usage.cost === 'number' ? j.usage.cost : null,
          };
      }
    }
  } finally {
    // Auch bei vorzeitigem Ende (Wortgrenze erreicht, Fehler) die Verbindung schließen,
    // damit der Anbieter aufhört zu generieren und nicht weiter abrechnet.
    await reader.cancel().catch(() => {});
  }
  // manche lokale Server schicken keine ID – die Antwort des Werkzeugs braucht aber eine
  const done = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
  if (done.length) yield { type: 'tool_calls', calls: done, reasoningDetails: details };
}

/** Nicht streamend (für Hintergrund-Jobs): sammelt den Stream ein. */
export async function completeChat(req: ChatRequest): Promise<{ text: string; promptTokens: number | null; completionTokens: number | null; cost: number | null; finish: string | null }> {
  let text = '';
  let usage = { promptTokens: null as number | null, completionTokens: null as number | null, cost: null as number | null };
  let finish: string | null = null;
  for await (const ev of streamChat(req)) {
    if (ev.type === 'delta') text += ev.text;
    else if (ev.type === 'usage') usage = { promptTokens: ev.promptTokens, completionTokens: ev.completionTokens, cost: ev.cost };
    else if (ev.type === 'finish') finish = ev.reason;
  }
  return { text, ...usage, finish };
}
