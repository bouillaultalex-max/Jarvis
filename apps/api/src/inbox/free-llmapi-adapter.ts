import { LlmProvider, LlmMessage, LlmResponse } from '@jarvis/llm';
import {
  buildEmailAnalysisUserPrompt,
  buildEmailReplyPlannerUserPrompt,
  createLlmEmailAnalyzer,
  type EmailAnalysisInput,
  type EmailReplyPlanInput,
} from '@jarvis/inbox';

import {
  buildReplyDecisionInstructions,
  createStructuredEmailReplyPlanner,
} from './structured-reply-planner.js';

export const INBOX_DRAFT_PILOT_ENV_VAR = 'JARVIS_INBOX_DRAFT_PILOT';
export const FREELLMAPI_MODEL_ENV_VAR = 'FREELLMAPI_MODEL';
export const FREELLMAPI_API_KEY_ENV_VAR = 'FREELLMAPI_API_KEY';
export const FREELLMAPI_BASE_URL_ENV_VAR = 'FREELLMAPI_BASE_URL';
export const DEFAULT_FREELLMAPI_BASE_URL = 'http://127.0.0.1:3001';

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Valide qu'un identifiant de modèle FreeLLMAPI est explicitement qualifié
 * sous la forme `"plateforme:modele_id"` (ex. `"ovh:Qwen3.5-9B"`).
 * Refuse toute valeur absente, vide, contenant un espace, non qualifiée ou
 * relevant du routage automatique (`auto`, `auto:*`) avant tout appel réseau.
 */
export function assertExplicitFreeLlmModel(rawModel: string | undefined): string {
  if (typeof rawModel !== 'string' || rawModel.length === 0) {
    throw new Error(
      `${FREELLMAPI_MODEL_ENV_VAR} manquant : un modèle qualifié explicite "plateforme:modele_id" est requis (ex. "ovh:Qwen3.5-9B").`,
    );
  }
  const trimmed = rawModel.trim();
  if (trimmed.length === 0) {
    throw new Error(
      `${FREELLMAPI_MODEL_ENV_VAR} vide : un modèle qualifié explicite "plateforme:modele_id" est requis (ex. "ovh:Qwen3.5-9B").`,
    );
  }
  if (trimmed !== rawModel || /\s/.test(trimmed)) {
    throw new Error(
      `${FREELLMAPI_MODEL_ENV_VAR} invalide : aucun espace autorisé, forme attendue "plateforme:modele_id".`,
    );
  }
  const lower = trimmed.toLowerCase();
  if (lower === 'auto' || lower.startsWith('auto:')) {
    throw new Error(
      `${FREELLMAPI_MODEL_ENV_VAR} invalide : le routage automatique ("auto" / "auto:*") est interdit ; indiquez un modèle qualifié "plateforme:modele_id".`,
    );
  }
  const sep = trimmed.indexOf(':');
  const platform = sep > 0 ? trimmed.slice(0, sep) : '';
  const modelId = sep > 0 ? trimmed.slice(sep + 1) : '';
  if (platform.length === 0 || modelId.length === 0) {
    throw new Error(
      `${FREELLMAPI_MODEL_ENV_VAR} invalide : forme qualifiée "plateforme:modele_id" requise (ex. "ovh:Qwen3.5-9B").`,
    );
  }
  return trimmed;
}

/**
 * Résout l'URL de base FreeLLMAPI depuis l'option explicite ou exclusivement
 * `FREELLMAPI_BASE_URL` (défaut `http://127.0.0.1:3001`). N'utilise jamais
 * `ANTHROPIC_BASE_URL`.
 */
export function resolveFreeLlmBaseUrl(
  explicitBaseUrl: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = explicitBaseUrl ?? env[FREELLMAPI_BASE_URL_ENV_VAR];
  const candidate =
    raw === undefined || raw.trim() === '' ? DEFAULT_FREELLMAPI_BASE_URL : raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(
      `${FREELLMAPI_BASE_URL_ENV_VAR} invalide : une URL HTTP(S) valide est requise (défaut : ${DEFAULT_FREELLMAPI_BASE_URL}).`,
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `${FREELLMAPI_BASE_URL_ENV_VAR} invalide : seuls les protocoles http:// et https:// sont acceptés.`,
    );
  }
  return candidate.replace(/\/+$/, '');
}

/**
 * Résout la clé API FreeLLMAPI depuis l'option explicite ou exclusivement
 * `FREELLMAPI_API_KEY`. N'utilise jamais `ANTHROPIC_API_KEY` ni aucun script
 * externe.
 */
export function resolveFreeLlmApiKey(
  explicitApiKey: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = explicitApiKey ?? env[FREELLMAPI_API_KEY_ENV_VAR];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(
      `${FREELLMAPI_API_KEY_ENV_VAR} manquante : définissez ${FREELLMAPI_API_KEY_ENV_VAR} pour activer le fournisseur FreeLLMAPI (ANTHROPIC_API_KEY n'est jamais utilisée ici).`,
    );
  }
  return raw.trim();
}

export type InboxDraftPilotConfig =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly model: string;
      readonly apiKey: string;
      readonly baseUrl: string;
    };

