// test/auth.test.js — no network. Every HTTP call goes through an injected
// fetch, and the loopback server is an injected fake, so nothing binds a port
// and nothing leaves the machine.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AuthError,
  DEFAULT_DEVICE_ID,
  INSTALLED_CLIENT_GRANT,
  TOKEN_ENDPOINT,
  appOnlyToken,
  basicAuthHeader,
  buildAuthorizeUrl,
  configDir,
  isExpired,
  loadToken,
  parseCallback,
  redact,
  redactValues,
  saveToken,
  tokenPath,
  userToken,
} from "../src/auth.js";

// Synthetic throughout. Not a real client id, not a real token, not a real user.
const CLIENT_ID = "SyNtHeTiC_client_id_0001";
const FAKE_ACCESS_TOKEN = "synthetic-access-token-AAAABBBBCCCC";
const FAKE_REFRESH_TOKEN = "synthetic-refresh-token-DDDDEEEEFFFF";
const FAKE_CODE = "synthetic-authorization-code-GGGGHHHH";

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function recordingFetch(response) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return {
      status: response.status,
      async json() {
        if (response.throwOnJson) throw new Error("not json");
        return response.json;
      },
    };
  };
  fn.calls = calls;
  return fn;
}

const OK_TOKEN = {
  status: 200,
  json: {
    access_token: FAKE_ACCESS_TOKEN,
    token_type: "bearer",
    expires_in: 86400,
    scope: "*",
  },
};

// ---------------------------------------------------------------------------
// app-only flow: the installed_client body and the empty-password basic auth
// ---------------------------------------------------------------------------

test("appOnlyToken posts the installed_client grant with a device_id", async () => {
  const fetchImpl = recordingFetch(OK_TOKEN);
  const tok = await appOnlyToken({ clientId: CLIENT_ID, fetch: fetchImpl });

  assert.equal(fetchImpl.calls.length, 1);
  const { url, init } = fetchImpl.calls[0];
  assert.equal(url, TOKEN_ENDPOINT);
  assert.equal(url.startsWith("https://www.reddit.com/"), true);
  assert.equal(init.method, "POST");

  const body = new URLSearchParams(init.body);
  assert.equal(body.get("grant_type"), INSTALLED_CLIENT_GRANT);
  assert.equal(body.get("grant_type"), "https://oauth.reddit.com/grants/installed_client");
  assert.equal(body.get("device_id"), DEFAULT_DEVICE_ID);
  assert.equal(body.get("device_id"), "DO_NOT_TRACK_THIS_DEVICE");

  assert.equal(tok.access_token, FAKE_ACCESS_TOKEN);
  assert.equal(typeof tok.obtained_at, "number");
});

test("appOnlyToken honours an explicit deviceId", async () => {
  const fetchImpl = recordingFetch(OK_TOKEN);
  await appOnlyToken({ clientId: CLIENT_ID, deviceId: "synthetic-device-0001", fetch: fetchImpl });
  const body = new URLSearchParams(fetchImpl.calls[0].init.body);
  assert.equal(body.get("device_id"), "synthetic-device-0001");
});

test("basic auth is the client id with an EMPTY password, and no secret is sent", async () => {
  const fetchImpl = recordingFetch(OK_TOKEN);
  await appOnlyToken({ clientId: CLIENT_ID, fetch: fetchImpl });

  const header = fetchImpl.calls[0].init.headers.authorization;
  assert.match(header, /^Basic /);

  const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
  // Exactly "<client_id>:" — one colon, nothing after it. An installed app has
  // no client secret, so anything after the colon is a bug.
  assert.equal(decoded, `${CLIENT_ID}:`);
  assert.equal(decoded.split(":").length, 2);
  assert.equal(decoded.split(":")[1], "");

  // Nor is a secret smuggled into the form body.
  const body = new URLSearchParams(fetchImpl.calls[0].init.body);
  assert.equal(body.get("client_secret"), null);
  assert.equal(body.get("secret"), null);
});

test("basicAuthHeader itself encodes an empty password", () => {
  const decoded = Buffer.from(basicAuthHeader("abc").slice(6), "base64").toString("utf8");
  assert.equal(decoded, "abc:");
});

test("appOnlyToken requires a clientId", async () => {
  await assert.rejects(() => appOnlyToken({ fetch: recordingFetch(OK_TOKEN) }), AuthError);
});

