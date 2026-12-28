import type { OAuth2AuthDefinition, ProviderDefinition } from "../../core/types.ts";

import { afterEach, describe, expect, it } from "vitest";
import { createCatalogStore } from "../../catalog-store.ts";
import { ProviderLoader } from "../../providers/provider-loader.ts";
import { SaasClient, SaasError } from "../../saas/saas-client.ts";
import { createConnectApp } from "../connect-app.ts";
import { TransitFileService } from "../files/transit-files.ts";
import { PlainTextSecretCodec } from "../secrets/secret-codec-core.ts";
import { SqliteRuntimeDatabase } from "../storage/sqlite/runtime-store.ts";

/**
 * TO independent verification for DO-772 (managed OAuth gateway HTTP wiring).
 *
 * Unlike managed-oauth-gateway-routes.test.ts (dev-authored, raw HTTP against
 * the routes), these cases exercise the gateway the way a thin client does:
 * through the stock `SaasClient` with only `baseUrl` pointed at the gateway,
 * plus mount-gating and auth-bypass regression checks.
 */

const projectKey = "to-project-key";
const gatewayBaseUrl = "https://example.com";
const databases: SqliteRuntimeDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function oauth2(service: string, authorizationUrl: string, tokenUrl: string): ProviderDefinition {
  const auth: OAuth2AuthDefinition = {
    type: "oauth2",
    authorizationUrl,
    tokenUrl,
    scopes: ["read", "write"],
    tokenEndpointAuthMethod: "client_secret_post",
  };
  return { service, displayName: service, categories: [], authTypes: ["oauth2"], auth: [auth], actions: [] };
}

type ConnectAppInstance = Awaited<ReturnType<typeof createConnectApp>>["app"];

async function setup(mountGateway: boolean): Promise<ConnectAppInstance> {
  const database = new SqliteRuntimeDatabase(":memory:", { secretCodec: new PlainTextSecretCodec() });
  databases.push(database);
  await database.managedClientStore.upsert({
    service: "github",
    clientId: "gh-client-id",
    clientSecret: "gh-secret",
  });
  const { app } = await createConnectApp({
    adminToken: "to-admin",
    catalog: createCatalogStore([oauth2("github", "https://github.example/authorize", "https://github.example/token")]),
    runtimeDatabase: database,
    providerLoader: new ProviderLoader({}),
    transitFiles: new TransitFileService({
      rootDir: ".tmp/managed-oauth-gateway-to-tests",
      publicOrigin: "http://localhost:3000",
      ttlSeconds: 60,
      maxBytes: 1024,
    }),
    publicOrigin: "http://localhost:3000",
    secretCodec: new PlainTextSecretCodec(),
    managedOAuthGateway: mountGateway ? { projectId: "to-project", projectKey } : undefined,
  });
  return app;
}

/** Drives the stock SaasClient against the in-process app; only baseUrl is set. */
function saasClientFor(app: ConnectAppInstance): SaasClient {
  return new SaasClient(async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    return app.request(url.pathname + url.search, {
      method: init?.method ?? "GET",
      headers,
      body: init?.body as string | undefined,
    });
  });
}

describe("managed OAuth gateway mounting (TO)", () => {
  it("serves nothing under /v1/saas when no project key is configured, without weakening other auth", async () => {
    const app = await setup(false);

    const response = await app.request("/v1/saas/oauth/provider-configs");
    expect(response.status).toBe(404);

    // The isPublicPath exemption for /v1/saas must not bleed into the rest of /v1.
    const admin = await app.request("/v1/connections");
    expect(admin.status).toBe(401);
  });

  it("does not treat lookalike prefixes as the gateway, and the bare /v1/saas root runs no managed logic", async () => {
    const app = await setup(true);

    // Unknown paths 404 through the main app; a lookalike prefix never reaches
    // the gateway's project-key surface.
    const lookalike = await app.request("/v1/saasfoo", { headers: { authorization: `Bearer ${projectKey}` } });
    expect(lookalike.status).toBe(404);

    const root = await app.request("/v1/saas", { headers: { authorization: `Bearer ${projectKey}` } });
    expect(root.status).toBe(404);
  });
});

