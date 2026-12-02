import { generateKeyPairSync, randomUUID, sign, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { clearTokenCache } from "../src/api/client.js";
import { createHttpServer } from "../src/http.js";
import { setLogSink } from "../src/log.js";
import { clearLanguageCache } from "../src/tools/misc.js";
import { fakeJwt, mockFetch, path, standardRoutes, testConfig, type Route } from "./helpers.js";

/* MCP OAuth resource-server side of /mcp/oauth, against a mocked authorization server. Synthetic keys and users only. */

const ISSUER = "https://as.test";
const RESOURCE = "https://mcp.opensubtitles.com/mcp/oauth";
const KID = "test-key-1";
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
const other = generateKeyPairSync("ec", { namedCurve: "P-256" });

function jwt(claims: Record<string, unknown>, key: KeyObject = privateKey, kid = KID): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const input = `${b({ alg: "ES256", typ: "at+jwt", kid })}.${b(claims)}`;
  return `${input}.${sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }).toString("base64url")}`;
}

function accessToken(over: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  return jwt({ iss: ISSUER, sub: "4242", aud: RESOURCE, client_id: "https://client.test/meta.json", scope: "subtitles:download profile:read offline_access", iat: now, exp: now + 900, jti: randomUUID(), ...over });
}

let exchangeStatus = 200;
let downloadFailOnce = false;
const delegation = () => fakeJwt(Math.floor(Date.now() / 1000) + 900);
const asRoutes: Route[] = [
  (c) => (c.url.href === `${ISSUER}/.well-known/oauth-authorization-server` ? { body: { issuer: ISSUER, jwks_uri: `${ISSUER}/oauth/jwks` } } : undefined),
  (c) => (c.url.href === `${ISSUER}/oauth/jwks` ? { body: { keys: [{ ...publicKey.export({ format: "jwk" }), kid: KID, use: "sig", alg: "ES256" }] } } : undefined),
  (c) =>
    path("/oauth/exchange")(c)
      ? exchangeStatus === 200
        ? { body: { token: delegation(), base_url: "api.opensubtitles.com", user: { user_id: 4242 }, expires_in: 900 } }
        : { status: exchangeStatus, body: { message: "grant revoked" } }
      : undefined,
  (c) => {
    if (path("/download")(c) && downloadFailOnce) {
      downloadFailOnce = false;
      return { status: 401, body: { message: "token revoked" } };
    }
    return undefined;
  },
];
const api = mockFetch(standardRoutes(asRoutes));
const logs: string[] = [];
let base = "";
let close: () => Promise<void>;

beforeAll(async () => {
  setLogSink((l) => logs.push(l));
  const cfg = testConfig({ RATE_LIMIT_PER_MINUTE: "100000", HOST: "127.0.0.1", OAUTH_ISSUER: ISSUER });
  const s = createHttpServer({ config: cfg, fetch: api });
  close = s.close;
  await new Promise<void>((r) => s.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(s.server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await close();
  setLogSink((l) => process.stderr.write(l + "\n"));
});
beforeEach(() => {
  api.calls.length = 0;
  exchangeStatus = 200;
  downloadFailOnce = false;
  clearTokenCache();
  clearLanguageCache();
});

let rpcId = 1;
async function call(name: string, args: Record<string, unknown>, token?: string) {
  const res = await fetch(`${base}/mcp/oauth`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  });
  return { res, body: JSON.parse(await res.text()) };
}

describe("Protected Resource Metadata (RFC 9728)", () => {
  for (const p of ["/.well-known/oauth-protected-resource/mcp/oauth", "/.well-known/oauth-protected-resource"]) {
    it(`GET ${p}`, async () => {
      const res = await fetch(base + p);
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      const body = (await res.json()) as { scopes_supported: string[] };
      expect(body).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER], bearer_methods_supported: ["header"] });
      expect(body.scopes_supported).toEqual(["subtitles:download", "profile:read", "offline_access"]);
    });
  }
});

