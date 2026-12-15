import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';

const AUTH_CALLBACK_PORT = 7429;
const AUTH_CALLBACK_URI = `http://localhost:${AUTH_CALLBACK_PORT}/callback`;
const DEFAULT_AUTH_DOMAIN = 'https://auth.trusta.dev';
// Filled in after CDK AuthStack deploy — override with TRUSTA_COGNITO_CLI_CLIENT_ID for local dev.
const DEFAULT_CLI_CLIENT_ID = '5mksb84rlot54m2h5u67f8o9rc';
const LOGIN_TIMEOUT_MS = 120_000;
// Signing in on another device and pasting the address back takes longer.
const MANUAL_LOGIN_TIMEOUT_MS = 300_000;

interface StoredAuth {
  idToken: string;
  idTokenExpiresAt: string;
  refreshToken: string | null;
}

function getConfigPath(): string {
  return join(homedir(), '.trusta', 'config.json');
}

function loadStoredAuth(): StoredAuth | null {
  const configPath = getConfigPath();
  if (!existsSync(configPath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(configPath, 'utf8')) as StoredAuth;
  } catch {
    return null;
  }
}

function saveStoredAuth(auth: StoredAuth): void {
  const configPath = getConfigPath();
  mkdirSync(join(homedir(), '.trusta'), { recursive: true });
  writeFileSync(configPath, JSON.stringify(auth, null, 2) + '\n', 'utf8');
}

function hasExpired(auth: StoredAuth): boolean {
  return Date.parse(auth.idTokenExpiresAt) <= Date.now() + 60_000;
}

function parseJwtExp(token: string): string {
  const [, payload] = token.split('.');
  if (!payload) {
    return new Date(Date.now() + 3600 * 1000).toISOString();
  }
  try {
    const decoded = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    if (typeof decoded['exp'] === 'number') {
      return new Date(decoded['exp'] * 1000).toISOString();
    }
  } catch {
    // fall through
  }
  return new Date(Date.now() + 3600 * 1000).toISOString();
}

/**
 * Returns a reason when this machine can't show a browser to the user
 * (CI, SSH sessions, servers, containers), or null when it probably can.
 * Set TRUSTA_NO_BROWSER=1 to force the no-browser sign-in.
 */
export function noBrowserReason(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const noBrowser = env['TRUSTA_NO_BROWSER'];
  if (noBrowser && noBrowser !== '0' && noBrowser.toLowerCase() !== 'false') {
    return 'TRUSTA_NO_BROWSER is set';
  }
  const ci = env['CI'];
  if (ci && ci !== '0' && ci.toLowerCase() !== 'false') {
    return 'running in CI';
  }
  if (env['SSH_CONNECTION'] || env['SSH_TTY']) {
    return 'running over SSH';
  }
  if (
    platform !== 'darwin' &&
    platform !== 'win32' &&
    !env['DISPLAY'] &&
    !env['WAYLAND_DISPLAY'] &&
    !env['BROWSER']
  ) {
    return 'no desktop session found';
  }
  return null;
}

/**
 * Tries to open the URL in the user's browser. Never throws: a missing
 * opener (e.g. no xdg-open) calls onFailure instead of crashing the CLI.
 */
