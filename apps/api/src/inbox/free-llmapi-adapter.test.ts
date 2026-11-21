import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FreeLlmApiProvider } from './free-llmapi-adapter.js';

/**
 * Exercises the real FreeLlmApiProvider against a local, in-process fake
 * HTTP server — never the real FreeLLMAPI service. Each test controls the
 * fake server's response shape to prove the adapter's error handling and
 * cancellation behave correctly.
 */
describe('FreeLlmApiProvider', () => {
  let server: Server;
  let baseUrl: string;
  let lastRequestClosedEarly: boolean;
  let lastRequestBody: unknown;

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-token-never-real';
    lastRequestClosedEarly = false;
    lastRequestBody = undefined;
  });

  afterEach(async () => {
    delete process.env.ANTHROPIC_API_KEY;
    if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function startServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<void> {
    server = createServer((req, res) => {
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
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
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

    const provider = new FreeLlmApiProvider({ baseUrl });
    const result = await provider.chat([{ role: 'user', content: 'Rédige une réponse.' }]);

    expect(result.content).toBe('Bonjour, voici le brouillon.');
  });

  it('throws a controlled error when the response body is not valid JSON', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('this is not json');
    });

    const provider = new FreeLlmApiProvider({ baseUrl });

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

    const provider = new FreeLlmApiProvider({ baseUrl });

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

    const provider = new FreeLlmApiProvider({ baseUrl, timeoutMs: 100 });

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

    const provider = new FreeLlmApiProvider({ baseUrl, timeoutMs: 100 });

    await expect(provider.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(
      'FreeLLMAPI request timed out after 100ms',
    );

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lastRequestClosedEarly).toBe(true);
  });

  it('sends "auto" by default when no model is specified', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });

    const provider = new FreeLlmApiProvider({ baseUrl });
    await provider.chat([{ role: 'user', content: 'x' }]);

    expect((lastRequestBody as { model: string }).model).toBe('auto');
  });

  it('sends the explicit model instead of "auto" when configured', async () => {
    await startServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }));
    });

    const provider = new FreeLlmApiProvider({ baseUrl, model: 'ovh:Qwen3.5-9B' });
    await provider.chat([{ role: 'user', content: 'x' }]);

    expect((lastRequestBody as { model: string }).model).toBe('ovh:Qwen3.5-9B');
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
      model: 'ovh:Qwen3.5-9B',
      onRouting: (info) => routingCalls.push(info),
    });
    await provider.chat([{ role: 'user', content: 'x' }]);

    expect(routingCalls).toEqual([{ provider: 'ovh', model: 'Qwen3.5-9B' }]);
  });
});
