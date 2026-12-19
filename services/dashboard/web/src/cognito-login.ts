const storageKey = 'credit-guard-cognito-pkce';

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function loginOrigin(domain: string): string {
  const url = new URL(domain.startsWith('https://') ? domain : `https://${domain}`);
  if (url.protocol !== 'https:' || !/^[a-z0-9-]+\.auth\.[a-z0-9-]+\.amazoncognito\.com$/.test(url.hostname)) {
    throw new Error('Unexpected Cognito managed login domain');
  }
  return url.origin;
}

export async function beginCognitoLogin(options: { domain: string; clientId: string; redirectUri: string }) {
  const origin = loginOrigin(options.domain);
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const state = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
  sessionStorage.setItem(storageKey, JSON.stringify({ state, verifier, ...options }));
  const params = new URLSearchParams({
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    response_type: 'code',
    scope: 'openid profile email',
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  });
  window.location.assign(`${origin}/oauth2/authorize?${params.toString()}`);
}

export async function completeCognitoLogin(options: { domain: string; clientId: string; redirectUri: string }): Promise<string | null> {
  const url = new URL(window.location.href);
  const code = url.searchParams.get('code');
  const error = url.searchParams.get('error');
  if (!code && !error) return null;
  const state = url.searchParams.get('state');
  const saved = sessionStorage.getItem(storageKey);
  sessionStorage.removeItem(storageKey);
  for (const key of ['code', 'state', 'error', 'error_description']) url.searchParams.delete(key);
  window.history.replaceState(null, '', url);
  if (error || !code || !saved) throw new Error('Cognito sign-in was not completed');
  const attempt = JSON.parse(saved) as { state: string; verifier: string; domain: string; clientId: string; redirectUri: string };
  if (attempt.state !== state || attempt.domain !== options.domain ||
      attempt.clientId !== options.clientId || attempt.redirectUri !== options.redirectUri) {
    throw new Error('Cognito sign-in state mismatch');
  }
  const response = await fetch(`${loginOrigin(options.domain)}/oauth2/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', client_id: options.clientId,
      redirect_uri: options.redirectUri, code, code_verifier: attempt.verifier,
    }),
  });
  if (!response.ok) throw new Error('Cognito token exchange failed');
  const payload = await response.json() as { access_token?: string };
  if (!payload.access_token) throw new Error('Cognito did not return an access token');
  return payload.access_token;
}