/**
 * Résout la configuration du pilote brouillon Inbox (boîte fictive) depuis
 * l'environnement.
 *
 * - Désactivé par défaut tant que `JARVIS_INBOX_DRAFT_PILOT` ne vaut pas
 *   strictement `'1'` : aucune clé, URL ni modèle n'est résolu.
 * - Activé (`JARVIS_INBOX_DRAFT_PILOT=1`) : exige immédiatement un modèle
 *   qualifié explicite (`FREELLMAPI_MODEL`) et une clé dédiée
 *   (`FREELLMAPI_API_KEY`), avec `FREELLMAPI_BASE_URL` optionnelle (défaut
 *   `http://127.0.0.1:3001`).
 */
export function resolveInboxDraftPilotConfig(
  env: NodeJS.ProcessEnv = process.env,
): InboxDraftPilotConfig {
  if (env[INBOX_DRAFT_PILOT_ENV_VAR] !== '1') {
    return { enabled: false };
  }
  const model = assertExplicitFreeLlmModel(env[FREELLMAPI_MODEL_ENV_VAR]);
  const apiKey = resolveFreeLlmApiKey(undefined, env);
  const baseUrl = resolveFreeLlmBaseUrl(undefined, env);
  return { enabled: true, model, apiKey, baseUrl };
}

/** Informations de routage réellement utilisées par FreeLLMAPI pour une requête, lues depuis ses en-têtes de réponse (`X-Provider` / `X-Model`) — jamais depuis le corps. */
export interface FreeLlmApiRoutingInfo {
  readonly provider: string | null;
  readonly model: string | null;
}

/** Options du constructeur de {@link FreeLlmApiProvider}. */
export interface FreeLlmApiProviderOptions {
  /**
   * Identifiant de modèle qualifié envoyé à FreeLLMAPI, **obligatoire** :
   * forme `"plateforme:modele_id"` (ex. `"ovh:Qwen3.5-9B"`). Désigne un
   * modèle précis et désactive toute bascule via la chaîne globale FreeLLMAPI
   * (`resolveRoutingChain`, côté serveur, n'est consulté que pour `'auto'` ou
   * `'auto:...'`). `'auto'`, `'auto:*'`, une chaîne vide ou non qualifiée sont
   * refusés dès la construction.
   */
  model: string;
  /** Adresse du serveur FreeLLMAPI. Par défaut : `FREELLMAPI_BASE_URL` ou `http://127.0.0.1:3001` (jamais `ANTHROPIC_BASE_URL`). Injectable pour les tests (faux serveur HTTP local). */
  baseUrl?: string;
  /** Clé API dédiée FreeLLMAPI. Par défaut : `FREELLMAPI_API_KEY` (jamais `ANTHROPIC_API_KEY`). */
  apiKey?: string;
  /** Délai (ms) couvrant à la fois l'attente de la réponse et la lecture de son corps ; dépassé, la requête est annulée. */
  timeoutMs?: number;
  /** Rappel optionnel, appelé avec le fournisseur/modèle réellement retenus (en-têtes de réponse), jamais avec le corps ni un secret. */
  onRouting?: (info: FreeLlmApiRoutingInfo) => void;
}

function extractAssistantContent(data: unknown): string {
  if (typeof data !== 'object' || data === null) {
    return '';
  }
  const choices = (data as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) {
    return '';
  }
  const first = choices[0];
  if (typeof first !== 'object' || first === null) {
    return '';
  }
  const message = (first as { message?: unknown }).message;
  if (typeof message !== 'object' || message === null) {
    return '';
  }
  const content = (message as { content?: unknown }).content;
  return typeof content === 'string' ? content : '';
}

/**
 * Adaptateur FreeLLMAPI — {@link LlmProvider} minimal appuyé sur un serveur
 * FreeLLMAPI (`FREELLMAPI_BASE_URL`, défaut `http://127.0.0.1:3001`) et sa clé
 * dédiée (`FREELLMAPI_API_KEY`, jamais `ANTHROPIC_API_KEY`).
 *
 * Strictement réservé au pilote brouillon Inbox : instancié uniquement par
 * {@link makeFreeLlmAnalyzer} et {@link makeFreeLlmPlanner}, eux-mêmes appelés
 * au démarrage normal seulement si `JARVIS_INBOX_DRAFT_PILOT=1` (ou dans les
 * tests / le montage d'essai `test-draft-server.ts`).
 */
export class FreeLlmApiProvider implements LlmProvider {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly model: string;
  private readonly onRouting: ((info: FreeLlmApiRoutingInfo) => void) | undefined;

  constructor(options: FreeLlmApiProviderOptions) {
    this.model = assertExplicitFreeLlmModel(options?.model);
    this.baseUrl = resolveFreeLlmBaseUrl(options?.baseUrl);
    this.token = resolveFreeLlmApiKey(options?.apiKey);
    this.timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.onRouting = options?.onRouting;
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
      return { content: extractAssistantContent(data) };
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
  options: FreeLlmApiProviderOptions,
): ReturnType<typeof createLlmEmailAnalyzer> {
  const provider = new FreeLlmApiProvider(options);
  const modelCall = async (input: EmailAnalysisInput) => {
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
  options: FreeLlmPlannerOptions,
): ReturnType<typeof createStructuredEmailReplyPlanner> {
  const provider = new FreeLlmApiProvider(options);
  const spacingMs = options.requestSpacingMs ?? 0;
  const modelCall = async (input: EmailReplyPlanInput) => {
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
