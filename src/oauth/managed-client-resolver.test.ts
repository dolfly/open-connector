import type { CatalogStore } from "../catalog-store.ts";

import { describe, expect, it } from "vitest";
import { ManagedClientResolver } from "./managed-client-resolver.ts";
import { InMemoryManagedClientStore } from "./managed-client-store.ts";
import { ManagedClientError } from "./managed-client-store.ts";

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
    {
      service: "noauth",
      displayName: "No Auth",
      auth: [{ type: "no_auth" }],
      actions: [],
    },
  ];
  const actionsById = new Map([
    ["github.list_repos", { id: "github.list_repos", service: "github" }],
    ["airtable.list_records", { id: "airtable.list_records", service: "airtable" }],
  ]);
  return { providers, actionsById } as unknown as CatalogStore;
}

describe("managed client resolver", () => {
  it("reports the coverage list for OAuth providers only", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "secret" });
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: store,
      origin: "https://gateway.example/",
    });
    await expect(resolver.coverage()).resolves.toEqual(
      new Map([
        ["github", true],
        ["airtable", false],
      ]),
    );
  });

  it("resolves a hosted confidential client into an OAuth client config", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "secret", requestedScopes: ["repo"] });
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: store,
      origin: "https://gateway.example",
    });
    await expect(resolver.resolveSnapshot("github")).resolves.toMatchObject({
      service: "github",
      clientId: "client",
      clientSecret: "secret",
      requestedScopes: ["repo"],
    });
  });

  it("requires a secret for a confidential hosted client", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "" });
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: store,
      origin: "https://gateway.example",
    });
    await expect(resolver.resolveSnapshot("github")).rejects.toMatchObject({ code: "managed_client_missing_secret" });
  });

  it("accepts a secret-less PKCE public client", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "airtable", clientId: "client", clientSecret: "", tokenEndpointAuthMethod: "none" });
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: store,
      origin: "https://gateway.example",
    });
    await expect(resolver.resolveSnapshot("airtable")).resolves.toMatchObject({ clientSecret: "" });
  });

  it("fails to resolve a provider without a hosted client", async () => {
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: new InMemoryManagedClientStore(),
      origin: "https://gateway.example",
    });
    await expect(resolver.resolveSnapshot("airtable")).rejects.toBeInstanceOf(ManagedClientError);
  });

  it("derives effective scopes and the gateway callback URL", async () => {
    const resolver = new ManagedClientResolver({
      catalog: catalogFixture(),
      clients: new InMemoryManagedClientStore(),
      origin: "https://gateway.example",
    });
    expect(resolver.callbackUrl("github")).toBe("https://gateway.example/oauth/callback");
    expect(resolver.effectiveScopes("github")).toEqual(["repo"]);
  });
});
