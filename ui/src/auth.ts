// Cognito hosted-UI authorization-code flow with PKCE (public client, no secret in the browser).
// The session survives reloads and new tabs (localStorage) and renews the 1 h access token with the
// refresh token, so a signed-in user is not sent back to the login page every hour.
export interface UiConfig {
  apiUrl: string;
  authDomain: string;
  clientId: string;
  redirectUri: string;
}

interface Session {
  access: string;
  refresh?: string;
  email?: string;
  exp: number; // access-token expiry, epoch ms
}

const SESSION_KEY = 'geoproc.session';
const VERIFIER_KEY = 'geoproc.pkce';
const RENEW_MARGIN_MS = 60_000;

function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function readSession(): Session | null {
  const raw = localStorage.getItem(SESSION_KEY);
  return raw ? (JSON.parse(raw) as Session) : null;
}

function emailFromIdToken(idToken?: string): string | undefined {
  if (!idToken) return undefined;
  try {
    const payload = JSON.parse(atob(idToken.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { email?: string };
    return payload.email;
  } catch {
    return undefined;
  }
}

async function tokenRequest(cfg: UiConfig, body: Record<string, string>): Promise<Record<string, string | number> | null> {
  const res = await fetch(`${cfg.authDomain}/oauth2/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: cfg.clientId, ...body }),
  });
  return res.ok ? ((await res.json()) as Record<string, string | number>) : null;
}

function store(t: Record<string, string | number>, previous?: Session | null): void {
  const s: Session = {
    access: String(t.access_token),
    refresh: t.refresh_token ? String(t.refresh_token) : previous?.refresh, // refresh grant returns no new refresh token
    email: emailFromIdToken(t.id_token as string | undefined) ?? previous?.email,
    exp: Date.now() + Number(t.expires_in) * 1000,
  };
  localStorage.setItem(SESSION_KEY, JSON.stringify(s));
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

/** Exchanges ?code=... for tokens if present; returns true when a usable session exists afterwards. */
export async function completeLogin(cfg: UiConfig): Promise<boolean> {
  const code = new URLSearchParams(location.search).get('code');
  const verifier = sessionStorage.getItem(VERIFIER_KEY);
  if (code && verifier) {
    const t = await tokenRequest(cfg, { grant_type: 'authorization_code', code, redirect_uri: cfg.redirectUri, code_verifier: verifier });
    sessionStorage.removeItem(VERIFIER_KEY);
    history.replaceState(null, '', location.pathname);
    if (t) store(t);
  }
  return (await getToken(cfg)) !== null;
}

let renewing: Promise<string | null> | null = null;

/** A valid access token, renewed with the refresh token when it is about to expire; null = signed out. */
export async function getToken(cfg: UiConfig): Promise<string | null> {
  const s = readSession();
  if (!s) return null;
  if (s.exp > Date.now() + RENEW_MARGIN_MS) return s.access;
  if (!s.refresh) return null;
  renewing ??= tokenRequest(cfg, { grant_type: 'refresh_token', refresh_token: s.refresh })
    .then((t) => {
      if (!t) {
        localStorage.removeItem(SESSION_KEY);
        return null;
      }
      store(t, s);
      return String(t.access_token);
    })
    .finally(() => {
      renewing = null;
    });
  return renewing;
}

export function sessionEmail(): string | undefined {
  return readSession()?.email;
}

export function logout(cfg: UiConfig): void {
  localStorage.removeItem(SESSION_KEY);
  const q = new URLSearchParams({ client_id: cfg.clientId, logout_uri: cfg.redirectUri });
  location.assign(`${cfg.authDomain}/logout?${q}`);
}
