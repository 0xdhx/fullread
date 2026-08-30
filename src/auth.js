// src/auth.js — Reddit OAuth for an *installed app*.
//
// An installed app has a PUBLIC client_id and NO client secret. Reddit's token
// endpoint still wants HTTP basic auth, so we send the client_id as the
// username and an EMPTY password. There is no secret in this file, in the
// config, or in any error path — if you find yourself adding one, the app type
// is wrong.
//
// Nothing here ever logs, prints, or embeds a token, an authorization code, or
// a basic-auth header. Error paths run through redact() before they surface.

import { createServer as nodeCreateServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_DEVICE_ID = "DO_NOT_TRACK_THIS_DEVICE";
export const INSTALLED_CLIENT_GRANT =
  "https://oauth.reddit.com/grants/installed_client";
export const TOKEN_ENDPOINT = "https://www.reddit.com/api/v1/access_token";
export const AUTHORIZE_ENDPOINT = "https://www.reddit.com/api/v1/authorize";
export const DEFAULT_SCOPES = ["identity", "history", "read"];

/** Error type for every auth failure. Its message is always redacted. */
export class AuthError extends Error {
  constructor(message, { status = null, cause = undefined } = {}) {
    super(redact(message), { cause });
    this.name = "AuthError";
    this.status = status;
  }
}

// ---------------------------------------------------------------------------
// Redaction
// ---------------------------------------------------------------------------

const SECRET_KEY_RE =
  /("?\b(?:access_token|refresh_token|client_secret|secret|authorization|code|token)\b"?\s*[:=]\s*)("|')?([^"'&\s,}\]]+)\2?/gi;

/**
 * Scrub anything that looks like a credential out of a string.
 * Belt-and-braces: we also never *build* strings containing credentials, but
 * an upstream library or a JSON body can hand us one.
 */
export function redact(input) {
  if (input === null || input === undefined) return input;
  const s = typeof input === "string" ? input : String(input);
  return s.replace(SECRET_KEY_RE, (_m, prefix, quote) => {
    const q = quote || "";
    return `${prefix}${q}[REDACTED]${q}`;
  });
}

/** Scrub a set of known literal secret values out of a string. */
export function redactValues(input, values = []) {
  if (input === null || input === undefined) return input;
  let s = typeof input === "string" ? input : String(input);
  for (const v of values) {
    if (typeof v === "string" && v.length >= 4) {
      s = s.split(v).join("[REDACTED]");
    }
  }
  return s;
}

// OAuth2 / Reddit error codes are a small closed set. This is an ALLOWLIST, not
// a shape check, and deliberately so: a "looks like an error code" regex
// happily passes a value such as `synthetic-access-token-AAAABBBBCCCC` straight
// through into an error message. Anything unrecognised is withheld rather than
// echoed, so a server that puts a credential in an unexpected field cannot leak
// it through us. The HTTP status still tells the user what happened.
const KNOWN_OAUTH_ERRORS = new Set([
  "access_denied",
  "insufficient_scope",
  "invalid_client",
  "invalid_grant",
  "invalid_request",
  "invalid_scope",
  "invalid_token",
  "ratelimit",
  "server_error",
  "temporarily_unavailable",
  "unauthorized_client",
  "unsupported_grant_type",
  "unsupported_response_type",
  "unsupported_token_type",
]);

function safeErrorCode(json) {
  const raw = json && json.error;
  if (typeof raw !== "string" || raw.trim() === "") return null;
  const norm = raw.trim().toLowerCase();
  if (KNOWN_OAUTH_ERRORS.has(norm)) return norm;
  return "unrecognised error code withheld";
}

// ---------------------------------------------------------------------------
// Shared token-endpoint plumbing
// ---------------------------------------------------------------------------

/**
 * HTTP basic auth header for an installed app: client_id as the username, an
 * EMPTY password. The trailing colon with nothing after it is the whole point.
 */
export function basicAuthHeader(clientId) {
  if (typeof clientId !== "string" || clientId.length === 0) {
    throw new AuthError("clientId is required");
  }
  return "Basic " + Buffer.from(`${clientId}:`, "utf8").toString("base64");
}

async function postToken({ clientId, params, fetchImpl, userAgent }) {
  const doFetch = fetchImpl ?? globalThis.fetch;
  if (typeof doFetch !== "function") {
    throw new AuthError("no fetch implementation available");
  }

  const body = new URLSearchParams(params);
  let res;
  try {
    res = await doFetch(TOKEN_ENDPOINT, {
      method: "POST",
      headers: {
        authorization: basicAuthHeader(clientId),
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": userAgent,
      },
      body: body.toString(),
    });
  } catch (err) {
    // Never surface err.message verbatim: a fetch layer may include the
    // request body (which holds the code) in its error text.
    throw new AuthError("token request failed: network error", { cause: err });
  }

  const status = res.status;
  let json = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }

  if (status < 200 || status >= 300) {
    const code = safeErrorCode(json);
    throw new AuthError(
      `token request rejected (HTTP ${status}${code ? `: ${code}` : ""})`,
      { status },
    );
  }
  if (!json || typeof json.access_token !== "string") {
    throw new AuthError(
      `token response did not contain an access token (HTTP ${status})`,
      { status },
    );
  }

  return {
    access_token: json.access_token,
    token_type: json.token_type ?? "bearer",
    expires_in: typeof json.expires_in === "number" ? json.expires_in : null,
    scope: json.scope ?? null,
    refresh_token:
      typeof json.refresh_token === "string" ? json.refresh_token : null,
    obtained_at: Math.floor(Date.now() / 1000),
  };
}

/** True when a stored token has passed (or is within `skewSeconds` of) expiry. */
export function isExpired(tok, skewSeconds = 60, now = Date.now()) {
  if (!tok || typeof tok.obtained_at !== "number" || typeof tok.expires_in !== "number") {
    return false; // unknowable — let the API decide
  }
  return Math.floor(now / 1000) >= tok.obtained_at + tok.expires_in - skewSeconds;
}

// ---------------------------------------------------------------------------
// Flow 1: app-only (installed_client)
// ---------------------------------------------------------------------------

/**
 * Anonymous, app-only token. Enough for reading public threads.
 *
 * @param {object}   o
 * @param {string}   o.clientId   public installed-app client id
 * @param {string}  [o.deviceId]  defaults to DO_NOT_TRACK_THIS_DEVICE
 * @param {Function}[o.fetch]     injected fetch (tests)
 * @param {string}  [o.userAgent]
 */
export async function appOnlyToken({
  clientId,
  deviceId = DEFAULT_DEVICE_ID,
  fetch: fetchImpl,
  userAgent = "linux:fullread:v0 (by /u/anonymous)",
} = {}) {
  if (typeof clientId !== "string" || clientId.length === 0) {
    throw new AuthError("clientId is required");
  }
  return postToken({
    clientId,
    fetchImpl,
    userAgent,
    params: {
      grant_type: INSTALLED_CLIENT_GRANT,
      device_id: deviceId || DEFAULT_DEVICE_ID,
    },
  });
}

// ---------------------------------------------------------------------------
// Flow 2: authorization_code over a loopback redirect
// ---------------------------------------------------------------------------

export function redirectUriFor(port) {
  return `http://localhost:${port}/callback`;
}

export function buildAuthorizeUrl({
  clientId,
  state,
  redirectUri,
  scopes = DEFAULT_SCOPES,
  duration = "permanent",
}) {
  const u = new URL(AUTHORIZE_ENDPOINT);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("state", state);
  u.searchParams.set("redirect_uri", redirectUri);
  u.searchParams.set("duration", duration);
  u.searchParams.set("scope", scopes.join(" "));
  return u.toString();
}

function statesMatch(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Validate a loopback callback URL and pull the authorization code out of it.
 *
 * The state check runs FIRST and unconditionally. A missing state, a state we
 * did not issue, or a mismatched state aborts — we do not look at the code at
 * all in that case. This is the CSRF defence for the redirect; without it any
 * page the user visits could feed us a code for someone else's account.
 *
 * @throws {AuthError}
 */
export function parseCallback(rawUrl, expectedState) {
  const url = new URL(rawUrl, "http://localhost");
  const got = url.searchParams.get("state");

  if (!expectedState) {
    throw new AuthError("no state was issued for this authorization — aborting");
  }
  if (got === null) {
    throw new AuthError("callback has no state parameter — aborting");
  }
  if (!statesMatch(got, expectedState)) {
    throw new AuthError("callback state does not match the issued state — aborting");
  }

  const err = url.searchParams.get("error");
  if (err) {
    const safe = /^[a-z0-9 _.-]{1,64}$/i.test(err) ? err : "unspecified";
    throw new AuthError(`authorization denied by Reddit: ${safe}`);
  }

  const code = url.searchParams.get("code");
  if (!code) {
    throw new AuthError("callback contained no authorization code");
  }
  return { code };
}

const OK_PAGE =
  "<!doctype html><meta charset=utf-8><title>fullread</title>" +
  "<p>Authorization received. You can close this tab and return to the terminal.</p>";
const FAIL_PAGE =
  "<!doctype html><meta charset=utf-8><title>fullread</title>" +
  "<p>Authorization failed. Return to the terminal for the reason.</p>";

/**
 * Full user-authorization flow over a one-shot loopback server.
 *
 * @param {object}    o
 * @param {string}    o.clientId
 * @param {number}   [o.port=8080]
 * @param {string[]} [o.scopes]
 * @param {Function} [o.fetch]          injected fetch (tests)
 * @param {Function} [o.createServer]   injected node:http createServer (tests)
 * @param {Function} [o.print]          where the authorize URL goes
 * @param {number}   [o.timeoutMs]
 */
export async function userToken({
  clientId,
  port = 8080,
  scopes = DEFAULT_SCOPES,
  fetch: fetchImpl,
  createServer = nodeCreateServer,
  print = (line) => process.stdout.write(line + "\n"),
  userAgent = "linux:fullread:v0 (by /u/anonymous)",
  timeoutMs = 5 * 60 * 1000,
} = {}) {
  if (typeof clientId !== "string" || clientId.length === 0) {
    throw new AuthError("clientId is required");
  }

  const state = randomBytes(16).toString("hex");
  const redirectUri = redirectUriFor(port);
  const authorizeUrl = buildAuthorizeUrl({ clientId, state, redirectUri, scopes });

  const { code } = await awaitCallbackCode({
    port,
    state,
    createServer,
    print,
    authorizeUrl,
    timeoutMs,
  });

  try {
    return await postToken({
      clientId,
      fetchImpl,
      userAgent,
      params: {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      },
    });
  } catch (err) {
    // Defence in depth: strip the code out of anything on the way up.
    if (err instanceof AuthError) {
      err.message = redactValues(err.message, [code]);
      throw err;
    }
    throw new AuthError("token exchange failed", { cause: undefined });
  }
}

function awaitCallbackCode({ port, state, createServer, print, authorizeUrl, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const server = createServer((req, res) => {
      const path = String(req.url || "");
      if (!path.startsWith("/callback")) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found");
        return;
      }
      let out;
      try {
        out = parseCallback(path, state);
      } catch (err) {
        res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
        res.end(FAIL_PAGE);
        finish(err, null);
        return;
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(OK_PAGE);
      finish(null, out);
    });

    function closeServer() {
      try {
        if (typeof server.close === "function") server.close();
      } catch {
        /* already closed */
      }
    }

    function finish(err, value) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      closeServer();
      if (err) reject(err instanceof AuthError ? err : new AuthError(String(err && err.message)));
      else resolve(value);
    }

    if (typeof server.on === "function") {
      server.on("error", (err) =>
        finish(new AuthError(`could not start the loopback server on port ${port}`, { cause: err })),
      );
    }

    const onListening = () => {
      print("");
      print("Open this URL in your browser to authorize fullread:");
      print("");
      print("  " + authorizeUrl);
      print("");
      print(`Waiting for the redirect back to http://localhost:${port}/callback ...`);
    };

    if (timeoutMs > 0) {
      timer = setTimeout(
        () => finish(new AuthError("timed out waiting for the authorization redirect")),
        timeoutMs,
      );
      if (typeof timer.unref === "function") timer.unref();
    }

    try {
      server.listen(port, "127.0.0.1", onListening);
    } catch (err) {
      finish(new AuthError(`could not start the loopback server on port ${port}`, { cause: err }));
    }
  });
}

