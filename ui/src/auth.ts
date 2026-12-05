// Cognito hosted-UI authorization-code flow with PKCE (public client, no secret in the browser).
export interface UiConfig {
  apiUrl: string;
  authDomain: string;
  clientId: string;
  redirectUri: string;
}

const TOKEN_KEY = 'geoproc.token';
const VERIFIER_KEY = 'geoproc.pkce';

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function login(cfg: UiConfig): Promise<void> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  sessionStorage.setItem(VERIFIER_KEY, verifier);
  const q = new URLSearchParams({
    response_type: 'code',
    client_id: cfg.clientId,
    redirect_uri: cfg.redirectUri,
    scope: 'openid email',
    code_challenge_method: 'S256',
    code_challenge: challenge,
  });
  location.assign(`${cfg.authDomain}/oauth2/authorize?${q}`);
}

/** Exchanges ?code=... for tokens if present; returns true when a session exists afterwards. */
export async function completeLogin(cfg: UiConfig): Promise<boolean> {
  const code = new URLSearchParams(location.search).get('code');
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  if (code && verifier) {
    const res = await fetch(`${cfg.authDomain}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: cfg.clientId,
        code,
        redirect_uri: cfg.redirectUri,
        code_verifier: verifier,
      }),
    });
    sessionStorage.removeItem(VERIFIER_KEY);
    history.replaceState(null, '', location.pathname);
    if (res.ok) {
      const t = await res.json();
      sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ access: t.access_token, exp: Date.now() + t.expires_in * 1000 }));
    }
  }
  return accessToken() !== null;
}

export function accessToken(): string | null {
  const raw = sessionStorage.getItem(TOKEN_KEY);
  if (!raw) return null;
  const t = JSON.parse(raw) as { access: string; exp: number };
  return t.exp > Date.now() + 30_000 ? t.access : null;
}

export function logout(cfg: UiConfig): void {
  sessionStorage.removeItem(TOKEN_KEY);
  const q = new URLSearchParams({ client_id: cfg.clientId, logout_uri: cfg.redirectUri });
  location.assign(`${cfg.authDomain}/logout?${q}`);
}
