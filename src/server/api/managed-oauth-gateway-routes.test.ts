import type { OAuth2AuthDefinition, ProviderDefinition } from "../../core/types.ts";
import type { ProviderOAuthRuntime } from "../../oauth/oauth-token.ts";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "../../catalog-store.ts";
import { ProviderLoader } from "../../providers/provider-loader.ts";
import { createConnectApp } from "../connect-app.ts";
import { TransitFileService } from "../files/transit-files.ts";
import { PlainTextSecretCodec } from "../secrets/secret-codec-core.ts";
import { SqliteRuntimeDatabase } from "../storage/sqlite/runtime-store.ts";

const projectKey = "test-project-key";
const databases: SqliteRuntimeDatabase[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
});

function oauth2(
  service: string,
  authorizationUrl: string,
  tokenUrl: string,
  options: Partial<OAuth2AuthDefinition> = {},
): ProviderDefinition {
  return {
    service,
    displayName: service,
    categories: [],
    authTypes: ["oauth2"],
    auth: [
      {
        type: "oauth2",
        authorizationUrl,
        tokenUrl,
        scopes: ["read", "write"],
        tokenEndpointAuthMethod: "client_secret_post",
        ...options,
      },
    ],
    actions: [],
  };
}

async function setup(
  seedManaged = true,
): Promise<{ app: Awaited<ReturnType<typeof createConnectApp>>["app"]; database: SqliteRuntimeDatabase }> {
  const database = new SqliteRuntimeDatabase(":memory:", { secretCodec: new PlainTextSecretCodec() });
  databases.push(database);
  if (seedManaged) {
    await database.managedClientStore.upsert({
      service: "github",
      clientId: "gh-client-id",
      clientSecret: "gh-secret",
    });
  }
  const providers = [
    oauth2("github", "https://github.example/authorize", "https://github.example/token"),
    oauth2("airtable", "https://airtable.example/authorize", "https://airtable.example/token", {
      tokenEndpointAuthMethod: "none",
    }),
  ];
  const refreshAccessToken = vi.fn<NonNullable<ProviderOAuthRuntime["refreshAccessToken"]>>(async () => ({
    accessToken: "fresh",
    tokenType: "Bearer",
    metadata: {},
  }));
  const { app } = await createConnectApp({
    adminToken: "test-admin",
    catalog: createCatalogStore(providers),
    runtimeDatabase: database,
    providerLoader: new ProviderLoader({
      github: async () => ({ executors: {}, oauth: { refreshAccessToken } }),
    }),
    transitFiles: new TransitFileService({
      rootDir: ".tmp/managed-oauth-gateway-tests",
      publicOrigin: "http://localhost:3000",
      ttlSeconds: 60,
      maxBytes: 1024,
    }),
    publicOrigin: "http://localhost:3000",
    secretCodec: new PlainTextSecretCodec(),
    managedOAuthGateway: { projectId: "test-project", projectKey },
  });
  return { app, database };
}

const authed = (token: string) => ({ authorization: `Bearer ${token}` });