describe("managed OAuth gateway through the stock SaasClient (TO)", () => {
  it("discovers hosted provider configs with only baseUrl pointed at the gateway", async () => {
    const app = await setup(true);
    const client = saasClientFor(app);

    const discovery = await client.discover({ baseUrl: gatewayBaseUrl, apiKey: projectKey });
    expect(discovery.projectId).toBe("to-project");
    expect(discovery.providerConfigs).toHaveLength(1);
    expect(discovery.providerConfigs[0]).toMatchObject({ id: "managed:github", service: "github" });
  });

  it("rejects a wrong project key before any managed logic runs", async () => {
    const app = await setup(true);
    const client = saasClientFor(app);

    const failure = await client
      .discover({ baseUrl: gatewayBaseUrl, apiKey: "wrong-key" })
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SaasError);
    expect((failure as SaasError).code).not.toBe("oauth_source_protocol_error");
  });

  it("documents the createLink authorization-URL origin gap for self-hosted topologies", async () => {
    const app = await setup(true);
    const client = saasClientFor(app);

    // The gateway returns the provider-direct authorization URL
    // (https://github.example/authorize?...), which is correct for a self-hosted
    // gateway whose thin client (multica) redirects the user straight to the
    // provider. The stock SaasClient, written for the OOMOL hosted service that
    // bounces authorize URLs on its own origin, rejects any origin other than
    // baseUrl. Track this known cross-layer gap: either the gateway grows a
    // same-origin authorize bounce endpoint or the client relaxes the check for
    // self-hosted projects.
    const failure = await client
      .createLink(
        { baseUrl: gatewayBaseUrl, apiKey: projectKey, projectId: "to-project", id: "to-project-id" },
        {
          providerConfigId: "managed:github",
          externalUserId: "user-1",
          alias: "my-github",
          returnUri: "https://console.example/callback",
        },
      )
      .then(() => undefined)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SaasError);
    expect((failure as SaasError).code).toBe("oauth_source_protocol_error");

    // The gateway-side response itself is contract-conformant; only the
    // client-side origin guard rejects it.
    const raw = await app.request("/v1/saas/connected-accounts/link", {
      method: "POST",
      headers: { "authorization": `Bearer ${projectKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        providerConfigId: "managed:github",
        userId: "user-1",
        alias: "my-github",
        returnUri: "https://console.example/callback",
      }),
    });
    expect(raw.status).toBe(200);
    const body = await raw.json();
    expect(body.success).toBe(true);
    expect(new URL(body.data.authorizationUrl).origin).toBe("https://github.example");
  });
});

describe("managed OAuth gateway request validation (TO)", () => {
  it("maps a malformed JSON body to the SaaS error envelope with 400", async () => {
    const app = await setup(true);

    const response = await app.request("/v1/saas/connected-accounts/link", {
      method: "POST",
      headers: { "authorization": `Bearer ${projectKey}`, "content-type": "application/json" },
      body: "{not json",
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe("invalid_json");
    expect(typeof body.error.message).toBe("string");
  });

  it("rejects a non-bearer authorization scheme", async () => {
    const app = await setup(true);

    const response = await app.request("/v1/saas/oauth/provider-configs", {
      headers: { authorization: `Token ${projectKey}` },
    });
    expect(response.status).toBe(401);
  });

  it("rejects an oversized body with the SaaS error envelope", async () => {
    const app = await setup(true);

    const response = await app.request("/v1/saas/connected-accounts/link", {
      method: "POST",
      headers: { "authorization": `Bearer ${projectKey}`, "content-type": "application/json" },
      body: JSON.stringify({ pad: "x".repeat(20 * 1024) }),
    });
    expect(response.status).toBe(413);
    const body = await response.json();
    expect(body.error.code).toBe("payload_too_large");
  });
});