test("a non-2xx token response throws with the status and a safe error code", async () => {
  const fetchImpl = recordingFetch({ status: 401, json: { error: "invalid_grant" } });
  await assert.rejects(
    () => appOnlyToken({ clientId: CLIENT_ID, fetch: fetchImpl }),
    (err) => {
      assert.ok(err instanceof AuthError);
      assert.equal(err.status, 401);
      assert.match(err.message, /401/);
      assert.match(err.message, /invalid_grant/);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// state verification
// ---------------------------------------------------------------------------

test("parseCallback returns the code when the state matches", () => {
  const { code } = parseCallback(`/callback?code=${FAKE_CODE}&state=abc123`, "abc123");
  assert.equal(code, FAKE_CODE);
});

test("parseCallback aborts on a MISMATCHED state", () => {
  assert.throws(
    () => parseCallback(`/callback?code=${FAKE_CODE}&state=attacker`, "abc123"),
    (err) => {
      assert.ok(err instanceof AuthError);
      assert.match(err.message, /state does not match/i);
      return true;
    },
  );
});

test("parseCallback aborts on a MISSING state", () => {
  assert.throws(
    () => parseCallback(`/callback?code=${FAKE_CODE}`, "abc123"),
    (err) => {
      assert.match(err.message, /no state parameter/i);
      return true;
    },
  );
});

test("parseCallback checks state BEFORE it will look at anything else", () => {
  // Same-length state so a length shortcut cannot be what rejects it, and an
  // error param that would otherwise take a different branch.
  assert.throws(
    () => parseCallback("/callback?error=access_denied&state=bbbbbb", "aaaaaa"),
    /state does not match/i,
  );
});

test("parseCallback refuses when no state was issued at all", () => {
  assert.throws(() => parseCallback(`/callback?code=${FAKE_CODE}&state=x`, ""), /no state was issued/i);
});

// A one-shot fake of node:http's server, so the loopback flow can be driven
// end to end without binding a port.
function fakeCreateServer({ callbackUrlFor, onResponse = () => {} }) {
  return (handler) => {
    const server = {
      closed: false,
      on() {},
      close() {
        server.closed = true;
      },
      listen(_port, _host, cb) {
        setImmediate(async () => {
          if (cb) cb();
          const url = await callbackUrlFor();
          const res = {
            statusCode: null,
            body: null,
            writeHead(code) {
              res.statusCode = code;
            },
            end(body) {
              res.body = body;
              onResponse(res);
            },
          };
          handler({ url }, res);
        });
      },
    };
    return server;
  };
}

function stateFromPrinted(lines) {
  const urlLine = lines.find((l) => l.includes("api/v1/authorize"));
  assert.ok(urlLine, "the authorize URL should have been printed");
  return new URL(urlLine.trim()).searchParams.get("state");
}

test("userToken completes the loopback flow and exchanges the code", async () => {
  const printed = [];
  const fetchImpl = recordingFetch({
    status: 200,
    json: { ...OK_TOKEN.json, refresh_token: FAKE_REFRESH_TOKEN },
  });
  const responses = [];

  const tok = await userToken({
    clientId: CLIENT_ID,
    port: 65000,
    fetch: fetchImpl,
    print: (l) => printed.push(l),
    createServer: fakeCreateServer({
      callbackUrlFor: () => `/callback?code=${FAKE_CODE}&state=${stateFromPrinted(printed)}`,
      onResponse: (r) => responses.push(r),
    }),
  });

  assert.equal(tok.access_token, FAKE_ACCESS_TOKEN);
  assert.equal(tok.refresh_token, FAKE_REFRESH_TOKEN);
  assert.equal(responses[0].statusCode, 200);

  const body = new URLSearchParams(fetchImpl.calls[0].init.body);
  assert.equal(body.get("grant_type"), "authorization_code");
  assert.equal(body.get("code"), FAKE_CODE);
  assert.equal(body.get("redirect_uri"), "http://localhost:65000/callback");

  // Still an installed app on the code exchange: empty password.
  const decoded = Buffer.from(
    fetchImpl.calls[0].init.headers.authorization.slice(6),
    "base64",
  ).toString("utf8");
  assert.equal(decoded, `${CLIENT_ID}:`);
});

test("userToken ABORTS on a state mismatch and never exchanges the code", async () => {
  const printed = [];
  const fetchImpl = recordingFetch(OK_TOKEN);
  const responses = [];

  await assert.rejects(
    () =>
      userToken({
        clientId: CLIENT_ID,
        port: 65001,
        fetch: fetchImpl,
        print: (l) => printed.push(l),
        createServer: fakeCreateServer({
          callbackUrlFor: () => `/callback?code=${FAKE_CODE}&state=not-the-issued-state`,
          onResponse: (r) => responses.push(r),
        }),
      }),
    (err) => {
      assert.ok(err instanceof AuthError);
      assert.match(err.message, /state does not match/i);
      return true;
    },
  );

  // The whole point: no token request was made with the attacker's code.
  assert.equal(fetchImpl.calls.length, 0);
  assert.equal(responses[0].statusCode, 400);
});

test("userToken aborts when the callback carries no state at all", async () => {
  const fetchImpl = recordingFetch(OK_TOKEN);
  await assert.rejects(
    () =>
      userToken({
        clientId: CLIENT_ID,
        port: 65002,
        fetch: fetchImpl,
        print: () => {},
        createServer: fakeCreateServer({
          callbackUrlFor: () => `/callback?code=${FAKE_CODE}`,
        }),
      }),
    /no state parameter/i,
  );
  assert.equal(fetchImpl.calls.length, 0);
});

test("the issued state is unpredictable between runs", async () => {
  const seen = new Set();
  for (let i = 0; i < 3; i++) {
    const printed = [];
    await userToken({
      clientId: CLIENT_ID,
      port: 65003,
      fetch: recordingFetch(OK_TOKEN),
      print: (l) => printed.push(l),
      createServer: fakeCreateServer({
        callbackUrlFor: () => `/callback?code=${FAKE_CODE}&state=${stateFromPrinted(printed)}`,
      }),
    });
    const s = stateFromPrinted(printed);
    assert.equal(s.length >= 16, true);
    seen.add(s);
  }
  assert.equal(seen.size, 3);
});

test("buildAuthorizeUrl carries the public client id and no secret", () => {
  const u = new URL(
    buildAuthorizeUrl({
      clientId: CLIENT_ID,
      state: "st",
      redirectUri: "http://localhost:8080/callback",
      scopes: ["identity", "history", "read"],
    }),
  );
  assert.equal(u.origin + u.pathname, "https://www.reddit.com/api/v1/authorize");
  assert.equal(u.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("scope"), "identity history read");
  assert.equal(u.searchParams.get("client_secret"), null);
});

// ---------------------------------------------------------------------------
// token storage
// ---------------------------------------------------------------------------

test("saveToken writes the token file with mode 0600 in a 0700 directory", () => {
  const dir = tmp("fullread-auth-store-");
  const path = join(dir, "fullread", "token.json");

  saveToken(path, { access_token: FAKE_ACCESS_TOKEN, token_type: "bearer" });

  const fileMode = statSync(path).mode & 0o777;
  assert.equal(
    fileMode.toString(8).padStart(3, "0"),
    "600",
    `token file must be 0600, was 0${fileMode.toString(8)}`,
  );

  const dirMode = statSync(join(dir, "fullread")).mode & 0o777;
  assert.equal(dirMode.toString(8).padStart(3, "0"), "700");
});

test("saveToken TIGHTENS an existing world-readable file to 0600", () => {
  const dir = tmp("fullread-auth-tighten-");
  const path = join(dir, "token.json");
  writeFileSync(path, "{}", { mode: 0o644 });
  assert.equal((statSync(path).mode & 0o777).toString(8), "644");

  saveToken(path, { access_token: FAKE_ACCESS_TOKEN });
  assert.equal((statSync(path).mode & 0o777).toString(8), "600");
});

test("loadToken round-trips, and returns null when there is no token", () => {
  const dir = tmp("fullread-auth-rt-");
  const path = join(dir, "token.json");
  assert.equal(loadToken(path), null);

  const tok = { access_token: FAKE_ACCESS_TOKEN, expires_in: 3600, obtained_at: 1000 };
  saveToken(path, tok);
  assert.deepEqual(loadToken(path), tok);
});

test("tokenPath lands under ~/.config/fullread and honours XDG_CONFIG_HOME", () => {
  const p = tokenPath({ XDG_CONFIG_HOME: "/synthetic/config" });
  assert.equal(p, "/synthetic/config/fullread/token.json");
  assert.equal(configDir({ XDG_CONFIG_HOME: "/synthetic/config" }), "/synthetic/config/fullread");
  assert.match(tokenPath({}), /[/\\]\.config[/\\]fullread[/\\]token\.json$/);
});

test("isExpired uses obtained_at + expires_in, and is undecided without them", () => {
  assert.equal(isExpired({ obtained_at: 1000, expires_in: 3600 }, 60, 1000 * 1000), false);
  assert.equal(isExpired({ obtained_at: 1000, expires_in: 3600 }, 60, 4600 * 1000), true);
  assert.equal(isExpired({ access_token: "x" }), false);
});

// ---------------------------------------------------------------------------
// redaction: no token, code, or secret in any output or error path
// ---------------------------------------------------------------------------

test("redact scrubs credential-shaped values", () => {
  const s = redact(`{"access_token":"${FAKE_ACCESS_TOKEN}","refresh_token":"${FAKE_REFRESH_TOKEN}"}`);
  assert.equal(s.includes(FAKE_ACCESS_TOKEN), false);
  assert.equal(s.includes(FAKE_REFRESH_TOKEN), false);
  assert.match(s, /REDACTED/);

  assert.equal(redactValues(`x ${FAKE_CODE} y`, [FAKE_CODE]).includes(FAKE_CODE), false);
  assert.equal(redact(null), null);
});

test("no token value reaches any error message, even when the server echoes one", async () => {
  // A hostile / broken server that puts a token in an error body.
  const fetchImpl = recordingFetch({
    status: 400,
    json: { error: FAKE_ACCESS_TOKEN, access_token: FAKE_ACCESS_TOKEN, message: FAKE_REFRESH_TOKEN },
  });

  await assert.rejects(
    () => appOnlyToken({ clientId: CLIENT_ID, fetch: fetchImpl }),
    (err) => {
      const surfaces = [err.message, String(err), err.stack || ""].join("\n");
      assert.equal(
        surfaces.includes(FAKE_ACCESS_TOKEN),
        false,
        "an access token leaked into an error surface",
      );
      assert.equal(surfaces.includes(FAKE_REFRESH_TOKEN), false);
      // An error code outside the known OAuth2 set is withheld, not echoed.
      assert.match(err.message, /withheld/);
      assert.match(err.message, /400/);
      return true;
    },
  );
});

test("no authorization code reaches any error message from the exchange", async () => {
  const printed = [];
  const fetchImpl = recordingFetch({ status: 500, json: { error: FAKE_CODE } });

  await assert.rejects(
    () =>
      userToken({
        clientId: CLIENT_ID,
        port: 65004,
        fetch: fetchImpl,
        print: (l) => printed.push(l),
        createServer: fakeCreateServer({
          callbackUrlFor: () => `/callback?code=${FAKE_CODE}&state=${stateFromPrinted(printed)}`,
        }),
      }),
    (err) => {
      const surfaces = [err.message, String(err), err.stack || ""].join("\n");
      assert.equal(surfaces.includes(FAKE_CODE), false, "an authorization code leaked into an error");
      return true;
    },
  );
});

test("nothing the auth flow PRINTS contains a token, a code, or a secret", async () => {
  const printed = [];
  const fetchImpl = recordingFetch({
    status: 200,
    json: { ...OK_TOKEN.json, refresh_token: FAKE_REFRESH_TOKEN },
  });

  await userToken({
    clientId: CLIENT_ID,
    port: 65005,
    fetch: fetchImpl,
    print: (l) => printed.push(l),
    createServer: fakeCreateServer({
      callbackUrlFor: () => `/callback?code=${FAKE_CODE}&state=${stateFromPrinted(printed)}`,
    }),
  });

  const all = printed.join("\n");
  assert.equal(all.includes(FAKE_ACCESS_TOKEN), false);
  assert.equal(all.includes(FAKE_REFRESH_TOKEN), false);
  assert.equal(all.includes(FAKE_CODE), false);
  assert.equal(all.includes("client_secret"), false);
  // The authorize URL is what the user must open, so it is expected to be there.
  assert.match(all, /api\/v1\/authorize/);
});

test("the token-file error path does not echo the file contents", () => {
  const dir = tmp("fullread-auth-bad-");
  const path = join(dir, "token.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, `not json but contains ${FAKE_ACCESS_TOKEN}`);

  assert.throws(
    () => loadToken(path),
    (err) => {
      assert.equal(err.message.includes(FAKE_ACCESS_TOKEN), false);
      assert.match(err.message, /not valid JSON/);
      return true;
    },
  );
});

test("the checked-in auth fixture holds no live-looking credential", () => {
  const raw = readFileSync(new URL("./fixtures/auth-token-response.json", import.meta.url), "utf8");
  const json = JSON.parse(raw);
  assert.match(json.access_token, /^synthetic-/);
  assert.equal("client_secret" in json, false);
});