function openBrowser(url: string, onFailure: (reason: string) => void): void {
  const platform = process.platform;
  let command: string;
  let args: string[];
  if (platform === 'darwin') {
    command = 'open';
    args = [url];
  } else if (platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else {
    command = 'xdg-open';
    args = [url];
  }

  try {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.on('error', (err) => onFailure(err.message));
    child.on('exit', (code) => {
      if (code !== null && code !== 0) {
        onFailure(`${command} exited with code ${code}`);
      }
    });
    child.unref();
  } catch (err) {
    onFailure(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Pulls the authorization code out of what the user pasted: either the full
 * http://localhost:7429/callback?code=...&state=... address their browser
 * was sent to, or just the query string. Returns an error message instead
 * of a code when the paste is unusable.
 */
export function parsePastedCallback(
  input: string,
  expectedState: string,
): { code: string } | { error: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return { error: 'Nothing was pasted.' };
  }

  let params: URLSearchParams;
  try {
    params = /^https?:\/\//i.test(trimmed)
      ? new URL(trimmed).searchParams
      : new URLSearchParams(trimmed.replace(/^.*\?/, ''));
  } catch {
    return { error: 'That doesn’t look like the sign-in address.' };
  }

  const oauthError = params.get('error');
  if (oauthError) {
    return { error: `Sign-in failed: ${oauthError}` };
  }
  const code = params.get('code');
  if (!code) {
    return { error: 'That address has no sign-in code in it. Copy the whole address from the browser.' };
  }
  if (params.get('state') !== expectedState) {
    return { error: 'That sign-in address is from a different login attempt. Use the link printed above.' };
  }
  return { code };
}

async function exchangeCodeForTokens(
  authDomain: string,
  clientId: string,
  code: string,
  codeVerifier: string,
): Promise<StoredAuth> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: AUTH_CALLBACK_URI,
    code_verifier: codeVerifier,
  });

  const response = await fetch(`${authDomain}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token exchange failed (${response.status}): ${text}`);
  }

  const tokens = (await response.json()) as Record<string, unknown>;
  const idToken = tokens['id_token'] as string;
  const refreshToken = (tokens['refresh_token'] as string | undefined) ?? null;

  return {
    idToken,
    idTokenExpiresAt: parseJwtExp(idToken),
    refreshToken,
  };
}

async function refreshIdToken(
  authDomain: string,
  clientId: string,
  refreshToken: string,
): Promise<StoredAuth> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
  });

  const response = await fetch(`${authDomain}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token refresh failed (${response.status}): ${text}`);
  }

  const tokens = (await response.json()) as Record<string, unknown>;
  const idToken = tokens['id_token'] as string;
  // Cognito does not return a new refresh token on refresh — reuse the existing one
  return {
    idToken,
    idTokenExpiresAt: parseJwtExp(idToken),
    refreshToken,
  };
}

