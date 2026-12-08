import type { LookupAddress } from 'node:dns';
import { createServer, globalAgent, type RequestListener, type Server } from 'node:http';
import { connect } from 'node:net';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { toolWebFetch } from './web-fetch.js';
import { executeToolStructured, getToolDefinition } from './registry.js';
import { DEFERRED_TOOL_HINTS } from './deferred-tools.js';
import { createFetchHttpFixture } from '../../../../tests/fetch-http-fixture.js';

const network = vi.hoisted(() => ({
  dnsAnswers: new Map<string, string | readonly string[]>(),
  publicAddresses: new Set<string>(),
}));

vi.mock('node:dns', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:dns')>();
  const lookup = (
    hostname: string,
    options: object,
    callback: (error: NodeJS.ErrnoException | null, addresses: LookupAddress[]) => void,
  ): void => {
    const answer = network.dnsAnswers.get(hostname);
    if (answer === undefined) {
      actual.lookup(hostname, { ...options, all: true }, callback);
      return;
    }
    const entries = (Array.isArray(answer) ? answer : [answer]).map((address) => ({
      address,
      family: address.includes(':') ? 6 : 4,
    }));
    callback(null, entries);
  };
  return { ...actual, default: { ...actual, lookup }, lookup };
});

vi.mock('@kodax-ai/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kodax-ai/agent')>();
  return {
    ...actual,
    isPrivateNetworkAddress: (address: string) => (
      !network.publicAddresses.has(address) && actual.isPrivateNetworkAddress(address)
    ),
  };
});