describe("managed OAuth gateway HTTP routes", () => {
  it("rejects a missing or wrong project API key without running managed logic", async () => {
    const { app } = await setup();

    const missing = await app.request("/v1/saas/oauth/provider-configs");
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({
      error: { code: "unauthorized", message: "A valid project API key is required." },
    });

    const wrong = await app.request("/v1/saas/oauth/provider-configs", {
      headers: authed("wrong-key"),
    });
    expect(wrong.status).toBe(401);
    // The gateway holds a hosted github client; a 401 (not a discovery payload) proves
    // the handler never ran.
    expect(await wrong.json()).toEqual({
      error: { code: "unauthorized", message: "A valid project API key is required." },
    });
  });

  it("returns the SaaS discovery envelope without leaking client secrets", async () => {
    const { app } = await setup();

    const response = await app.request("/v1/saas/oauth/provider-configs", { headers: authed(projectKey) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data.projectId).toBe("test-project");
    expect(body.data.providerConfigs).toHaveLength(1);
    expect(body.data.providerConfigs[0]).toMatchObject({
      id: "managed:github",
      service: "github",
      displayName: "github",
      callbackUrl: "http://localhost:3000/oauth/callback",
      effectiveScopes: ["read", "write"],
      proxyAvailable: false,
    });
    expect(JSON.stringify(body)).not.toContain("gh-secret");
  });

  it("returns the managed coverage signal", async () => {
    const { app } = await setup();

    const response = await app.request("/v1/saas/oauth/coverage", { headers: authed(projectKey) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data).toEqual({ github: true, airtable: false });
  });

  it("starts a hosted-client link through the existing OAuth flow", async () => {
    const { app } = await setup();

    const response = await app.request("/v1/saas/connected-accounts/link", {
      method: "POST",
      headers: { ...authed(projectKey), "content-type": "application/json" },
      body: JSON.stringify({
        providerConfigId: "managed:github",
        userId: "user-1",
        alias: "my-github",
        returnUri: "https://console.example/callback",
      }),
    });
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({
      status: "initiated",
      projectId: "test-project",
      providerConfigId: "managed:github",
      externalUserId: "user-1",
      service: "github",
      alias: "my-github",
      connectedAccountId: null,
      errorCode: null,
    });
    const authorizationUrl = new URL(body.data.authorizationUrl);
    expect(authorizationUrl.origin).toBe("https://github.example");
    expect(authorizationUrl.searchParams.get("client_id")).toBe("gh-client-id");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe("http://localhost:3000/oauth/callback");
    expect(authorizationUrl.searchParams.get("state")).toBeTruthy();
  });

  it("rejects a link request missing required fields", async () => {
    const { app } = await setup();

    const response = await app.request("/v1/saas/connected-accounts/link", {
      method: "POST",
      headers: { ...authed(projectKey), "content-type": "application/json" },
      body: JSON.stringify({ providerConfigId: "managed:github", alias: "my-github" }),
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe("invalid_input");
  });

  it("maps an invalid connection name to a 400 instead of a gateway failure", async () => {
    const { app } = await setup();

    const response = await app.request("/v1/saas/connected-accounts/link", {
      method: "POST",
      headers: { ...authed(projectKey), "content-type": "application/json" },
      body: JSON.stringify({
        providerConfigId: "managed:github",
        userId: "user-1",
        alias: "not a valid name",
        returnUri: "https://console.example/callback",
      }),
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe("invalid_input");
  });

  it("refreshes a managed credential through the hosted client", async () => {
    const { app } = await setup();

    const response = await app.request("/v1/saas/oauth/refresh", {
      method: "POST",
      headers: { ...authed(projectKey), "content-type": "application/json" },
      body: JSON.stringify({
        service: "github",
        credential: {
          authType: "oauth2",
          accessToken: "old-token",
          tokenType: "Bearer",
          refreshToken: "refresh-token",
          profile: { accountId: "user", displayName: "User", grantedScopes: [] },
          metadata: { oauthClientConfig: { clientId: "gh-client-id", clientSecret: "gh-secret" } },
        },
      }),
    });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.success).toBe(true);
    expect(body.data).toMatchObject({ authType: "oauth2", accessToken: "fresh" });
  });

  it("refuses to centrally refresh a non-OAuth credential", async () => {
    const { app } = await setup();

    const response = await app.request("/v1/saas/oauth/refresh", {
      method: "POST",
      headers: { ...authed(projectKey), "content-type": "application/json" },
      body: JSON.stringify({
        service: "github",
        credential: { authType: "api_key", apiKey: "key", values: {}, profile: {}, metadata: {} },
      }),
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error.code).toBe("invalid_input");
  });

  it("reports a missing hosted client as a configuration error", async () => {
    const { app } = await setup(false);

    const response = await app.request("/v1/saas/oauth/provider-configs", { headers: authed(projectKey) });
    // No hosted client: discovery returns an empty provider list rather than erroring.
    expect(response.status).toBe(200);
    expect((await response.json()).data.providerConfigs).toEqual([]);

    const link = await app.request("/v1/saas/connected-accounts/link", {
      method: "POST",
      headers: { ...authed(projectKey), "content-type": "application/json" },
      body: JSON.stringify({
        providerConfigId: "managed:github",
        userId: "user-1",
        alias: "My GitHub",
        returnUri: "https://console.example/callback",
      }),
    });
    expect(link.status).toBe(400);
    expect((await link.json()).error.code).toBe("oauth_source_configuration_error");
  });
});