async function browserLoginFlow(
  authDomain: string,
  clientId: string,
): Promise<StoredAuth> {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256')
    .update(codeVerifier)
    .digest('base64url');
  const state = randomBytes(16).toString('base64url');

  const authUrl =
    `${authDomain}/oauth2/authorize` +
    `?response_type=code` +
    `&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(AUTH_CALLBACK_URI)}` +
    `&scope=${encodeURIComponent('openid email profile')}` +
    `&state=${encodeURIComponent(state)}` +
    `&code_challenge=${encodeURIComponent(codeChallenge)}` +
    `&code_challenge_method=S256`;

  const headlessReason = noBrowserReason();
  // Pasting the redirect address needs a terminal; CI has none.
  const canPaste = Boolean(process.stdin.isTTY);

  if (headlessReason && !canPaste) {
    throw new Error(
      `Can't open a browser to sign in (${headlessReason}), and there is no terminal to finish sign-in in.\n` +
        `  Set TRUSTA_API_TOKEN to a Trusta API token and run this again.`,
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let pasteReader: Interface | null = null;
    let timeout: NodeJS.Timeout | null = null;

    const finish = (err: Error | null, code?: string) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      server.close();
      if (pasteReader) {
        pasteReader.close();
        pasteReader = null;
      }
      if (err || !code) {
        reject(err ?? new Error('Sign-in did not return a code.'));
        return;
      }
      exchangeCodeForTokens(authDomain, clientId, code, codeVerifier)
        .then(resolve)
        .catch(reject);
    };

    const armTimeout = (ms: number) => {
      if (timeout) clearTimeout(timeout);
      timeout = setTimeout(() => {
        finish(new Error(`Login timed out after ${Math.round(ms / 1000)} seconds.`));
      }, ms);
      // Ensure the timeout doesn't keep the process alive if something else resolves first
      timeout.unref();
    };

    // Sign in on any device, then paste the localhost address it lands on.
    const startPasteFlow = (intro: string) => {
      if (settled || pasteReader) return;
      if (!canPaste) {
        finish(
          new Error(
            `${intro}\n  Set TRUSTA_API_TOKEN to a Trusta API token and run this again.`,
          ),
        );
        return;
      }
      process.stdout.write(
        `\n  ${intro}\n\n` +
          `  1. Open this link in a browser on any device and sign in:\n\n` +
          `     ${authUrl}\n\n` +
          `  2. Your browser then goes to a localhost page that may not load.\n` +
          `     Copy that page's full address from the address bar and paste it here.\n\n`,
      );
      armTimeout(MANUAL_LOGIN_TIMEOUT_MS);
      const reader = createInterface({ input: process.stdin, output: process.stdout });
      pasteReader = reader;
      const ask = () => {
        reader.question('  Paste the address: ', (answer) => {
          if (settled) return;
          const parsed = parsePastedCallback(answer, state);
          if ('code' in parsed) {
            finish(null, parsed.code);
            return;
          }
          process.stdout.write(`  ${parsed.error}\n`);
          if (parsed.error.startsWith('Sign-in failed')) {
            finish(new Error(parsed.error));
            return;
          }
          ask();
        });
      };
      reader.on('close', () => {
        // Ctrl+C / Ctrl+D while waiting for the paste
        if (!settled && pasteReader === reader) {
          finish(new Error('Login cancelled.'));
        }
      });
      ask();
    };

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://localhost:${AUTH_CALLBACK_PORT}`);

      if (url.pathname !== '/callback') {
        res.writeHead(404);
        res.end();
        return;
      }

      const code = url.searchParams.get('code');
      const returnedState = url.searchParams.get('state');
      const error = url.searchParams.get('error');

      if (error) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><h2>Login failed.</h2><p>You can close this tab.</p></body></html>');
        finish(new Error(`OAuth error: ${error}`));
        return;
      }

      if (!code || returnedState !== state) {
        res.writeHead(400, { 'Content-Type': 'text/html' });
        res.end('<html><body><h2>Invalid callback.</h2><p>You can close this tab.</p></body></html>');
        finish(new Error('Invalid OAuth callback — state mismatch or missing code.'));
        return;
      }

      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(
        '<html><body><h2>Login successful!</h2><p>You can close this tab and return to the terminal.</p></body></html>',
      );
      finish(null, code);
    });

    server.on('error', (err) => {
      if (pasteReader) {
        // The paste flow doesn't need the local server.
        return;
      }
      if (canPaste) {
        startPasteFlow(`Could not start the local sign-in server (${err.message}).`);
        return;
      }
      finish(new Error(`Could not start local auth server: ${err.message}`));
    });

    server.listen(AUTH_CALLBACK_PORT, '127.0.0.1', () => {
      if (headlessReason) {
        startPasteFlow(`No browser available here (${headlessReason}).`);
        return;
      }
      process.stdout.write(
        `\n  Opening browser for login...\n  If nothing opens, visit:\n  ${authUrl}\n\n`,
      );
      openBrowser(authUrl, (reason) => {
        startPasteFlow(`Couldn't open a browser (${reason}).`);
      });
    });

    armTimeout(LOGIN_TIMEOUT_MS);
  });
}

/**
 * Resolves a valid Trusta API token for use in CLI commands.
 *
 * Priority:
 * 1. TRUSTA_API_TOKEN env var (headless/CI escape hatch)
 * 2. Stored token in ~/.trusta/config.json (if not expired)
 * 3. Silent refresh via stored refresh token
 * 4. Browser-based OAuth login flow, or, with no browser (SSH, servers),
 *    sign in on any device and paste the redirect address back
 */
export async function resolveToken(): Promise<string> {
  const envToken = process.env['TRUSTA_API_TOKEN'];
  if (envToken) {
    return envToken;
  }

  const authDomain =
    process.env['TRUSTA_AUTH_DOMAIN'] ?? DEFAULT_AUTH_DOMAIN;
  const clientId =
    process.env['TRUSTA_COGNITO_CLI_CLIENT_ID'] ?? DEFAULT_CLI_CLIENT_ID;

  const stored = loadStoredAuth();

  if (stored && !hasExpired(stored)) {
    return stored.idToken;
  }

  if (stored?.refreshToken) {
    try {
      const refreshed = await refreshIdToken(
        authDomain,
        clientId,
        stored.refreshToken,
      );
      saveStoredAuth(refreshed);
      return refreshed.idToken;
    } catch {
      // Refresh failed — fall through to browser login
    }
  }

  const fresh = await browserLoginFlow(authDomain, clientId);
  saveStoredAuth(fresh);
  return fresh.idToken;
}