describe('toolWebFetch', () => {
  let server: Server | undefined;
  let baseUrl = '';

  it('advertises the implemented plain-text, redirect and cache contract', () => {
    const description = getToolDefinition('web_fetch')!.description;
    expect(description).toContain('plain text');
    expect(description).toContain('follows redirects');
    expect(description).toContain('does not cache');
    expect(description).not.toContain('markdown');
    expect(DEFERRED_TOOL_HINTS.web_fetch).toContain('plain text');
    expect(DEFERRED_TOOL_HINTS.web_fetch).not.toMatch(/markdown|cached/);
  });

  it('follows redirects and performs a fresh GET on repeated reads', async () => {
    let reads = 0;
    ({ server, url: baseUrl } = await createFetchHttpFixture((request, response) => {
      if (request.url === '/redirect') {
        response.writeHead(302, { location: '/target' });
        response.end();
      } else {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(`<h1>Read ${++reads}</h1><a href="/other">Link</a>`);
      }
    }));
    const ctx = { backups: new Map<string, string>(), executionCwd: process.cwd() };
    const first = await toolWebFetch({ url: `${baseUrl}/redirect` }, ctx);
    const second = await toolWebFetch({ url: `${baseUrl}/redirect` }, ctx);
    expect(first).toContain(`${baseUrl}/target`);
    expect(first).toContain('Read 1');
    expect(second).toContain('Read 2');
    expect(first).not.toContain('[Link](');
    expect(reads).toBe(2);
  });

  afterEach(async () => {
    network.dnsAnswers.clear();
    network.publicAddresses.clear();
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server?.close((error) => (error ? reject(error) : resolve()));
      });
      server = undefined;
      baseUrl = '';
    }
  });

  it('fetches and normalizes html content', async () => {
    ({ server, url: baseUrl } = await createFetchHttpFixture((_, response) => {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<html><head><title>Spec</title></head><body><main><h1>Hello</h1><p>Wave B retrieval body.</p></main></body></html>');
    }));

    const result = await toolWebFetch({
      url: `${baseUrl}/spec`,
    }, {
      backups: new Map(),
      executionCwd: process.cwd(),
    });

    expect(result).toContain('Retrieval result for web_fetch');
    expect(result).toContain('Spec');
    expect(result).toContain('Wave B retrieval body.');
  });

  it('preserves leading and trailing whitespace in non-HTML response bodies', async () => {
    ({ server, url: baseUrl } = await createFetchHttpFixture((_, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('  leading\nmiddle\ntrailing  ');
    }));

    const result = await toolWebFetch({ url: `${baseUrl}/plain` }, {
      backups: new Map(),
      executionCwd: process.cwd(),
    });

    expect(result).toContain('Content:\n  leading\nmiddle\ntrailing  \n\nArtifacts:');
  });

  it('projects the fetched text as source evidence beside the retrieval display', async () => {
    const body = '  leading\n{"not":"parsed"}\ntrailing  ';
    ({ server, url: baseUrl } = await createFetchHttpFixture((_, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(body);
    }));
    const recordToolResultProjection = vi.fn();

    const result = await toolWebFetch({ url: `${baseUrl}/plain` }, {
      backups: new Map(), executionCwd: process.cwd(),
      toolCallId: 'fetch-call', recordToolResultProjection,
    });

    expect(recordToolResultProjection).toHaveBeenCalledWith('fetch-call',
      { content: result, sourceContent: body });
  });

  it('uses provider-backed fetch when requested', async () => {
    const result = await toolWebFetch({
      provider_id: 'provider-1',
      capability_id: 'resource-1',
    }, {
      backups: new Map(),
      executionCwd: process.cwd(),
      extensionRuntime: {
        readCapability: async () => ({
          kind: 'resource',
          content: 'provider body',
          metadata: { freshness: 'unknown' },
        }),
      } as never,
    });

    expect(result).toContain('Provider: provider-1');
    expect(result).toContain('provider body');
  });

  it('marks a response incomplete when the network acquisition safety limit is reached', async () => {
    ({ server, url: baseUrl } = await createFetchHttpFixture((_, response) => {
      response.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`first\n${'x'.repeat(512 * 1024)}\nlast-after-limit`);
    }));

    const result = await toolWebFetch({ url: `${baseUrl}/large` }, {
      backups: new Map(),
      executionCwd: process.cwd(),
    });

    expect(result).toContain('SOURCE_INCOMPLETE');
    expect(result).toContain('- truncated: true');
    expect(result).not.toContain('last-after-limit');
  });

  async function listenLocal(handler: RequestListener): Promise<string> {
    server = createServer(handler);
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing local HTTP fixture address');
    return `http://127.0.0.1:${address.port}`;
  }

  const ctx = () => ({ backups: new Map<string, string>(), executionCwd: process.cwd() });

  it.each([
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[::ffff:169.254.169.254]/',
    'http://100.100.100.200/latest/meta-data/',
  ])('refuses the cloud metadata target %s before connecting', async (url) => {
    const result = await toolWebFetch({ url }, ctx());
    expect(result).toMatch(/^\[Tool Error\] web_fetch: .*cloud metadata/);
  });

  it('refuses a hostname that resolves to cloud metadata', async () => {
    network.dnsAnswers.set('metadata.example.test', '169.254.169.254');
    const result = await toolWebFetch({ url: 'http://metadata.example.test/' }, ctx());
    expect(result).toMatch(/^\[Tool Error\] web_fetch: .*cloud metadata/);
  });

  it('refuses a redirect into cloud metadata', async () => {
    const base = await listenLocal((_, response) => {
      response.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' });
      response.end();
    });
    const result = await toolWebFetch({ url: `${base}/start` }, ctx());
    expect(result).toMatch(/^\[Tool Error\] web_fetch: .*cloud metadata/);
  });

  it.each([
    ['an address literal', 'http://10.0.0.5/admin', undefined],
    ['a hostname', 'http://intranet.example.test/admin', '10.0.0.5'],
  ])('refuses a redirect from a public site into the private network through %s', async (_, location, answer) => {
    if (answer) network.dnsAnswers.set('intranet.example.test', answer);
    network.publicAddresses.add('127.0.0.1');
    const base = await listenLocal((_request, response) => {
      response.writeHead(302, { location });
      response.end();
    });
    const result = await toolWebFetch({ url: `${base}/start` }, ctx());
    expect(result).toMatch(/^\[Tool Error\] web_fetch: .*private network/);
  });

  it('refuses a public redirect into a private host whose keep-alive socket is still pooled', async () => {
    let intranetReads = 0;
    const intranet = createServer((_, response) => {
      intranetReads += 1;
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('intranet body');
    });
    await new Promise<void>(resolve => intranet.listen(0, '127.0.0.2', resolve));
    try {
      const address = intranet.address();
      if (!address || typeof address === 'string') throw new Error('Missing intranet fixture address');
      network.dnsAnswers.set('pooled.example.test', '127.0.0.2');
      const intranetUrl = `http://pooled.example.test:${address.port}/admin`;
      expect(await toolWebFetch({ url: intranetUrl }, ctx())).toContain('intranet body');
      network.publicAddresses.add('127.0.0.1');
      const base = await listenLocal((_request, response) => {
        response.writeHead(302, { location: intranetUrl });
        response.end();
      });
      const result = await toolWebFetch({ url: `${base}/start` }, ctx());
      expect(result).toMatch(/^\[Tool Error\] web_fetch: .*private network/);
      expect(intranetReads).toBe(1);
    } finally {
      await new Promise<void>(resolve => intranet.close(() => resolve()));
    }
  });

  describe('behind an environment proxy', () => {
    // An environment proxy connects every request to the proxy without calling lookup().
    async function routeThroughProxy(handler: RequestListener): Promise<void> {
      const proxyPort = Number(new URL(await listenLocal(handler)).port);
      vi.spyOn(globalAgent, 'createConnection').mockImplementation(() => connect(proxyPort, '127.0.0.1'));
    }

    afterEach(() => {
      vi.restoreAllMocks();
      globalAgent.destroy();
    });

    it('treats a hop whose address the proxy hid as public', async () => {
      await routeThroughProxy((_request, response) => {
        response.writeHead(302, { location: 'http://10.0.0.5/admin' });
        response.end();
      });
      const result = await toolWebFetch({ url: 'http://proxied-public.example.test/start' }, ctx());
      expect(result).toMatch(/^\[Tool Error\] web_fetch: .*private network/);
    });

    it('follows redirects between hostnames the proxy resolves', async () => {
      await routeThroughProxy((request, response) => {
        if (request.url === '/start') {
          response.writeHead(302, { location: 'http://proxied-next.example.test/page' });
          response.end();
          return;
        }
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('proxied body');
      });
      const result = await toolWebFetch({ url: 'http://proxied-first.example.test/start' }, ctx());
      expect(result).toContain('proxied body');
      expect(result).toContain('http://proxied-next.example.test/page');
    });

    it('allows public hostnames through a local proxy when allowPrivateNetwork is false, while still refusing literal private IPs and localhost', async () => {
      let proxyHits = 0;
      await routeThroughProxy((_request, response) => {
        proxyHits += 1;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end(`proxied ok ${proxyHits}`);
      });
      const restrictedCtx = { ...ctx(), allowPrivateNetwork: false };

      const first = await toolWebFetch({ url: 'http://proxied-public.example.test/page' }, restrictedCtx);
      expect(first).toContain('proxied ok 1');
      // Second request may reuse the pooled keep-alive proxy socket and must still succeed.
      const second = await toolWebFetch({ url: 'http://proxied-public.example.test/page' }, restrictedCtx);
      expect(second).toContain('proxied ok 2');

      for (const privateUrl of [
        'http://127.0.0.1:3000/secret',
        'http://[::1]:3000/secret',
        'http://10.0.0.5/secret',
        'http://localhost:3000/secret',
      ]) {
        const refused = await toolWebFetch({ url: privateUrl }, restrictedCtx);
        expect(refused).toMatch(/^\[Tool Error\] web_fetch: .*private network/i);
      }
      expect(proxyHits).toBe(2);
    });
  });

  it('reads a private network target that the user asked for directly', async () => {
    network.dnsAnswers.set('intranet.example.test', '127.0.0.1');
    const base = await listenLocal((_, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('intranet body');
    });
    const port = new URL(base).port;
    const result = await toolWebFetch({ url: `http://intranet.example.test:${port}/page` }, ctx());
    expect(result).toContain('intranet body');
    expect(result).toContain(`http://intranet.example.test:${port}/page`);
  });

  describe('credential-bearing URL rejection (FEATURE_337 K05)', () => {
    it.each([
      ['user and password on loopback', (port: string) => `http://alice:s3cr3t@127.0.0.1:${port}/secret`, 's3cr3t'],
      ['token-only username', (_port: string) => 'https://tok_live_999@example.test/data', 'tok_live_999'],
      ['password-only credentials', (port: string) => `http://:onlypass@127.0.0.1:${port}/secret`, 'onlypass'],
    ])('refuses initial URL with %s before connecting', async (_label, makeUrl, secret) => {
      let hits = 0;
      const base = await listenLocal((_, response) => {
        hits += 1;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('should not be reached');
      });
      const port = new URL(base).port;
      const result = await toolWebFetch({ url: makeUrl(port) }, ctx());
      expect(result).toMatch(/^\[Tool Error\] web_fetch: .*credential/i);
      expect(result).not.toContain(secret);
      expect(hits).toBe(0);
    });

    it('refuses a redirect target carrying embedded credentials before following it', async () => {
      let targetHits = 0;
      const base = await listenLocal((request, response) => {
        if (request.url === '/start') {
          const port = new URL(base).port;
          response.writeHead(302, { location: `http://bob:redirSecret@127.0.0.1:${port}/target` });
          response.end();
          return;
        }
        targetHits += 1;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('secret target');
      });
      const result = await toolWebFetch({ url: `${base}/start` }, ctx());
      expect(result).toMatch(/^\[Tool Error\] web_fetch: .*credential/i);
      expect(result).not.toContain('redirSecret');
      expect(targetHits).toBe(0);
    });
  });

  describe('allowPrivateNetwork policy (FEATURE_337 K05)', () => {
    it.each([undefined, true])('allows direct loopback fetch when allowPrivateNetwork=%s', async (allowPrivateNetwork) => {
      const base = await listenLocal((_, response) => {
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('local ok');
      });
      const result = await toolWebFetch(
        { url: `${base}/ok` },
        allowPrivateNetwork === undefined ? ctx() : { ...ctx(), allowPrivateNetwork },
      );
      expect(result).toContain('local ok');
    });

    it.each([
      'http://127.0.0.1:8080/secret',
      'http://[::1]:8080/secret',
      'http://10.0.0.5/secret',
      'http://100.64.0.1/secret',
      'http://localhost:8080/secret',
    ])('refuses hop-0 private literal or loopback target %s when allowPrivateNetwork is false', async (url) => {
      const result = await toolWebFetch({ url }, { ...ctx(), allowPrivateNetwork: false });
      expect(result).toMatch(/^\[Tool Error\] web_fetch: .*private network/i);
    });

    it('refuses hop-0 hostname resolving to private network (including mixed DNS results) when allowPrivateNetwork is false', async () => {
      let hits = 0;
      const base = await listenLocal((_, response) => {
        hits += 1;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('private dns target');
      });
      const port = new URL(base).port;
      network.dnsAnswers.set('private-only.example.test', '127.0.0.1');
      network.dnsAnswers.set('mixed.example.test', ['93.184.216.34', '127.0.0.1']);

      const privateOnly = await toolWebFetch(
        { url: `http://private-only.example.test:${port}/data` },
        { ...ctx(), allowPrivateNetwork: false },
      );
      expect(privateOnly).toMatch(/^\[Tool Error\] web_fetch: .*private network/i);

      const mixed = await toolWebFetch(
        { url: `http://mixed.example.test:${port}/data` },
        { ...ctx(), allowPrivateNetwork: false },
      );
      expect(mixed).toMatch(/^\[Tool Error\] web_fetch: .*private network/i);
      expect(hits).toBe(0);
    });

    it('refuses a pooled keep-alive direct socket to a private host when allowPrivateNetwork is false', async () => {
      let hits = 0;
      const base = await listenLocal((_, response) => {
        hits += 1;
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('pooled private');
      });
      const port = new URL(base).port;
      network.dnsAnswers.set('pooled-direct.example.test', '127.0.0.1');
      const targetUrl = `http://pooled-direct.example.test:${port}/item`;

      // Prime the keep-alive pool with a default (allowPrivateNetwork=true) fetch.
      expect(await toolWebFetch({ url: targetUrl }, ctx())).toContain('pooled private');
      expect(hits).toBe(1);

      // A restricted fetch reusing the pooled direct socket must still be refused.
      const refused = await toolWebFetch({ url: targetUrl }, { ...ctx(), allowPrivateNetwork: false });
      expect(refused).toMatch(/^\[Tool Error\] web_fetch: .*private network/i);
      expect(hits).toBe(1);
    });
  });

  it.each([
    ['gzip', gzipSync],
    ['deflate', deflateSync],
    ['br', brotliCompressSync],
  ] as const)('decodes %s response bodies', async (encoding, compress) => {
    const base = await listenLocal((request, response) => {
      expect(request.headers['accept-encoding']).toContain(encoding);
      response.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': encoding });
      response.end(compress(Buffer.from(`compressed ${encoding} body`)));
    });
    const result = await toolWebFetch({ url: `${base}/compressed` }, ctx());
    expect(result).toContain(`compressed ${encoding} body`);
  });

  it('reports non-standard status codes instead of failing', async () => {
    const base = await listenLocal((_, response) => {
      response.writeHead(999, { 'content-type': 'text/plain' });
      response.end('denied by the site');
    });
    const result = await toolWebFetch({ url: `${base}/blocked` }, ctx());
    expect(result).toContain('non-success status 999');
    expect(result).toContain('denied by the site');
  });

  describe('StructuredToolResult metadata (FEATURE_329 E2)', () => {
    it('returns final url, statusCode=200, and isError=false after redirect', async () => {
      ({ server, url: baseUrl } = await createFetchHttpFixture((request, response) => {
        if (request.url === '/go') {
          response.writeHead(302, { location: '/dest' });
          response.end();
          return;
        }
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end('destination ok');
      }));

      const result = await executeToolStructured('web_fetch', { url: `${baseUrl}/go` }, ctx());
      expect(result.content).toContain('destination ok');
      expect(result.isError).toBe(false);
      expect(result.metadata).toEqual({
        url: `${baseUrl}/dest`,
        statusCode: 200,
      });
    });

    it.each([404, 500])('returns isError=true and statusCode=%d on HTTP error responses', async (status) => {
      ({ server, url: baseUrl } = await createFetchHttpFixture((_, response) => {
        response.writeHead(status, { 'content-type': 'text/plain' });
        response.end(`error body ${status}`);
      }));

      const result = await executeToolStructured('web_fetch', { url: `${baseUrl}/err-${status}` }, ctx());
      expect(result.content).toContain(`non-success status ${status}`);
      expect(result.isError).toBe(true);
      expect(result.metadata).toEqual({
        url: `${baseUrl}/err-${status}`,
        statusCode: status,
      });
    });

    it('returns isError=true with url and no statusCode on validation, SSRF refusal, or transport failure', async () => {
      const invalidScheme = await executeToolStructured('web_fetch', { url: 'ftp://example.test/file' }, ctx());
      expect(invalidScheme.content).toMatch(/^\[Tool Error\] web_fetch:/);
      expect(invalidScheme.isError).toBe(true);
      expect(invalidScheme.metadata).toEqual({ url: 'ftp://example.test/file' });

      const ssrf = await executeToolStructured('web_fetch', { url: 'http://169.254.169.254/latest/meta-data/' }, ctx());
      expect(ssrf.content).toMatch(/^\[Tool Error\] web_fetch: .*cloud metadata/);
      expect(ssrf.isError).toBe(true);
      expect(ssrf.metadata).toEqual({ url: 'http://169.254.169.254/latest/meta-data/' });

      ({ server, url: baseUrl } = await createFetchHttpFixture((_, response) => {
        response.socket?.destroy();
      }));
      const failed = await executeToolStructured('web_fetch', { url: `${baseUrl}/reset` }, ctx());
      expect(failed.content).toMatch(/^\[Tool Error\] web_fetch:/);
      expect(failed.isError).toBe(true);
      expect(failed.metadata).toEqual({ url: `${baseUrl}/reset` });
    });
  });
});
