// التحقق من رمز Cloudflare Access (JWT بتوقيع RS256) داخل Pages Functions.
// النطاق والـ AUD يأتيان من env.ACCESS_TEAM_DOMAIN وenv.ACCESS_AUD.
// لا يُعتمد البريد إلا بعد التحقق من التوقيع والمُصدِر والجمهور والصلاحية.

const TEAM_RE = /^[a-z0-9][a-z0-9-]{0,62}\.cloudflareaccess\.com$/;
const JWKS_TTL_MS = 10 * 60 * 1000;
const CLOCK_SKEW_SECONDS = 60;

let jwksCache = { domain: "", keys: null, at: 0 };

function b64urlToBytes(text) {
  if (
    typeof text !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(text) ||
    text.length % 4 === 1
  ) {
    throw new Error("invalid_base64url");
  }

  const base = text.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base + "=".repeat((4 - (base.length % 4)) % 4);
  const raw = atob(padded);

  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    out[i] = raw.charCodeAt(i);
  }

  return out;
}

function parseJson(bytes) {
  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    );
  } catch {
    return null;
  }
}

/** يجلب مفاتيح Access العامة (JWKS) مع تخزين مؤقت قصير داخل العملية. */
/** يجلب مفاتيح Access العامة (JWKS) مع تخزين مؤقت قصير داخل العملية. */
export async function fetchAccessJwks(
  teamDomain,
  now = Date.now(),
  forceRefresh = false
) {
  if (
    !forceRefresh &&
    jwksCache.domain === teamDomain &&
    Array.isArray(jwksCache.keys) &&
    jwksCache.keys.length > 0 &&
    now >= jwksCache.at &&
    now - jwksCache.at < JWKS_TTL_MS
  ) {
    return jwksCache.keys;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const response = await fetch(
      `https://${teamDomain}/cdn-cgi/access/certs`,
      {
        headers: { accept: "application/json" },
        signal: controller.signal,
      }
    );

    if (!response.ok) {
      throw new Error("jwks_fetch_failed");
    }

    const json = await response.json();

    if (
      !json ||
      typeof json !== "object" ||
      !Array.isArray(json.keys) ||
      json.keys.length === 0 ||
      json.keys.length > 20
    ) {
      throw new Error("invalid_jwks");
    }

   const keys = [];
const seenKids = new Set();

for (const key of json.keys) {
  if (
    !key ||
    typeof key !== "object" ||
    Array.isArray(key) ||
    key.kty !== "RSA" ||
    typeof key.kid !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(key.kid) ||
    typeof key.n !== "string" ||
    typeof key.e !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(key.n) ||
    !/^[A-Za-z0-9_-]+$/.test(key.e) ||
    seenKids.has(key.kid)
  ) {
    throw new Error("invalid_jwks");
  }

  seenKids.add(key.kid);
  keys.push(key);
}

if (keys.length === 0) {
  throw new Error("invalid_jwks");
}

    jwksCache = {
      domain: teamDomain,
      keys,
      at: now,
    };

    return keys;
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * يتحقق من الرمز.
 * يعيد { ok: true, email } أو { ok: false, error }.
 *
 * options:
 * { teamDomain, aud, now (Date), getKeys (اختياري للاختبار) }
 */
export async function verifyAccessJwt(
  token,
  {
    teamDomain,
    aud,
    now = new Date(),
    getKeys = fetchAccessJwks,
  } = {}
) {
  if (
    typeof teamDomain !== "string" ||
    !TEAM_RE.test(teamDomain) ||
    typeof aud !== "string" ||
    aud.length < 16
  ) {
    return { ok: false, error: "access_not_configured" };
  }

  if (typeof token !== "string" || token.length > 4096) {
    return { ok: false, error: "missing_token" };
  }

  const parts = token.split(".");

  if (
    parts.length !== 3 ||
    parts.some(
      (part) =>
        !part ||
        !/^[A-Za-z0-9_-]+$/.test(part) ||
        part.length % 4 === 1
    )
  ) {
    return { ok: false, error: "malformed_token" };
  }

  let header;
  let claims;
  let signature;

  try {
    header = parseJson(b64urlToBytes(parts[0]));
    claims = parseJson(b64urlToBytes(parts[1]));
    signature = b64urlToBytes(parts[2]);
  } catch {
    return { ok: false, error: "malformed_token" };
  }

  if (
    !header ||
    typeof header !== "object" ||
    Array.isArray(header) ||
    !claims ||
    typeof claims !== "object" ||
    Array.isArray(claims) ||
    header.alg !== "RS256" ||
    typeof header.kid !== "string" ||
    !header.kid
  ) {
    return { ok: false, error: "malformed_token" };
  }

  let keys;

  try {
    keys = await getKeys(teamDomain, now.getTime());
  } catch {
    return { ok: false, error: "jwks_unavailable" };
  }

  if (!Array.isArray(keys)) {
    return { ok: false, error: "jwks_unavailable" };
  }

let jwk = keys.find(
  (key) => key.kid === header.kid
);

if (!jwk && getKeys === fetchAccessJwks) {
  try {
    const refreshedKeys = await getKeys(
      teamDomain,
      now.getTime(),
      true
    );

    jwk = refreshedKeys.find(
      (key) => key.kid === header.kid
    );
  } catch {
    return { ok: false, error: "jwks_unavailable" };
  }
}

if (
  !jwk ||
  jwk.kty !== "RSA" ||
  typeof jwk.n !== "string" ||
  typeof jwk.e !== "string"
) {
  return { ok: false, error: "unknown_key" };
}
  let valid = false;

  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      {
        kty: "RSA",
        n: jwk.n,
        e: jwk.e,
        alg: "RS256",
        ext: true,
      },
      {
        name: "RSASSA-PKCS1-v1_5",
        hash: "SHA-256",
      },
      false,
      ["verify"]
    );

    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      signature,
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
  } catch {
    valid = false;
  }

  if (!valid) {
    return { ok: false, error: "invalid_signature" };
  }

  const nowSeconds = Math.floor(now.getTime() / 1000);

  // التحقق من المُصدِر.
  if (claims.iss !== `https://${teamDomain}`) {
    return { ok: false, error: "invalid_issuer" };
  }

  // التحقق من الجمهور.
  const audiences = Array.isArray(claims.aud)
    ? claims.aud
    : [claims.aud];

  if (!audiences.includes(aud)) {
    return { ok: false, error: "invalid_audience" };
  }

  // التحقق من انتهاء الصلاحية.
  if (
    !Number.isFinite(claims.exp) ||
    claims.exp + CLOCK_SKEW_SECONDS < nowSeconds
  ) {
    return { ok: false, error: "token_expired" };
  }

  // التحقق من وقت بدء الصلاحية.
  if (
    Object.hasOwn(claims, "nbf") &&
    (
      !Number.isFinite(claims.nbf) ||
      claims.nbf - CLOCK_SKEW_SECONDS > nowSeconds
    )
  ) {
    return { ok: false, error: "token_not_yet_valid" };
  }

  // التحقق من وقت إصدار الرمز.
  if (
    Object.hasOwn(claims, "iat") &&
    (
      !Number.isFinite(claims.iat) ||
      claims.iat - CLOCK_SKEW_SECONDS > nowSeconds
    )
  ) {
    return { ok: false, error: "invalid_issued_at" };
  }

  // التحقق من البريد الإلكتروني.
  if (
    typeof claims.email !== "string" ||
    !claims.email.trim()
  ) {
    return { ok: false, error: "no_email" };
  }

  return {
    ok: true,
    email: claims.email,
  };
}