const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
let keys, expiresAt = 0;

function decodePart(part) {
  const binary = atob(part.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(binary, char => char.charCodeAt(0));
}

async function loadKeys() {
  if (keys && Date.now() < expiresAt) return keys;
  const response = await fetch(JWKS_URL, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error("Firebase public keys unavailable");
  const json = await response.json();
  const maxAge = Number(/\bmax-age=(\d+)/i.exec(response.headers.get("Cache-Control") || "")?.[1]) || 0;
  const age = Number(response.headers.get("Age")) || 0;
  keys = json.keys;
  expiresAt = Date.now() + Math.max(0, maxAge - age) * 1000;
  return keys;
}

export async function verifyFirebaseToken(token, project, ownerUid) {
  if (!token || token.length > 8192) return false;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every(part => /^[\w-]+$/.test(part))) return false;

  let header, payload, signature;
  try {
    const decoder = new TextDecoder();
    header = JSON.parse(decoder.decode(decodePart(parts[0])));
    payload = JSON.parse(decoder.decode(decodePart(parts[1])));
    signature = decodePart(parts[2]);
  } catch { return false; }

  const now = Math.floor(Date.now() / 1000);
  if (header?.alg !== "RS256" || typeof header.kid !== "string" ||
      payload?.aud !== project || payload.iss !== `https://securetoken.google.com/${project}` ||
      payload.sub !== ownerUid || !Number.isInteger(payload.exp) || payload.exp <= now ||
      !Number.isInteger(payload.iat) || payload.iat > now ||
      !Number.isInteger(payload.auth_time) || payload.auth_time > now) return false;

  const jwk = (await loadKeys()).find(key => key.kid === header.kid && key.kty === "RSA");
  if (!jwk) return false;
  const key = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
  const signed = new TextEncoder().encode(parts.slice(0, 2).join("."));
  return crypto.subtle.verify(algorithm.name, key, signature, signed);
}
