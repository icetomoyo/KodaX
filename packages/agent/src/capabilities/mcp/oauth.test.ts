import { describe, expect, it, beforeEach, vi, afterEach } from 'vitest';
import { execFile } from 'child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { promisify } from 'util';
import path from 'path';
import os from 'os';
import type { OAuthConfig, OAuthToken } from './oauth.js';
import {
  buildAuthorizationUrl,
  exchangeCodeForToken,
  generatePKCE,
  isTokenExpired,
  loadToken,
  refreshToken,
  protectMcpCredentialDirectories,
  saveToken,
} from './oauth.js';
import { saveClientInfo } from './oauth-login.js';

describe('OAuth', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-oauth-test-'));
    vi.stubEnv('KODAX_HOME', path.join(tempDir, '.kodax'));
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (path.dirname(path.resolve(tempDir)) !== path.resolve(os.tmpdir())
      || !path.basename(tempDir).startsWith('kodax-oauth-test-')) throw new Error('Unsafe OAuth fixture cleanup');
    await rm(tempDir, { recursive: true, force: true });
  });

  describe('generatePKCE', () => {
    it('returns valid verifier and challenge', () => {
      const { verifier, challenge } = generatePKCE();
      expect(verifier).toBeDefined();
      expect(challenge).toBeDefined();
      expect(typeof verifier).toBe('string');
      expect(typeof challenge).toBe('string');
      expect(verifier.length).toBeGreaterThan(0);
      expect(challenge.length).toBeGreaterThan(0);
    });

    it('generates different values on each call', () => {
      const result1 = generatePKCE();
      const result2 = generatePKCE();
      expect(result1.verifier).not.toBe(result2.verifier);
      expect(result1.challenge).not.toBe(result2.challenge);
    });
  });

  describe('isTokenExpired', () => {
    it('returns false for fresh token without expiration', () => {
      const token: OAuthToken = {
        accessToken: 'token123',
      };
      expect(isTokenExpired(token)).toBe(false);
    });

    it('returns false for token that expires in future', () => {
      const token: OAuthToken = {
        accessToken: 'token123',
        expiresAt: Date.now() + 3600000,
      };
      expect(isTokenExpired(token)).toBe(false);
    });

    it('returns true for expired token', () => {
      const token: OAuthToken = {
        accessToken: 'token123',
        expiresAt: Date.now() - 1000,
      };
      expect(isTokenExpired(token)).toBe(true);
    });

    it('uses 60s buffer before expiration', () => {
      const token: OAuthToken = {
        accessToken: 'token123',
        expiresAt: Date.now() + 30000, // 30s in future
      };
      expect(isTokenExpired(token)).toBe(true);
    });
  });

  describe('buildAuthorizationUrl', () => {
    it('includes all required parameters', () => {
      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
      };
      const pkce = { challenge: 'challenge123' };
      const redirectUri = 'http://localhost:8000/callback';
      const state = 'state123';

      const url = buildAuthorizationUrl(config, pkce, redirectUri, state);

      expect(url).toContain('https://example.com/auth?');
      expect(url).toContain('response_type=code');
      expect(url).toContain('client_id=client-123');
      expect(url).toContain('redirect_uri=http%3A%2F%2Flocalhost%3A8000%2Fcallback');
      expect(url).toContain('state=state123');
      expect(url).toContain('code_challenge=challenge123');
      expect(url).toContain('code_challenge_method=S256');
    });

    it('includes scopes when provided', () => {
      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
        scopes: ['read:data', 'write:data'],
      };
      const pkce = { challenge: 'challenge123' };
      const redirectUri = 'http://localhost:8000/callback';
      const state = 'state123';

      const url = buildAuthorizationUrl(config, pkce, redirectUri, state);

      expect(url).toContain('scope=read%3Adata+write%3Adata');
    });

    it('does not include scopes when empty', () => {
      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
        scopes: [],
      };
      const pkce = { challenge: 'challenge123' };
      const redirectUri = 'http://localhost:8000/callback';
      const state = 'state123';

      const url = buildAuthorizationUrl(config, pkce, redirectUri, state);

      expect(url).not.toContain('scope=');
    });
  });

  describe('saveToken and loadToken', () => {
    it('saves token to disk', async () => {
      const token: OAuthToken = {
        accessToken: 'access123',
        refreshToken: 'refresh123',
        expiresAt: Date.now() + 3600000,
        tokenType: 'Bearer',
        scope: 'read write',
      };

      await saveToken('test-server', token);

      const tokenPath = path.join(tempDir, '.kodax', 'mcp-tokens', 'test-server.json');
      const content = await readFile(tokenPath, 'utf-8');
      const loaded = JSON.parse(content) as OAuthToken;

      expect(loaded.accessToken).toBe('access123');
      expect(loaded.refreshToken).toBe('refresh123');
      expect(loaded.tokenType).toBe('Bearer');
    });

    it('loads token from disk', async () => {
      const token: OAuthToken = {
        accessToken: 'access123',
        refreshToken: 'refresh123',
        expiresAt: Date.now() + 3600000,
        tokenType: 'Bearer',
        scope: 'read write',
      };

      await saveToken('test-server-load-test', token);
      const loaded = await loadToken('test-server-load-test');

      expect(loaded).toEqual(token);
    });

    it('returns null when token file does not exist', async () => {
      const loaded = await loadToken('nonexistent-server-abc123');
      expect(loaded).toBeNull();
    });
  });

  describe.runIf(process.platform === 'win32')('Windows credential directories', () => {
    const systemDirectory = path.join(process.env.SystemRoot ?? 'C:\Windows', 'System32');
    const run = promisify(execFile);
    async function ownerSids(): Promise<string[]> {
      const { stdout } = await run(path.join(systemDirectory, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
      const sid = stdout.match(/"(S-[0-9-]+)"/)?.[1];
      if (sid === undefined) throw new Error(`whoami printed no SID: ${stdout}`);
      return [sid, 'S-1-5-18'].sort();
    }
    async function acl(target: string): Promise<{ readonly protected: boolean; readonly sids: string[] }> {
      // Windows PowerShell may inherit PowerShell 7's module search path.
      const script = [
        "$ErrorActionPreference='Stop'",
        '$target=$env:KODAX_ACL_TARGET',
        '$acl=if([IO.Directory]::Exists($target)){[IO.Directory]::GetAccessControl($target)}else{[IO.File]::GetAccessControl($target)}',
        '$rules=$acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])',
        '[pscustomobject]@{p=$acl.AreAccessRulesProtected;s=@($rules|ForEach-Object{$_.IdentityReference.Value})}|ConvertTo-Json -Compress',
      ].join(';');
      const { stdout } = await run(path.join(systemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
        { windowsHide: true, env: { ...process.env, KODAX_ACL_TARGET: target } });
      const parsed = JSON.parse(stdout) as { readonly p: boolean; readonly s: string[] };
      return { protected: parsed.p, sids: [...new Set(parsed.s)].sort() };
    }

    it('grants only this user and SYSTEM on saved tokens and client secrets', async () => {
      await saveToken('server', { accessToken: 'secret' });
      await saveClientInfo('server', { clientId: 'client', clientSecret: 'secret' });
      const owner = await ownerSids();
      for (const directory of ['mcp-tokens', 'mcp-clients']) {
        const root = path.join(tempDir, '.kodax', directory);
        expect(await acl(root)).toEqual({ protected: true, sids: owner });
        expect((await acl(path.join(root, 'server.json'))).sids).toEqual(owner);
      }
    }, 30_000);

    it('restricts directories an older version left with inherited permissions', async () => {
      const root = path.join(tempDir, '.kodax', 'mcp-tokens');
      await mkdir(root, { recursive: true });
      await writeFile(path.join(root, 'server.json'), '{"accessToken":"secret"}');
      expect((await acl(root)).protected).toBe(false);
      await protectMcpCredentialDirectories(path.join(tempDir, '.kodax'));
      const owner = await ownerSids();
      expect(await acl(root)).toEqual({ protected: true, sids: owner });
      expect((await acl(path.join(root, 'server.json'))).sids).toEqual(owner);
    }, 30_000);
  });

  describe('exchangeCodeForToken', () => {
    it('exchanges authorization code for token', async () => {
      const mockResponse = {
        access_token: 'access123',
        refresh_token: 'refresh123',
        expires_in: 3600,
        token_type: 'Bearer',
        scope: 'read write',
      };

      global.fetch = vi.fn(async () =>
        new Response(JSON.stringify(mockResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
      };

      const token = await exchangeCodeForToken(
        config,
        'auth-code-123',
        'verifier123',
        'http://localhost:8000/callback',
      );

      expect(token.accessToken).toBe('access123');
      expect(token.refreshToken).toBe('refresh123');
      expect(token.tokenType).toBe('Bearer');
      expect(token.expiresAt).toBeDefined();

      const callArgs = (global.fetch as any).mock.calls[0];
      expect(callArgs[0]).toBe('https://example.com/token');
      expect(callArgs[1].method).toBe('POST');
    });

    it('throws error when token exchange fails', async () => {
      global.fetch = vi.fn(async () =>
        new Response('Invalid request', {
          status: 400,
        }),
      );

      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
      };

      await expect(
        exchangeCodeForToken(config, 'bad-code', 'verifier123', 'http://localhost:8000/callback'),
      ).rejects.toThrow('OAuth token exchange failed');
    });

    it('throws error when no access_token in response', async () => {
      global.fetch = vi.fn(async () =>
        new Response(JSON.stringify({ refresh_token: 'refresh123' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
      };

      await expect(
        exchangeCodeForToken(config, 'code', 'verifier', 'http://localhost:8000/callback'),
      ).rejects.toThrow('No access_token');
    });
  });

  describe('refreshToken', () => {
    it('refreshes an expired token', async () => {
      const mockResponse = {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expires_in: 3600,
        token_type: 'Bearer',
      };

      global.fetch = vi.fn(async () =>
        new Response(JSON.stringify(mockResponse), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );

      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
      };

      const oldToken: OAuthToken = {
        accessToken: 'old-access',
        refreshToken: 'old-refresh',
        expiresAt: Date.now() - 1000,
      };

      const newToken = await refreshToken(config, oldToken);

      expect(newToken.accessToken).toBe('new-access-token');
      expect(newToken.refreshToken).toBe('new-refresh-token');

      const callArgs = (global.fetch as any).mock.calls[0];
      expect(callArgs[0]).toBe('https://example.com/token');
      expect(callArgs[1].body).toContain('grant_type=refresh_token');
    });

    it('throws error when no refresh token available', async () => {
      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
      };

      const token: OAuthToken = {
        accessToken: 'access123',
      };

      await expect(refreshToken(config, token)).rejects.toThrow('No refresh token available');
    });

    it('throws error when refresh fails', async () => {
      global.fetch = vi.fn(async () =>
        new Response('Invalid refresh token', {
          status: 401,
        }),
      );

      const config: OAuthConfig = {
        type: 'oauth2',
        clientId: 'client-123',
        authorizationUrl: 'https://example.com/auth',
        tokenUrl: 'https://example.com/token',
      };

      const token: OAuthToken = {
        accessToken: 'access123',
        refreshToken: 'bad-refresh',
      };

      await expect(refreshToken(config, token)).rejects.toThrow('OAuth token refresh failed');
    });
  });
});
