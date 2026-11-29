import { spawn, type ChildProcess } from 'node:child_process';
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { INBOX_DRAFT_DISABLED_ERROR } from './inbox/inbox-draft-routes.js';

/**
 * Tests du VRAI démarrage de `apps/api/src/main.ts` dans un processus Node/tsx
 * enfant, sans appel réel à un modèle (uniquement des faux serveurs HTTP
 * locaux `node:http`).
 *
 * Couvre :
 * - pilote désactivé par défaut sans aucune clé (`POST /inbox/draft` → 503,
 *   routes Inbox existantes toujours fonctionnelles, garde loopback préservée) ;
 * - pilote activé (`JARVIS_INBOX_DRAFT_PILOT=1`) avec configuration invalide
 *   (modèle absent/vide/auto/non qualifié, clé FreeLLMAPI absente même avec
 *   une clé Anthropic synthétique) → arrêt contrôlé avant écoute, 0 appel ;
 * - pilote activé avec configuration valide et faux serveur local → 0 appel
 *   avant une demande explicite `POST /inbox/draft`, modèle explicite et clé
 *   FreeLLMAPI exclusive transmis, limite de mémoire vide vérifiée sur
 *   `confirmation_rdv`.
 */

const repoRoot = path.resolve(__dirname, '../../..');
const mainEntry = path.join(__dirname, 'main.ts');

const TEST_MODEL = 'ovh:Qwen3.5-9B';
const SYNTHETIC_FREELM_KEY = 'synthetic-freellmapi-key-never-real';
const SYNTHETIC_ANTHROPIC_KEY = 'sk-ant-synthetic-never-for-freellmapi';

const GENERIC_VALID_ANALYSIS = JSON.stringify({
  summary: 'Résumé neutre.',
  senderIntent: 'Intention neutre.',
  requests: [],
  keyInformation: [],
  constraints: [],
  pointsRequiringReply: [],
  missingInformation: [],
  toneRecommendation: 'neutre',
});

interface RecordedRequest {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly authorization: string | undefined;
  readonly body: unknown;
}

interface StartedFakeServer {
  readonly server: Server;
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
}

interface RunningApi {
  readonly proc: ChildProcess;
  readonly port: number;
  readonly baseUrl: string;
  stop(): Promise<void>;
}

const activeProcesses: ChildProcess[] = [];
const activeServers: Server[] = [];

function buildCleanEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.JARVIS_INBOX_DRAFT_PILOT;
  delete env.FREELLMAPI_MODEL;
  delete env.FREELLMAPI_API_KEY;
  delete env.FREELLMAPI_BASE_URL;
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_BASE_URL;
  env.HOST = '127.0.0.1';
  env.PORT = '0';
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) {
      delete env[key];
    } else {
      env[key] = value;
    }
  }
  return env;
}

function isDecisionCall(body: unknown): boolean {
  if (typeof body !== 'object' || body === null) return false;
  const messages = (body as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return false;
  return messages.some((m) => (m as { role?: unknown }).role === 'system');
}

async function startFakeFreeLlmServer(
  getDecisionContent: () => string,
): Promise<StartedFakeServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      let body: unknown;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        body = undefined;
      }
      requests.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        body,
      });
      const content = isDecisionCall(body) ? getDecisionContent() : GENERIC_VALID_ANALYSIS;
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Provider': 'fake-local',
        'X-Model': TEST_MODEL,
      });
      res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    });
  });
  activeServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('expected a network address');
  }
  return { server, baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

function stopProcess(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null || proc.killed) {
      resolve();
      return;
    }
    const forceTimer = setTimeout(() => {
      proc.kill('SIGKILL');
    }, 3000);
    proc.once('exit', () => {
      clearTimeout(forceTimer);
      resolve();
    });
    proc.kill('SIGTERM');
  });
}

async function startApiProcess(extraEnv: Record<string, string | undefined>): Promise<RunningApi> {
  const proc = spawn(process.execPath, ['--import', 'tsx', mainEntry], {
    cwd: repoRoot,
    env: buildCleanEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeProcesses.push(proc);

  let stdout = '';
  let stderr = '';

  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`apps/api/src/main.ts n'a pas démarré à temps.\nstderr: ${stderr}`));
    }, 10_000);

    proc.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match !== null) {
        clearTimeout(timer);
        resolve(Number.parseInt(match[1]!, 10));
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(
        new Error(
          `apps/api/src/main.ts s'est arrêté prématurément (code ${code}).\nstdout: ${stdout}\nstderr: ${stderr}`,
        ),
      );
    });
  });

  return {
    proc,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () => stopProcess(proc),
  };
}