describe("/mcp/oauth challenges", () => {
  it("no token: 401 with resource_metadata and scope", async () => {
    const { res, body } = await call("search_subtitles", { query: "The Matrix" });
    expect(res.status).toBe(401);
    expect(body.error.code).toBe(-32001);
    const www = res.headers.get("www-authenticate")!;
    expect(www).toContain('resource_metadata="https://mcp.opensubtitles.com/.well-known/oauth-protected-resource/mcp/oauth"');
    expect(www).toContain('scope="subtitles:download profile:read offline_access"');
    expect(api.calls).toHaveLength(0);
  });
  it("ignores header credentials on the OAuth endpoint", async () => {
    const res = await fetch(`${base}/mcp/oauth`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenSubtitles-Token": fakeJwt(), "Api-Key": "test-key" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(401);
  });
  const bad: [string, () => string, string][] = [
    ["wrong audience (the anonymous /mcp)", () => accessToken({ aud: "https://mcp.opensubtitles.com/mcp" }), "not for this resource"],
    ["wrong issuer", () => accessToken({ iss: "https://evil.test" }), "wrong issuer"],
    ["expired", () => accessToken({ exp: Math.floor(Date.now() / 1000) - 3600 }), "expired"],
    ["signed by another key", () => jwt({ iss: ISSUER, sub: "1", aud: RESOURCE, exp: Math.floor(Date.now() / 1000) + 600 }, other.privateKey), "bad signature"],
    ["unknown kid", () => jwt({ iss: ISSUER, sub: "1", aud: RESOURCE, exp: Math.floor(Date.now() / 1000) + 600 }, privateKey, "nope"), "unknown signing key"],
    ["not a JWT", () => "opaque-token", "malformed"],
  ];
  for (const [label, token, reason] of bad) {
    it(`rejects a token: ${label}`, async () => {
      const { res } = await call("search_subtitles", { query: "x" }, token());
      expect(res.status).toBe(401);
      const www = res.headers.get("www-authenticate")!;
      expect(www).toContain('error="invalid_token"');
      expect(www).toContain(reason);
      expect(api.calls.some((c) => c.url.hostname === "api.test")).toBe(false);
    });
  }
});

describe("/mcp/oauth with a valid token", () => {
  it("the SDK client connects with the bearer token; search stays anonymous at the REST API", async () => {
    const token = accessToken();
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp/oauth`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    const client = new Client({ name: "oauth-e2e", version: "1" });
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toContain("download_subtitle");
    const s = await client.callTool({ name: "search_subtitles", arguments: { query: "The Matrix" } });
    expect(s.isError).toBeFalsy();
    await client.close();
    const search = api.calls.find((c) => path("/subtitles")(c))!;
    expect(search.headers.authorization).toBeUndefined();
    expect(api.calls.some((c) => path("/oauth/exchange")(c))).toBe(false);
  });

  it("download: exchanges once (server key, token in body), downloads with the delegation token, never passes the access token through", async () => {
    const token = accessToken();
    for (let i = 0; i < 2; i++) {
      const { res, body } = await call("download_subtitle", { file_id: 30 }, token);
      expect(res.status).toBe(200);
      expect(body.result.isError).toBeFalsy();
    }
    const ex = api.calls.filter((c) => path("/oauth/exchange")(c));
    expect(ex).toHaveLength(1);
    expect(ex[0]!.method).toBe("POST");
    expect(ex[0]!.body).toEqual({ access_token: token });
    expect(ex[0]!.headers["api-key"]).toBe(testConfig().apiKey);
    expect(ex[0]!.headers.authorization).toBeUndefined();
    const dl = api.calls.filter((c) => path("/download")(c));
    expect(dl).toHaveLength(2);
    for (const d of dl) {
      expect(d.headers.authorization).toMatch(/^Bearer /);
      expect(d.headers.authorization).not.toContain(token);
    }
    // The access token only ever travels in the exchange body.
    for (const c of api.calls.filter((c) => !path("/oauth/exchange")(c))) expect(JSON.stringify(c)).not.toContain(token);
    expect(logs.join("\n")).not.toContain(token);
  });

  it("get_user_info works with profile:read", async () => {
    const { res, body } = await call("get_user_info", {}, accessToken({ scope: "profile:read" }));
    expect(res.status).toBe(200);
    expect(body.result.structuredContent.remaining_downloads).toBe(18);
  });

  it("step-up: download without subtitles:download is 403 insufficient_scope", async () => {
    const { res } = await call("download_subtitle", { file_id: 30 }, accessToken({ scope: "profile:read" }));
    expect(res.status).toBe(403);
    const www = res.headers.get("www-authenticate")!;
    expect(www).toContain('error="insufficient_scope"');
    expect(www).toContain('scope="profile:read subtitles:download"');
    expect(api.calls.some((c) => path("/download")(c))).toBe(false);
  });

  it("a REST 401 (grant changed) re-exchanges once and retries", async () => {
    downloadFailOnce = true;
    const { body } = await call("download_subtitle", { file_id: 30 }, accessToken());
    expect(body.result.isError).toBeFalsy();
    expect(api.calls.filter((c) => path("/oauth/exchange")(c))).toHaveLength(2);
  });

  it("exchange 401 (grant revoked): tool error now, fresh 401 challenge on the next request", async () => {
    const token = accessToken();
    exchangeStatus = 401;
    const first = await call("download_subtitle", { file_id: 30 }, token);
    expect(first.body.result.isError).toBe(true);
    expect(first.body.result.content[0].text).toMatch(/revoked or has expired/);
    const next = await call("search_subtitles", { query: "x" }, token);
    expect(next.res.status).toBe(401);
    expect(next.res.headers.get("www-authenticate")).toContain("authorization revoked");
  });

  it("exchange 403 is a clear tool error", async () => {
    exchangeStatus = 403;
    const { body } = await call("download_subtitle", { file_id: 30 }, accessToken());
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/Reconnect the connector/);
  });
});

describe("the anonymous /mcp endpoint is unchanged", () => {
  it("never challenges", async () => {
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("www-authenticate")).toBeNull();
  });
});
