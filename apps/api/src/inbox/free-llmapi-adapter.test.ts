import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  assertExplicitFreeLlmModel,
  DEFAULT_FREELLMAPI_BASE_URL,
  FreeLlmApiProvider,
  resolveInboxDraftPilotConfig,
} from './free-llmapi-adapter.js';

const TEST_MODEL = 'ovh:Qwen3.5-9B';

/**
 * Exercises the real FreeLlmApiProvider against a local, in-process fake
 * HTTP server — never the real FreeLLMAPI service. Each test controls the
 * fake server's response shape to prove the adapter's error handling,
 * cancellation, explicit model requirement, and credential/URL isolation.
 */
describe('FreeLlmApiProvider', () => {
  let server: Server | undefined;
  let trapServer: Server | undefined;
  let baseUrl: string;
  let lastRequestClosedEarly: boolean;
  let lastRequestBody: unknown;
  let lastAuthHeader: string | undefined;
  let requestCount: number;

  beforeEach(() => {
    process.env.FREELLMAPI_API_KEY = 'test-token-never-real';
    delete process.env.FREELLMAPI_BASE_URL;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    lastRequestClosedEarly = false;
    lastRequestBody = undefined;
    lastAuthHeader = undefined;
    requestCount = 0;
  });

  afterEach(async () => {
    delete process.env.FREELLMAPI_API_KEY;
    delete process.env.FREELLMAPI_BASE_URL;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    if (server) {
      const toClose = server;
      server = undefined;
      await new Promise<void>((resolve) => toClose.close(() => resolve()));
    }
    if (trapServer) {
      const toClose = trapServer;
      trapServer = undefined;
      await new Promise<void>((resolve) => toClose.close(() => resolve()));
    }
  });

  async function startServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<void> {
    server = createServer((req, res) => {
      requestCount += 1;
      lastAuthHeader = req.headers.authorization;
      res.on('close', () => {
        if (!res.writableEnded) {
          lastRequestClosedEarly = true;
        }
      });
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        try {
          lastRequestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        } catch {
          lastRequestBody = undefined;
        }
        handler(req, res);
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('expected a network address');
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }

  it('returns the assistant content for a valid response', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({ choices: [{ message: { content: 'Bonjour, voici le brouillon.' } }] }),
      );
    });

    const provider = new FreeLlmApiProvider({ baseUrl, model: TEST_MODEL });
    const result = await provider.chat([{ role: 'user', content: 'Rédige une réponse.' }]);

    expect(result.content).toBe('Bonjour, voici le brouillon.');
  });

  it('throws a controlled error when the response body is not valid JSON', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('this is not json');
    });

    const provider = new FreeLlmApiProvider({ baseUrl, model: TEST_MODEL });

    await expect(provider.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(
      'FreeLLMAPI returned a response that was not valid JSON',
    );
  });

  it('never leaks the raw body of a remote HTTP error, even one containing a secret', async () => {
    const fakeSecret = 'sk-FAKESECRET-this-must-never-surface-1234567890';
    await startServer((_req, res) => {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(`internal error, leaked token=${fakeSecret}`);
    });

    const provider = new FreeLlmApiProvider({ baseUrl, model: TEST_MODEL });

    let caught: unknown;
    try {
      await provider.chat([{ role: 'user', content: 'x' }]);
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).not.toContain(fakeSecret);
    expect(message).toBe('FreeLLMAPI request failed with status 500');
  });

  it('cancels the request and throws a controlled timeout error when blocked before headers', async () => {
    await startServer((_req, _res) => {
      // Deliberately never call writeHead/end: simulates a server that
      // accepts the connection but never answers.
    });

    const provider = new FreeLlmApiProvider({ baseUrl, model: TEST_MODEL, timeoutMs: 100 });

    await expect(provider.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(
      'FreeLLMAPI request timed out after 100ms',
    );

    // Give the server's socket-close event a tick to fire after the client aborts.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lastRequestClosedEarly).toBe(true);
  });

  it('cancels the request and throws a controlled timeout error when blocked mid-body', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"choices":[{"message":{"content":"partial and never finishes');
      // Deliberately never call res.end(): simulates a response that starts
      // streaming its body, then stalls.
    });

    const provider = new FreeLlmApiProvider({ baseUrl, model: TEST_MODEL, timeoutMs: 100 });

    await expect(provider.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(
      'FreeLLMAPI request timed out after 100ms',
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lastRequestClosedEarly).toBe(true);
  });

  it.each([
    ['absent (undefined)', undefined],
    ['vide', ''],
    ['espaces seuls', '   '],
    ['auto', 'auto'],
    ['AUTO majuscules', 'AUTO'],
    ['auto:free', 'auto:free'],
    ['Auto:fast', 'Auto:fast'],
    ['non qualifié', 'Qwen3.5-9B'],
    ['plateforme vide', ':Qwen3.5-9B'],
    ['modèle vide', 'ovh:'],
    ['espace parasite', 'ovh:Qwen3.5-9B '],
  ])('refuse un modèle invalide (%s) avant tout appel réseau', async (_label, invalidModel) => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });

    expect(
      () => new FreeLlmApiProvider({ baseUrl, model: invalidModel as unknown as string }),
    ).toThrow(/FREELLMAPI_MODEL/);
    expect(requestCount).toBe(0);
  });

  it('sends the explicit qualified model when configured', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });

    const provider = new FreeLlmApiProvider({ baseUrl, model: TEST_MODEL });
    await provider.chat([{ role: 'user', content: 'x' }]);

    expect((lastRequestBody as { model: string }).model).toBe(TEST_MODEL);
  });

  it('refuse de démarrer sans FREELLMAPI_API_KEY, même si une clé Anthropic synthétique est définie', () => {
    delete process.env.FREELLMAPI_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-synthetic-never-for-freellmapi';

    expect(
      () => new FreeLlmApiProvider({ baseUrl: 'http://127.0.0.1:1', model: TEST_MODEL }),
    ).toThrow(/FREELLMAPI_API_KEY/);
  });

  it('envoie exclusivement FREELLMAPI_API_KEY et FREELLMAPI_BASE_URL, jamais ANTHROPIC_*', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });

    let trapHits = 0;
    trapServer = createServer((_req, res) => {
      trapHits += 1;
      res.writeHead(500);
      res.end();
    });
    await new Promise<void>((resolve) => trapServer!.listen(0, '127.0.0.1', resolve));
    const trapAddress = trapServer.address();
    if (trapAddress === null || typeof trapAddress === 'string') {
      throw new Error('expected a trap network address');
    }

    process.env.FREELLMAPI_API_KEY = 'synthetic-freellmapi-key';
    process.env.FREELLMAPI_BASE_URL = baseUrl;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-synthetic-never-for-freellmapi';
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${trapAddress.port}`;

    const provider = new FreeLlmApiProvider({ model: TEST_MODEL });
    await provider.chat([{ role: 'user', content: 'x' }]);

    expect(requestCount).toBe(1);
    expect(trapHits).toBe(0);
    expect(lastAuthHeader).toBe('Bearer synthetic-freellmapi-key');
  });

  it('reports the provider/model actually used, read from response headers, never from the body', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'X-Provider': 'ovh',
        'X-Model': 'Qwen3.5-9B',
      });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });

    const routingCalls: unknown[] = [];
    const provider = new FreeLlmApiProvider({
      baseUrl,
      model: TEST_MODEL,
      onRouting: (info) => routingCalls.push(info),
    });
    await provider.chat([{ role: 'user', content: 'x' }]);

    expect(routingCalls).toEqual([{ provider: 'ovh', model: 'Qwen3.5-9B' }]);
  });
});

describe('resolveInboxDraftPilotConfig', () => {
  it.each([undefined, '', '0', 'true', 'yes', ' 1 '])(
    'reste désactivé quand JARVIS_INBOX_DRAFT_PILOT vaut %s, sans exiger de clé ni de modèle',
    (flag) => {
      const env: NodeJS.ProcessEnv = flag === undefined ? {} : { JARVIS_INBOX_DRAFT_PILOT: flag };
      expect(resolveInboxDraftPilotConfig(env)).toEqual({ enabled: false });
    },
  );

  it('refuse une activation sans modèle ou avec routage auto', () => {
    expect(() =>
      resolveInboxDraftPilotConfig({
        JARVIS_INBOX_DRAFT_PILOT: '1',
        FREELLMAPI_API_KEY: 'synthetic-key',
      }),
    ).toThrow(/FREELLMAPI_MODEL/);
    expect(() =>
      resolveInboxDraftPilotConfig({
        JARVIS_INBOX_DRAFT_PILOT: '1',
        FREELLMAPI_MODEL: 'auto',
        FREELLMAPI_API_KEY: 'synthetic-key',
      }),
    ).toThrow(/routage automatique/);
    expect(() =>
      resolveInboxDraftPilotConfig({
        JARVIS_INBOX_DRAFT_PILOT: '1',
        FREELLMAPI_MODEL: 'auto:free',
        FREELLMAPI_API_KEY: 'synthetic-key',
      }),
    ).toThrow(/routage automatique/);
  });

  it('refuse une activation sans FREELLMAPI_API_KEY même avec ANTHROPIC_API_KEY', () => {
    expect(() =>
      resolveInboxDraftPilotConfig({
        JARVIS_INBOX_DRAFT_PILOT: '1',
        FREELLMAPI_MODEL: TEST_MODEL,
        ANTHROPIC_API_KEY: 'sk-ant-synthetic-never-for-freellmapi',
      }),
    ).toThrow(/FREELLMAPI_API_KEY/);
  });

  it('refuse une FREELLMAPI_BASE_URL malformée ou non HTTP(S)', () => {
    expect(() =>
      resolveInboxDraftPilotConfig({
        JARVIS_INBOX_DRAFT_PILOT: '1',
        FREELLMAPI_MODEL: TEST_MODEL,
        FREELLMAPI_API_KEY: 'synthetic-key',
        FREELLMAPI_BASE_URL: 'not-a-url',
      }),
    ).toThrow(/FREELLMAPI_BASE_URL/);
    expect(() =>
      resolveInboxDraftPilotConfig({
        JARVIS_INBOX_DRAFT_PILOT: '1',
        FREELLMAPI_MODEL: TEST_MODEL,
        FREELLMAPI_API_KEY: 'synthetic-key',
        FREELLMAPI_BASE_URL: 'ftp://127.0.0.1:3001',
      }),
    ).toThrow(/http:\/\/ et https:\/\//);
  });

  it('accepte une configuration explicite complète et ignore ANTHROPIC_BASE_URL', () => {
    expect(
      resolveInboxDraftPilotConfig({
        JARVIS_INBOX_DRAFT_PILOT: '1',
        FREELLMAPI_MODEL: TEST_MODEL,
        FREELLMAPI_API_KEY: 'synthetic-freellmapi-key',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999',
      }),
    ).toEqual({
      enabled: true,
      model: TEST_MODEL,
      apiKey: 'synthetic-freellmapi-key',
      baseUrl: DEFAULT_FREELLMAPI_BASE_URL,
    });
    expect(assertExplicitFreeLlmModel('openrouter:qwen/qwen3:free')).toBe(
      'openrouter:qwen/qwen3:free',
    );
  });
});