async function runApiExpectStartupFailure(
  extraEnv: Record<string, string | undefined>,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const proc = spawn(process.execPath, ['--import', 'tsx', mainEntry], {
    cwd: repoRoot,
    env: buildCleanEnv(extraEnv),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  activeProcesses.push(proc);

  let stdout = '';
  let stderr = '';
  proc.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  proc.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(
        new Error(
          `apps/api/src/main.ts ne s'est pas arrêté en échec.\nstdout: ${stdout}\nstderr: ${stderr}`,
        ),
      );
    }, 10_000);
    proc.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  return { exitCode, stdout, stderr };
}

function rawHttpPost(
  port: number,
  route: string,
  headers: Record<string, string>,
  body: string,
): Promise<{ status: number | undefined; text: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method: 'POST', path: route, headers },
      (res) => {
        let text = '';
        res.on('data', (chunk) => {
          text += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

afterEach(async () => {
  while (activeProcesses.length > 0) {
    const proc = activeProcesses.pop()!;
    await stopProcess(proc);
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

describe('Démarrage réel de apps/api/src/main.ts — pilote brouillon Inbox', () => {
  it('pilote désactivé sans aucune clé : l’API démarre, Inbox fonctionne et /inbox/draft renvoie un 503 contrôlé', async () => {
    const api = await startApiProcess({});

    const mailboxesRes = await fetch(`${api.baseUrl}/inbox/mailboxes`);
    expect(mailboxesRes.status).toBe(200);
    const mailboxesJson = (await mailboxesRes.json()) as { mailboxes: Array<{ id: string }> };
    expect(mailboxesJson.mailboxes.some((m) => m.id === 'fixture')).toBe(true);

    const runRes = await fetch(`${api.baseUrl}/inbox/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mailboxId: 'fixture', maxResults: 1 }),
    });
    expect(runRes.status).toBe(200);

    const draftRes = await fetch(`${api.baseUrl}/inbox/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mailboxId: 'fixture', messageId: 'fictif-01' }),
    });
    expect(draftRes.status).toBe(503);
    expect(await draftRes.json()).toEqual({ error: INBOX_DRAFT_DISABLED_ERROR });

    // Garde loopback préservée même pilote désactivé.
    const foreignHost = await rawHttpPost(
      api.port,
      '/inbox/draft',
      { Host: 'evil.example', 'Content-Type': 'application/json' },
      JSON.stringify({ mailboxId: 'fixture', messageId: 'fictif-01' }),
    );
    expect(foreignHost.status).toBe(403);
  }, 15_000);

  it.each([
    ['FREELLMAPI_MODEL absent', { FREELLMAPI_API_KEY: SYNTHETIC_FREELM_KEY }, /FREELLMAPI_MODEL/],
    [
      'FREELLMAPI_MODEL vide',
      { FREELLMAPI_MODEL: '', FREELLMAPI_API_KEY: SYNTHETIC_FREELM_KEY },
      /FREELLMAPI_MODEL/,
    ],
    [
      'FREELLMAPI_MODEL=auto',
      { FREELLMAPI_MODEL: 'auto', FREELLMAPI_API_KEY: SYNTHETIC_FREELM_KEY },
      /routage automatique/,
    ],
    [
      'FREELLMAPI_MODEL=auto:free',
      { FREELLMAPI_MODEL: 'auto:free', FREELLMAPI_API_KEY: SYNTHETIC_FREELM_KEY },
      /routage automatique/,
    ],
    [
      'FREELLMAPI_MODEL non qualifié',
      { FREELLMAPI_MODEL: 'Qwen3.5-9B', FREELLMAPI_API_KEY: SYNTHETIC_FREELM_KEY },
      /qualifiée/,
    ],
    [
      'FREELLMAPI_API_KEY absente malgré une clé Anthropic synthétique',
      {
        FREELLMAPI_MODEL: TEST_MODEL,
        ANTHROPIC_API_KEY: SYNTHETIC_ANTHROPIC_KEY,
      },
      /FREELLMAPI_API_KEY/,
    ],
  ])(
    'pilote activé avec configuration invalide (%s) : échoue avant d’écouter, sans appel réseau ni fuite de clé',
    async (_label, extraEnv, expectedStderr) => {
      const trap = await startFakeFreeLlmServer(() =>
        JSON.stringify({
          decision: 'ask_clarification',
          questions: ['ne devrait pas être appelé'],
        }),
      );

      const outcome = await runApiExpectStartupFailure({
        JARVIS_INBOX_DRAFT_PILOT: '1',
        FREELLMAPI_BASE_URL: trap.baseUrl,
        ANTHROPIC_BASE_URL: trap.baseUrl,
        ...extraEnv,
      });

      expect(outcome.exitCode).toBe(1);
      expect(outcome.stdout).not.toContain("à l'écoute");
      expect(outcome.stderr).toMatch(expectedStderr);
      expect(outcome.stderr).not.toContain(SYNTHETIC_ANTHROPIC_KEY);
      expect(outcome.stderr).not.toContain(SYNTHETIC_FREELM_KEY);
      expect(trap.requests).toHaveLength(0);
    },
    15_000,
  );

  it('pilote activé avec configuration valide et faux serveur local : 0 appel avant /inbox/draft, modèle et clé FreeLLMAPI exclusifs, mémoire vide incapable de confirmer un rendez-vous', async () => {
    let nextDecision = JSON.stringify({
      decision: 'ask_clarification',
      questions: ['Quelle date souhaitez-vous proposer ?'],
    });
    const fakeFreeLlm = await startFakeFreeLlmServer(() => nextDecision);
    const anthropicTrap = await startFakeFreeLlmServer(() => nextDecision);

    const api = await startApiProcess({
      JARVIS_INBOX_DRAFT_PILOT: '1',
      FREELLMAPI_MODEL: TEST_MODEL,
      FREELLMAPI_API_KEY: SYNTHETIC_FREELM_KEY,
      FREELLMAPI_BASE_URL: fakeFreeLlm.baseUrl,
      // Clé et URL Anthropic synthétiques volontairement présentes pour prouver
      // qu'elles ne sont jamais utilisées par le fournisseur FreeLLMAPI.
      ANTHROPIC_API_KEY: SYNTHETIC_ANTHROPIC_KEY,
      ANTHROPIC_BASE_URL: anthropicTrap.baseUrl,
    });

    // 1. Aucun appel modèle au démarrage.
    expect(fakeFreeLlm.requests).toHaveLength(0);
    expect(anthropicTrap.requests).toHaveLength(0);

    // 2. Aucun appel modèle lors des routes Inbox hors brouillon.
    const mailboxesRes = await fetch(`${api.baseUrl}/inbox/mailboxes`);
    expect(mailboxesRes.status).toBe(200);
    const runsRes = await fetch(`${api.baseUrl}/inbox/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mailboxId: 'fixture', maxResults: 2 }),
    });
    expect(runsRes.status).toBe(200);
    expect(fakeFreeLlm.requests).toHaveLength(0);
    expect(anthropicTrap.requests).toHaveLength(0);

    // 3. Demande explicite de brouillon : déclenche analyse + planification
    //    avec le modèle qualifié explicite et la clé FreeLLMAPI exclusive.
    const draftRes = await fetch(`${api.baseUrl}/inbox/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mailboxId: 'fixture', messageId: 'fictif-01' }),
    });
    expect(draftRes.status).toBe(200);
    expect(await draftRes.json()).toEqual({
      status: 'needs_clarification',
      mailboxId: 'fixture',
      messageId: 'fictif-01',
      questions: ['Quelle date souhaitez-vous proposer ?'],
    });

    expect(fakeFreeLlm.requests).toHaveLength(2);
    expect(anthropicTrap.requests).toHaveLength(0);
    for (const req of fakeFreeLlm.requests) {
      expect(req.url).toBe('/v1/chat/completions');
      expect(req.authorization).toBe(`Bearer ${SYNTHETIC_FREELM_KEY}`);
      expect(req.authorization).not.toContain(SYNTHETIC_ANTHROPIC_KEY);
      expect((req.body as { model: string }).model).toBe(TEST_MODEL);
    }

    // 4. Limite documentée : au démarrage normal, la mémoire est vide ;
    //    sélectionner `confirmation_rdv` échoue faute de faits confirmés.
    nextDecision = JSON.stringify({
      decision: 'select_template',
      templateId: 'confirmation_rdv',
    });
    const rdvRes = await fetch(`${api.baseUrl}/inbox/draft`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mailboxId: 'fixture', messageId: 'fictif-06' }),
    });
    expect(rdvRes.status).toBe(502);
    expect(await rdvRes.json()).toMatchObject({
      status: 'error',
      reason: expect.stringContaining('sans fait confirmé qui le permette'),
    });
    expect(anthropicTrap.requests).toHaveLength(0);
  }, 20_000);
});
