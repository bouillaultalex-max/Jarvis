import { AnthropicProvider } from '@jarvis/llm';
import { PermissionManager, ToolExecutor, ToolRegistry } from '@jarvis/core';
import { ConfirmationService } from '@jarvis/connectors';

import {
  registerDisabledInboxDraftRoute,
  registerInboxDraftRoutes,
} from './inbox/inbox-draft-routes.js';
import { registerInboxRoutes } from './inbox/inbox-routes.js';
import {
  makeFreeLlmAnalyzer,
  makeFreeLlmPlanner,
  resolveInboxDraftPilotConfig,
} from './inbox/free-llmapi-adapter.js';
import { internalFakeExecuteTool } from './tools/internal-fake-tool.js';
import { PendingConfirmations } from './pending-confirmations.js';
import { buildServer } from './server.js';

// Graphe : AnthropicProvider (LlmProvider) → AgentLoop → serveur HTTP.
// L'instanciation ne requiert pas ANTHROPIC_API_KEY ; une requête /chat sans
// clé renverra une erreur 503 contrôlée.
const llm = new AnthropicProvider();

// Outil factice intérimaire (ADR-0009) : aucun connecteur réel, aucun
// compte OAuth, aucun secret. Sert uniquement à valider le protocole de
// confirmation HTTP d'ADR-0008.
const registry = new ToolRegistry();
registry.register(internalFakeExecuteTool);

const permissions = new PermissionManager({
  actionDefaults: { read: 'allow', prepare: 'allow', execute: 'require_confirmation' },
  default: 'deny',
});

const toolExecutor = new ToolExecutor(registry, permissions);
const confirmationService = new ConfirmationService();
const pendingConfirmations = new PendingConfirmations();

const app = buildServer(llm, { toolExecutor, confirmationService, pendingConfirmations });

// Parcours Inbox du centre de commandement (boîte fictive) : registre et
// politique propres, sans LLM — volontairement séparé du chat ci-dessus,
// dont l'exécuteur ne connaît que l'outil factice.
registerInboxRoutes(app);

// Parcours brouillon Inbox (boîte fictive) : opt-in strict via
// JARVIS_INBOX_DRAFT_PILOT=1, avec modèle qualifié explicite (FREELLMAPI_MODEL)
// et configuration dédiée (FREELLMAPI_API_KEY, FREELLMAPI_BASE_URL) — jamais
// ANTHROPIC_API_KEY ni routage "auto". Désactivé par défaut : /inbox/draft
// répond 503 sans construire de fournisseur ni résoudre de clé.
//
// Limite actuelle : la mémoire par défaut du démarrage normal est vide, ce qui
// ne permet pas au gabarit `confirmation_rdv` de confirmer un rendez-vous
// (l'alimentation en faits fictifs reste dans le montage d'essai
// `test-draft-server.ts` et dans les tests).
let draftPilot;
try {
  draftPilot = resolveInboxDraftPilotConfig(process.env);
} catch (err) {
  console.error(
    'Échec du démarrage de JARVIS API :',
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
}

if (draftPilot.enabled) {
  registerInboxDraftRoutes(app, {
    analyzer: makeFreeLlmAnalyzer({
      model: draftPilot.model,
      apiKey: draftPilot.apiKey,
      baseUrl: draftPilot.baseUrl,
    }),
    planner: makeFreeLlmPlanner({
      model: draftPilot.model,
      apiKey: draftPilot.apiKey,
      baseUrl: draftPilot.baseUrl,
    }),
  });
} else {
  registerDisabledInboxDraftRoute(app);
}

const port = Number.parseInt(process.env.PORT ?? '3000', 10);
const host = process.env.HOST ?? '127.0.0.1';

app
  .listen({ port, host })
  .then((address) => {
    console.log(`🤖 JARVIS API à l'écoute sur ${address}`);
  })
  .catch((err) => {
    console.error('Échec du démarrage de JARVIS API :', err);
    process.exit(1);
  });
