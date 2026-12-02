import { createPublicKey, verify, type JsonWebKey, type KeyObject } from "node:crypto";
import type { FetchFn } from "./api/client.js";
import { USER_AGENT } from "./config.js";
import { log, registerSecret } from "./log.js";

/**
 * MCP authorization (OAuth 2.1, resource server side) for the /mcp/oauth endpoint.
 *
 * The authorization server is www.opensubtitles.com. This module publishes the
 * Protected Resource Metadata (RFC 9728), builds the 401/403 challenges and
 * validates access tokens locally (JWKS, iss, aud, exp, scope). The access token
 * is never sent to the REST API as a bearer token (no token passthrough): the API
 * client trades it for a short-lived delegation token at /api/v1/oauth/exchange.
 */

export const SCOPE_DOWNLOAD = "subtitles:download";
export const SCOPE_PROFILE = "profile:read";
export const SCOPE_OFFLINE = "offline_access";
export const SCOPES_SUPPORTED = [SCOPE_DOWNLOAD, SCOPE_PROFILE, SCOPE_OFFLINE];

/** Scopes a tool call needs; any one of them is enough. Tools not listed need none. */
export const TOOL_SCOPES: Record<string, string[]> = {
  download_subtitle: [SCOPE_DOWNLOAD],
  get_user_info: [SCOPE_PROFILE, SCOPE_DOWNLOAD],
};

export interface OAuthConfig {
  /** Authorization server issuer, e.g. https://www.opensubtitles.com */
  issuer: string;
  /** Canonical URI of the protected MCP endpoint; the token's aud must equal it. */
  resource: string;
  /** Path of the protected endpoint on this server, e.g. /mcp/oauth */
  path: string;
  /** Public URL of this server, for the resource_metadata link. */
  publicUrl: string;
}

/** A validated access token. Only what the server needs; the token itself is a registered secret. */
export interface OAuthGrant {
  accessToken: string;
  sub: string;
  clientId?: string;
  jti?: string;
  scopes: string[];
  /** Access token expiry, ms since epoch. */
  expiresAt: number;
}

export function metadataPath(cfg: OAuthConfig): string {
  return `/.well-known/oauth-protected-resource${cfg.path}`;
}

/** RFC 9728 Protected Resource Metadata. */
export function protectedResourceMetadata(cfg: OAuthConfig) {
  return {
    resource: cfg.resource,
    authorization_servers: [cfg.issuer],
    scopes_supported: SCOPES_SUPPORTED,
    bearer_methods_supported: ["header"],
    resource_name: "OpenSubtitles MCP Server",
    resource_documentation: "https://github.com/opensubtitles/mcp.opensubtitles.com#readme",
  };
}

/** WWW-Authenticate value for a 401 (no or bad token) or 403 (insufficient scope). */
export function challenge(cfg: OAuthConfig, o: { error?: "invalid_token" | "insufficient_scope"; description?: string; scope?: string[] } = {}): string {
  const parts = [`resource_metadata="${cfg.publicUrl}${metadataPath(cfg)}"`, `scope="${(o.scope ?? SCOPES_SUPPORTED).join(" ")}"`];
  if (o.error) parts.push(`error="${o.error}"`);
  if (o.description) parts.push(`error_description="${o.description.replace(/["\\]/g, "")}"`);
  return `Bearer ${parts.join(", ")}`;
}

export class TokenError extends Error {
  constructor(readonly description: string) {
    super(description);
    this.name = "TokenError";
  }
}

/* ---- grants the REST API reported as revoked (so the next request gets a fresh 401) ---- */

const revoked = new Map<string, number>();

export function markRevoked(grant: OAuthGrant): void {
  const now = Date.now();
  for (const [k, exp] of revoked) if (exp < now) revoked.delete(k);
  revoked.set(grant.jti ?? grant.accessToken, grant.expiresAt);
}

function isRevoked(grant: OAuthGrant): boolean {
  return revoked.has(grant.jti ?? grant.accessToken);
}

/* ---- JWT validation ---- */

const ALGS: Record<string, { hash: string; ec?: boolean }> = {
  ES256: { hash: "sha256", ec: true },
  ES384: { hash: "sha384", ec: true },
  RS256: { hash: "sha256" },
  PS256: { hash: "sha256" },
};

interface Jwk extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

const METADATA_TTL_MS = 3_600_000;
const JWKS_TTL_MS = 600_000;
const JWKS_MIN_REFRESH_MS = 30_000;
const SKEW_S = 60;

export class TokenVerifier {
  private jwksUri?: { value: string; at: number };
  private keys = new Map<string, KeyObject>();
  private keysAt = 0;
  private fetching?: Promise<void>;

  constructor(
    private readonly cfg: OAuthConfig,
    private readonly fetchFn: FetchFn = (i, init) => fetch(i, init),
  ) {}