// ---------------------------------------------------------------------------
// Token storage — ~/.config/fullread/token.json, mode 0600
// ---------------------------------------------------------------------------

export function configDir(env = process.env) {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.length
    ? env.XDG_CONFIG_HOME
    : join(homedir(), ".config");
  return join(base, "fullread");
}

export function tokenPath(env = process.env) {
  return join(configDir(env), "token.json");
}

/** @returns {object|null} the stored token, or null when there is none. */
export function loadToken(path = tokenPath()) {
  if (!existsSync(path)) return null;
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    throw new AuthError(`could not read the token file at ${path}`, { cause: err });
  }
  try {
    return JSON.parse(raw);
  } catch {
    // Deliberately does not include `raw` — that is the token.
    throw new AuthError(`the token file at ${path} is not valid JSON`);
  }
}

/**
 * Write the token with mode 0600, in a private directory.
 * Uses open(O_CREAT, 0600) + fchmod so an existing file with looser
 * permissions is tightened rather than trusted.
 */
export function saveToken(path = tokenPath(), tok) {
  if (!tok || typeof tok !== "object") {
    throw new AuthError("saveToken requires a token object");
  }
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    /* best effort on exotic filesystems */
  }

  let fd;
  try {
    fd = openSync(path, "w", 0o600);
    chmodSync(path, 0o600);
    writeSync(fd, JSON.stringify(tok, null, 2) + "\n");
  } catch (err) {
    // err.message from fs carries only the path, never the payload.
    throw new AuthError(`could not write the token file at ${path}`, { cause: err });
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
  return path;
}
