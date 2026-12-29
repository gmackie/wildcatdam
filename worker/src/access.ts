export type AccessEnv = { CLIENT_IPS: string; DEMO_PASSWORD?: string };

export function listed(env: AccessEnv, ip?: string | null) {
  return !!ip && env.CLIENT_IPS.split(",").some(entry => entry.trim() === ip);
}

async function digest(value: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

// Compare fixed-size digests without stopping early, so timing reveals nothing.
async function matches(given: string, expected: string) {
  const [a, b] = await Promise.all([digest(given), digest(expected)]);
  return a.reduce((difference, byte, i) => difference | (byte ^ b[i]), 0) === 0;
}

function password(header: string | null) {
  const encoded = header?.match(/^Basic ([A-Za-z0-9+/]+=*)$/i)?.[1];
  if (!encoded) return;
  try {
    const credentials = new TextDecoder().decode(Uint8Array.from(atob(encoded), c => c.charCodeAt(0)));
    const separator = credentials.indexOf(":");
    if (separator >= 0) return credentials.slice(separator + 1);
  } catch { /* Malformed credentials get the same challenge as a wrong password. */ }
}

// Returns the refusal, or nothing when the request may continue. Any username
// works with the shared password. TCP has no equivalent and checks IPs only.
export async function refuse(request: Request, env: AccessEnv): Promise<Response | undefined> {
  if (listed(env, request.headers.get("CF-Connecting-IP"))) return;
  const headers = { "Cache-Control": "no-store" };
  if (!env.DEMO_PASSWORD) return new Response("Forbidden", { status: 403, headers });
  const given = password(request.headers.get("Authorization"));
  if (given !== undefined && await matches(given, env.DEMO_PASSWORD)) return;
  return new Response("Enter the demo password.", {
    status: 401, headers: { ...headers, "WWW-Authenticate": 'Basic realm="Wildcat demo", charset="UTF-8"' },
  });
}