  private async getJson(url: string): Promise<unknown> {
    const res = await this.fetchFn(url, { headers: { Accept: "application/json", "User-Agent": USER_AGENT }, signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  private async discoverJwksUri(): Promise<string> {
    if (this.jwksUri && Date.now() - this.jwksUri.at < METADATA_TTL_MS) return this.jwksUri.value;
    const meta = (await this.getJson(`${this.cfg.issuer}/.well-known/oauth-authorization-server`)) as { issuer?: string; jwks_uri?: string };
    if (meta.issuer !== this.cfg.issuer) throw new Error("issuer mismatch in AS metadata");
    if (!meta.jwks_uri || !meta.jwks_uri.startsWith("https://")) throw new Error("no https jwks_uri in AS metadata");
    this.jwksUri = { value: meta.jwks_uri, at: Date.now() };
    return meta.jwks_uri;
  }

  private async refreshKeys(): Promise<void> {
    this.fetching ??= (async () => {
      try {
        const jwks = (await this.getJson(await this.discoverJwksUri())) as { keys?: Jwk[] };
        const next = new Map<string, KeyObject>();
        for (const k of jwks.keys ?? []) {
          if (k.use && k.use !== "sig") continue;
          try {
            next.set(k.kid ?? "", createPublicKey({ key: k, format: "jwk" }));
          } catch {
            /* unsupported key type */
          }
        }
        this.keys = next;
        this.keysAt = Date.now();
      } catch (err) {
        log("warn", "oauth jwks fetch failed", { event: "oauth.jwks_error", reason: err instanceof Error ? err.message : "unknown" });
        this.keysAt = Date.now(); // back off before the next try
      } finally {
        this.fetching = undefined;
      }
    })();
    return this.fetching;
  }

  private async key(kid: string): Promise<KeyObject | undefined> {
    const age = Date.now() - this.keysAt;
    if (age > JWKS_TTL_MS || (!this.keys.has(kid) && age > JWKS_MIN_REFRESH_MS)) await this.refreshKeys();
    return this.keys.get(kid) ?? (kid === "" && this.keys.size === 1 ? [...this.keys.values()][0] : undefined);
  }

  /** Validates a bearer access token for this resource. Throws TokenError with a client-safe reason. */
  async verify(token: string): Promise<OAuthGrant> {
    registerSecret(token);
    const parts = token.split(".");
    if (parts.length !== 3) throw new TokenError("malformed token");
    let header: { alg?: string; kid?: string; typ?: string };
    let claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    } catch {
      throw new TokenError("malformed token");
    }
    const alg = ALGS[header.alg ?? ""];
    if (!alg) throw new TokenError("unsupported token algorithm");
    const key = await this.key(header.kid ?? "");
    if (!key) throw new TokenError("unknown signing key");
    const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
    const sig = Buffer.from(parts[2]!, "base64url");
    const ok =
      header.alg === "PS256"
        ? verify(alg.hash, signed, { key, padding: 6 /* RSA_PKCS1_PSS_PADDING */, saltLength: 32 }, sig)
        : verify(alg.hash, signed, alg.ec ? { key, dsaEncoding: "ieee-p1363" } : key, sig);
    if (!ok) throw new TokenError("bad signature");

    const now = Math.floor(Date.now() / 1000);
    if (claims.iss !== this.cfg.issuer) throw new TokenError("wrong issuer");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.cfg.resource)) throw new TokenError("token is not for this resource");
    if (typeof claims.exp !== "number" || claims.exp + SKEW_S < now) throw new TokenError("token expired");
    if (typeof claims.nbf === "number" && claims.nbf - SKEW_S > now) throw new TokenError("token not yet valid");
    if (typeof claims.sub !== "string" && typeof claims.sub !== "number") throw new TokenError("token has no subject");
    const scope = typeof claims.scope === "string" ? claims.scope : Array.isArray(claims.scp) ? claims.scp.join(" ") : "";

    const grant: OAuthGrant = {
      accessToken: token,
      sub: String(claims.sub),
      clientId: typeof claims.client_id === "string" ? claims.client_id : undefined,
      jti: typeof claims.jti === "string" ? claims.jti : undefined,
      scopes: scope.split(" ").filter(Boolean),
      expiresAt: claims.exp * 1000,
    };
    if (isRevoked(grant)) throw new TokenError("authorization revoked");
    return grant;
  }
}

/** Tool names called in a JSON-RPC message or batch. */
export function calledTools(body: unknown): string[] {
  const msgs = Array.isArray(body) ? body : [body];
  const out: string[] = [];
  for (const m of msgs) {
    const msg = m as { method?: unknown; params?: { name?: unknown } } | null;
    if (msg?.method === "tools/call" && typeof msg.params?.name === "string") out.push(msg.params.name);
  }
  return out;
}

/** Scopes missing for the called tools, or [] when the grant covers them. */
export function missingScopes(grant: OAuthGrant, tools: string[]): string[] {
  const missing = new Set<string>();
  for (const t of tools) {
    const need = TOOL_SCOPES[t];
    if (need && !need.some((s) => grant.scopes.includes(s))) missing.add(need[0]!);
  }
  return [...missing];
}
