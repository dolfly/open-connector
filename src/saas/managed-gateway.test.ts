import type { CatalogStore } from "../catalog-store.ts";
import type { ResolvedCredential } from "../core/types.ts";
import type { IOAuthCredentialRefresher } from "../oauth/oauth-credential-refresh-service.ts";
import type { IManagedGatewayFlow } from "./managed-gateway.ts";

import { describe, expect, it } from "vitest";
import { ManagedClientResolver } from "../oauth/managed-client-resolver.ts";
import { InMemoryManagedClientStore } from "../oauth/managed-client-store.ts";
import { ManagedOAuthGateway, managedProviderConfigId } from "./managed-gateway.ts";
import { SaasError } from "./saas-client.ts";

function catalogFixture(): CatalogStore {
  const providers = [
    {
      service: "github",
      displayName: "GitHub",
      auth: [
        {
          type: "oauth2",
          authorizationUrl: "https://github.com/login/oauth/authorize",
          tokenUrl: "https://github.com/login/oauth/access_token",
          scopes: ["repo"],
          tokenEndpointAuthMethod: "client_secret_basic",
        },
      ],
      actions: [{ id: "github.list_repos", service: "github" }],
    },
    {
      service: "airtable",
      displayName: "Airtable",
      auth: [
        {
          type: "oauth2",
          authorizationUrl: "https://airtable.com/oauth2/v1/authorize",
          tokenUrl: "https://airtable.com/oauth2/v1/token",
          scopes: ["schema.bases:read"],
          tokenEndpointAuthMethod: "none",
          pkce: { method: "S256" },
        },
      ],
      actions: [{ id: "airtable.list_records", service: "airtable" }],
    },
  ];
  const actionsById = new Map([
    ["github.list_repos", { id: "github.list_repos", service: "github" }],
    ["airtable.list_records", { id: "airtable.list_records", service: "airtable" }],
  ]);
  return { providers, actionsById } as unknown as CatalogStore;
}

function oauthCredential(): ResolvedCredential {
  return {
    authType: "oauth2",
    accessToken: "access",
    tokenType: "Bearer",
    refreshToken: "refresh",
    profile: { accountId: "account", displayName: "User", grantedScopes: [] },
    metadata: {},
  };
}

const passthroughRefresher: IOAuthCredentialRefresher = {
  refresh: async (service, credential) => ({ ...credential }),
};

function gateway(
  store: InMemoryManagedClientStore,
  flow: IManagedGatewayFlow = {
    start: async () => ({ id: "r", authorizationUrl: "https://provider/auth", expiresAt: "later" }),
  },
) {
  const resolver = new ManagedClientResolver({
    catalog: catalogFixture(),
    clients: store,
    origin: "https://gateway.example",
  });
  return new ManagedOAuthGateway({
    catalog: catalogFixture(),
    resolver,
    projectId: "project",
    proxyAvailable: (service: string) => service === "github",
    flow,
  });
}

describe("managed OAuth gateway", () => {
  it("discovers hosted providers without leaking any client secret", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "top-secret" });
    const discovery = await gateway(store).discover();

    expect(discovery.projectId).toBe("project");
    expect(discovery.providerConfigs).toHaveLength(1);
    const [config] = discovery.providerConfigs;
    expect(config).toMatchObject({
      id: "managed:github",
      service: "github",
      displayName: "GitHub",
      callbackUrl: "https://gateway.example/oauth/callback",
      effectiveScopes: ["repo"],
      actionIds: ["github.list_repos"],
      proxyAvailable: true,
    });
    expect(JSON.stringify(discovery)).not.toContain("top-secret");
    expect(JSON.stringify(discovery)).not.toContain("clientSecret");
  });

  it("exposes the managed coverage list signal", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "airtable", clientId: "client", clientSecret: "", tokenEndpointAuthMethod: "none" });
    await expect(gateway(store).coverage()).resolves.toEqual(
      new Map([
        ["github", false],
        ["airtable", true],
      ]),
    );
  });

  it("starts a link using the hosted client and returns an initiated request", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "secret" });
    const flow: IManagedGatewayFlow = {
      start: async () => ({
        id: "request-1",
        authorizationUrl: "https://gateway.example/oauth/complete?request=request-1",
        expiresAt: "later",
      }),
    };
    const request = await gateway(store, flow).createLink({
      providerConfigId: "managed:github",
      userId: "user-1",
      alias: "connect-1",
      returnUri: "https://client.example/callback",
    });

    expect(request).toMatchObject({
      id: "request-1",
      status: "initiated",
      projectId: "project",
      providerConfigId: "managed:github",
      externalUserId: "user-1",
      service: "github",
      alias: "connect-1",
      connectedAccountId: null,
    });
    expect(request.authorizationUrl).toBe("https://gateway.example/oauth/complete?request=request-1");
  });

  it("rejects an unknown provider config and an insecure return URI", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "secret" });
    const g = gateway(store);
    await expect(
      g.createLink({ providerConfigId: "managed:missing", userId: "u", alias: "a", returnUri: "https://c/cb" }),
    ).rejects.toBeInstanceOf(SaasError);
    await expect(
      g.createLink({ providerConfigId: "managed:github", userId: "u", alias: "a", returnUri: "http://insecure/cb" }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("fails fast when the flow is not configured", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "secret" });
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: store,
      origin: "https://gateway.example",
    });
    const g = new ManagedOAuthGateway({ catalog: catalogFixture(), resolver, projectId: "project" });
    await expect(
      g.createLink({ providerConfigId: "managed:github", userId: "u", alias: "a", returnUri: "https://c/cb" }),
    ).rejects.toMatchObject({ code: "oauth_source_unavailable", status: 503 });
  });

  it("centrally refreshes an OAuth credential through the injected refresher", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "secret" });
    const refreshed = oauthCredential();
    const refresher: IOAuthCredentialRefresher = {
      refresh: async (service, credential) => ({ ...credential, accessToken: `refreshed-${service}` }),
    };
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: store,
      origin: "https://gateway.example",
    });
    const g = new ManagedOAuthGateway({ catalog: catalogFixture(), resolver, projectId: "project", refresher });
    const result = await g.refresh("github", oauthCredential());
    expect(result).toMatchObject({ accessToken: "refreshed-github" });
    void refreshed;
  });

  it("fails a central refresh when the service has no hosted client", async () => {
    const store = new InMemoryManagedClientStore();
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: store,
      origin: "https://gateway.example",
    });
    const g = new ManagedOAuthGateway({
      catalog: catalogFixture(),
      resolver,
      projectId: "project",
      refresher: passthroughRefresher,
    });
    await expect(g.refresh("airtable", oauthCredential())).rejects.toBeInstanceOf(SaasError);
  });

  it("rejects a non-OAuth credential for central refresh", async () => {
    const store = new InMemoryManagedClientStore();
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: store,
      origin: "https://gateway.example",
    });
    const g = new ManagedOAuthGateway({
      catalog: catalogFixture(),
      resolver,
      projectId: "project",
      refresher: passthroughRefresher,
    });
    await expect(
      g.refresh("github", {
        authType: "api_key",
        apiKey: "k",
        values: {},
        profile: { accountId: "a", displayName: "d", grantedScopes: [] },
        metadata: {},
      }),
    ).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("builds stable provider config ids", () => {
    expect(managedProviderConfigId("github")).toBe("managed:github");
  });
});
