// Agentischer Modus: Das Modell darf andere Szenen und Kodex-Einträge nachschlagen, bevor es schreibt.
import { CODEX_TYPES, cleanupText, RenderEnv, t, type PromptData, type RenderablePrompt, type RenderResult } from '@novelmaker/shared';
import type { ToolCall } from '../llm/client';

export interface Agent {
  /** Werkzeugbeschreibungen im OpenAI-Format */
  tools: unknown[];
  /** So viele Runden darf das Modell nachschlagen */
  rounds: number;
  /** label: was nachgeschlagen wurde, für die Anzeige; content: Antwort an das Modell */
  run(call: ToolCall): { label: string; content: string };
}

// Beschreibungen und Verzeichnis bleiben englisch – das Modell versteht sie in jeder Romansprache.
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read_scene',
      description: 'Returns the full text of one scene of the novel.',
      parameters: { type: 'object', properties: { scene: { type: 'integer', description: 'Number of the scene in the scene index' } }, required: ['scene'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_codex',
      description: 'Returns one Codex entry of the novel (character, location, lore, …).',
      parameters: { type: 'object', properties: { name: { type: 'string', description: 'Name of the entry as listed in the Codex index' } }, required: ['name'] },
    },
  },
];

/**
 * Hängt das Verzeichnis der nachschlagbaren Szenen und Kodex-Einträge an die Systemnachricht und liefert die Werkzeuge dazu.
 * Vor der KI verborgene Szenen und Einträge mit Einbindung „nie“ gibt es für das Modell nicht – weder im Verzeichnis noch per Aufruf.
 */
export function createAgent(data: PromptData, prompt: RenderablePrompt, result: RenderResult, rounds: number): Agent {
  const env = new RenderEnv(data, prompt.type, prompt);
  const current = env.currentLoc();
  // leere Szenen: nichts zu lesen
  const scenes = env.scenes.filter((s) => !s.scene.hideFromAI && s.scene.text.trim());
  const entries = env.codex.filter((e) => e.inclusion !== 'never');

  const here = current && scenes.some((s) => s.index > current.index) ? 'current scene; the scenes below come later in the story' : 'current scene';
  const sceneLines: string[] = [];
  for (const s of env.scenes) {
    const n = scenes.indexOf(s) + 1;
    if (n) sceneLines.push(`[${n}] ${env.sceneLabel(s)}${s === current ? ` (${here})` : ''}`);
    else if (s === current) sceneLines.push(`(${here})`);
  }
  // Was schon im Prompt steht, muss nicht noch ins Verzeichnis (abrufbar bleibt es)
  const promptText = result.messages.map((m) => m.content).join('\n');
  const listed = entries.filter((e) => !promptText.includes(cleanupText(env.formatCodex(e, env.style))));
  const codexLines = CODEX_TYPES.map((ct) => ({ label: ct.label, names: listed.filter((e) => e.type === ct.value).map((e) => e.name) }))
    .filter((g) => g.names.length)
    .map((g) => `${g.label}: ${g.names.join('; ')}`);

  const index = [
    `Lookup tools: before you write, you may call read_scene and read_codex to check details this passage depends on (what happened, how something was described, how someone speaks). You get at most ${rounds} ${rounds === 1 ? 'round' : 'rounds'} of lookups, so request everything you need together. Look up only what you need, then write exactly what you were asked for: only the new text, starting where the existing text ends, without repeating anything that is already written and without mentioning the lookups.`,
    scenes.length ? `Scenes (read_scene takes the number in brackets):\n${sceneLines.join('\n')}` : '',
    codexLines.length ? `Codex entries not already included in this prompt (read_codex takes the name):\n${codexLines.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n\n');
  const system = result.messages.find((m) => m.role === 'system');
  if (system) system.content += `\n\n${index}`;
  else result.messages.unshift({ role: 'system', content: index });

  return {
    tools: TOOLS,
    rounds,
    run(call) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || '{}') ?? {};
      } catch {
        /* unlesbare Argumente: wie nicht gefunden */
      }
      if (call.function.name === 'read_scene') {
        const loc = scenes[Number(args.scene) - 1];
        if (!loc) return { label: t('Scene {n} not found', { n: String(args.scene) }), content: `There is no scene ${String(args.scene)} in the scene index.` };
        return { label: env.sceneLabel(loc), content: env.formatObj({ $kind: 'scene', id: loc.scene.id }, env.style) };
      }
      if (call.function.name === 'read_codex') {
        const name = String(args.name ?? '').trim();
        const key = name.toLowerCase();
        const e = entries.find((x) => x.name.trim().toLowerCase() === key) ?? entries.find((x) => x.aliases.some((a) => a.trim().toLowerCase() === key));
        if (!e) return { label: t('Codex entry “{name}” not found', { name }), content: `There is no Codex entry named "${name}".` };
        return { label: e.name, content: env.formatCodex(e, env.style) };
      }
      return { label: call.function.name, content: `Unknown tool "${call.function.name}".` };
    },
  };
}
