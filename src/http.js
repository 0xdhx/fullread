// Real HTTP transport for the Reddit OAuth API.
//
// Every module that talks to Reddit takes an injected `http` object with a
// single method:
//
//   http.request(path, { method, query, body, auth }) -> Promise<{ status, json }>
//
// `path` is API-root-relative, e.g. "/comments/abc123" or "/api/v1/me".
// Tests inject a fake with the same shape; nothing in this file is exercised
// by the test suite because it is the one place that touches the network.

export const API_ROOT = "https://oauth.reddit.com";

/**
 * Reddit asks for a descriptive, unique User-Agent. Format is fixed by the
 * project contract: `linux:fullread:v<version> (by /u/<reddit-username>)`.
 */
export function buildUserAgent({ version, username }) {
  if (!version) throw new TypeError("buildUserAgent requires a version");
  if (!username) throw new TypeError("buildUserAgent requires a username");
  return `linux:fullread:v${version} (by /u/${username})`;
}

function encodeQuery(query) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (entry === undefined || entry === null) continue;
        params.append(key, String(entry));
      }
      continue;
    }
    params.append(key, String(value));
  }
  return params;
}

function authorization(auth, token) {
  // auth === false  -> send no Authorization header (public endpoints)
  // auth === string -> use that bearer token for this request only
  // auth === object -> { token } or { basic: { user, pass } }
  // auth undefined  -> the token this client was created with
  if (auth === false || auth === null) return null;
  if (typeof auth === "string") return `Bearer ${auth}`;
  if (auth && typeof auth === "object") {
    if (auth.basic) {
      const { user = "", pass = "" } = auth.basic;
      return `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
    }
    if (auth.token) return `Bearer ${auth.token}`;
  }
  if (token) return `Bearer ${token}`;
  return null;
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Reddit answers non-JSON on some error paths (HTML rate-limit pages).
    // Surface the status with a null body rather than throwing here; callers
    // decide what a bad status means.
    return null;
  }
}

/**
 * Build an `http` client bound to a token and User-Agent.
 *
 * @param {object}   opts
 * @param {string}   [opts.token]      bearer token
 * @param {string}   opts.userAgent    see buildUserAgent()
 * @param {string}   [opts.apiRoot]    defaults to https://oauth.reddit.com
 * @param {Function} [opts.fetchImpl]  injectable for integration harnesses
 * @param {number}   [opts.timeoutMs]  per-request timeout, default 30s
 * @returns {{ request: (path: string, opts?: object) => Promise<{status: number, json: any}> }}
 */
export function createHttp({
  token = null,
  userAgent,
  apiRoot = API_ROOT,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
} = {}) {
  if (!userAgent) throw new TypeError("createHttp requires a userAgent");
  if (typeof fetchImpl !== "function") throw new TypeError("no fetch implementation available");

  async function request(path, { method = "GET", query = {}, body = null, auth } = {}) {
    if (typeof path !== "string" || !path.startsWith("/")) {
      throw new TypeError(`path must be API-root-relative, got ${String(path)}`);
    }

    const url = new URL(apiRoot + path);
    for (const [key, value] of encodeQuery(query)) url.searchParams.append(key, value);

    const headers = { "User-Agent": userAgent, Accept: "application/json" };
    const authHeader = authorization(auth, token);
    if (authHeader) headers.Authorization = authHeader;

    let payload;
    if (body !== null && body !== undefined && method !== "GET" && method !== "HEAD") {
      if (typeof body === "string" || body instanceof URLSearchParams) {
        payload = String(body);
      } else {
        payload = encodeQuery(body).toString();
      }
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
      });
      return { status: response.status, json: await readJson(response) };
    } finally {
      clearTimeout(timer);
    }
  }

  return { request };
}

export default createHttp;
