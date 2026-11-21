import { LlmProvider, LlmMessage, LlmResponse } from '@jarvis/llm';
import {
  buildEmailAnalysisUserPrompt,
  buildEmailReplyPlannerUserPrompt,
  createLlmEmailAnalyzer,
} from '@jarvis/inbox';
import { execSync } from 'child_process';

import {
  buildReplyDecisionInstructions,
  createStructuredEmailReplyPlanner,
} from './structured-reply-planner.js';

const DEFAULT_TIMEOUT_MS = 30_000;

/** Informations de routage réellement utilisées par FreeLLMAPI pour une requête, lues depuis ses en-têtes de réponse (`X-Provider` / `X-Model`) — jamais depuis le corps. */
export interface FreeLlmApiRoutingInfo {
  readonly provider: string | null;
  readonly model: string | null;
}

/** Options du constructeur de {@link FreeLlmApiProvider}. */
export interface FreeLlmApiProviderOptions {
  /** Adresse du serveur FreeLLMAPI. Par défaut : `ANTHROPIC_BASE_URL` ou `http://127.0.0.1:3001`. Injectable pour les tests (faux serveur HTTP local). */
  baseUrl?: string;
  /** Délai (ms) couvrant à la fois l'attente de la réponse et la lecture de son corps ; dépassé, la requête est annulée. */
  timeoutMs?: number;
  /**
   * Identifiant de modèle envoyé à FreeLLMAPI. Par défaut `'auto'` (le routeur
   * choisit). Une forme qualifiée `"plateforme:modele_id"` (ex.
   * `"ovh:Qwen3.5-9B"`) désigne un modèle précis et désactive toute bascule
   * pour cette requête : `resolveRoutingChain`, côté serveur, n'est consulté
   * que pour `'auto'` ou `'auto:...'` (voir structured-reply-planner.ts et la
   * note Obsidian du pilote pour la vérification de ce comportement).
   */
  model?: string;
  /** Rappel optionnel, appelé avec le fournisseur/modèle réellement retenus (en-têtes de réponse), jamais avec le corps ni un secret. */
  onRouting?: (info: FreeLlmApiRoutingInfo) => void;
}

/**
 * FreeLLMAPI adapter — minimal LlmProvider backed by the local FreeLLMAPI
 * server (port 3001). Explicitly scoped to the Inbox draft pilot: the
 * provider is only ever constructed by makeFreeLlmPlanner(), which is only
 * called from the draft route wiring. No other Jarvis code path uses it.
 */
export class FreeLlmApiProvider implements LlmProvider {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly model: string;
  private readonly onRouting: ((info: FreeLlmApiRoutingInfo) => void) | undefined;

  constructor(options?: FreeLlmApiProviderOptions) {
    this.baseUrl = options?.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? 'http://127.0.0.1:3001';
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.model = options?.model ?? 'auto';
    this.onRouting = options?.onRouting;
    const envToken = process.env.ANTHROPIC_API_KEY;
    if (envToken) {
      this.token = envToken;
    } else {
      const out = execSync(`${process.env.HOME}/.claude/freellmapi-token.sh`, {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      this.token = out.toString().trim();
    }
  }

  async chat(messages: LlmMessage[], _options?: unknown): Promise<LlmResponse> {
    const payload = { model: this.model, messages, max_tokens: 4096 };
    const controller = new AbortController();
    // Un seul minuteur couvre à la fois l'attente des en-têtes et la lecture
    // du corps : il n'est annulé qu'une fois le corps entièrement lu.
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const resp = await fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!resp.ok) {
        // Le corps d'une réponse d'erreur distante n'est jamais repris : il
        // peut contenir un secret (jeton, en-tête reflété, etc.).
        throw new Error(`FreeLLMAPI request failed with status ${resp.status}`);
      }
      this.onRouting?.({
        provider: resp.headers.get('x-provider'),
        model: resp.headers.get('x-model'),
      });
      const text = await resp.text();
      let data: unknown;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error('FreeLLMAPI returned a response that was not valid JSON');
      }
      const content = (data as any)?.choices?.[0]?.message?.content ?? '';
      return { content } as LlmResponse;
    } catch (err) {
      if (controller.signal.aborted) {
        throw new Error(`FreeLLMAPI request timed out after ${this.timeoutMs}ms`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Build an EmailAnalyzer backed by FreeLLMAPI. The analyzer's model-call
 * receives the raw prompt string from buildEmailAnalysisUserPrompt and
 * returns the raw JSON string expected by parseEmailAnalysis.
 */
export function makeFreeLlmAnalyzer(
  options?: FreeLlmApiProviderOptions,
): ReturnType<typeof createLlmEmailAnalyzer> {
  const provider = new FreeLlmApiProvider(options);
  const modelCall = async (input: any) => {
    const prompt = buildEmailAnalysisUserPrompt(input);
    const msgs: LlmMessage[] = [{ role: 'user', content: prompt }];
    const resp = await provider.chat(msgs);
    return resp.content;
  };
  return createLlmEmailAnalyzer(modelCall);
}

export interface FreeLlmPlannerOptions extends FreeLlmApiProviderOptions {
  /**
   * Délai (ms) attendu avant l'appel modèle du planificateur, pour espacer
   * son appel réel de celui, précédent, de l'analyseur — utile face à une
   * limite de débit par minute partagée entre les deux (ex. palier gratuit
   * OVH, 2 req/min/IP/modèle). Défaut 0 (aucun délai) : seul un essai réel
   * contre un palier limité a besoin de le régler.
   */
  requestSpacingMs?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build an EmailReplyPlanner backed by FreeLLMAPI, restricted to this pilot's
 * structured decision (see structured-reply-planner.ts): the model never
 * writes the draft body itself, it only chooses between asking for
 * clarification or selecting an authorized template, rendered deterministically
 * from the confirmed facts transmitted to the planner.
 */
export function makeFreeLlmPlanner(
  options?: FreeLlmPlannerOptions,
): ReturnType<typeof createStructuredEmailReplyPlanner> {
  const provider = new FreeLlmApiProvider(options);
  const spacingMs = options?.requestSpacingMs ?? 0;
  const modelCall = async (input: any) => {
    if (spacingMs > 0) {
      await sleep(spacingMs);
    }
    const prompt = buildEmailReplyPlannerUserPrompt(input);
    const msgs: LlmMessage[] = [
      { role: 'system', content: buildReplyDecisionInstructions() },
      { role: 'user', content: prompt },
    ];
    const resp = await provider.chat(msgs);
    return resp.content;
  };
  return createStructuredEmailReplyPlanner(modelCall);
}
