import type { IConnectionStore, StoredConnection } from "../connection-store.ts";
import type { ProviderDefinition, ResolvedCredential } from "../core/types.ts";
import type { IProviderLoader } from "../providers/provider-loader.ts";
import type { IOAuthClientConfigStore, OAuthClientConfig } from "./oauth-client-config-service.ts";
import type { IOAuthStateStore, OAuthAuthorizationState } from "./oauth-flow-service.ts";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createCatalogStore } from "../catalog-store.ts";
import { ConnectionService } from "../connection-service.ts";
import { provider as airtable } from "../providers/airtable/definition.ts";
import { provider as asana } from "../providers/asana/definition.ts";
import { provider as attio } from "../providers/attio/definition.ts";
import { provider as calendly } from "../providers/calendly/definition.ts";
import { provider as canva } from "../providers/canva/definition.ts";
import { provider as canvaCn } from "../providers/canva_cn/definition.ts";
import { provider as coinbase } from "../providers/coinbase/definition.ts";
import { provider as datadog } from "../providers/datadog/definition.ts";
import { provider as excel } from "../providers/excel/definition.ts";
import { provider as figma } from "../providers/figma/definition.ts";
import { provider as gitlab } from "../providers/gitlab/definition.ts";
import { provider as hubspot } from "../providers/hubspot/definition.ts";
import { provider as indeed } from "../providers/indeed/definition.ts";
import { provider as mercadoLivre } from "../providers/mercado_livre/definition.ts";
import { provider as microsoftTodo } from "../providers/microsoft_todo/definition.ts";
import { provider as monday } from "../providers/monday/definition.ts";
import { provider as okta } from "../providers/okta/definition.ts";
import { provider as salesforce } from "../providers/salesforce/definition.ts";
import { provider as trello } from "../providers/trello/definition.ts";
import { provider as twitter } from "../providers/twitter/definition.ts";

// canva..monday were switched in the first DO-766 round and reverted after cross-check;
// they stay here as negative controls so a re-switch without evidence fails loudly.
import { SqliteRuntimeDatabase } from "../server/storage/sqlite/runtime-store.ts";
import { readOAuthClientEnvironment } from "./oauth-client-config-environment.ts";
import { OAuthClientConfigService } from "./oauth-client-config-service.ts";
import { OAuthFlowService } from "./oauth-flow-service.ts";

/**
 * DO-766 acceptance evidence (test-owned, independent of the implementation PR):
 * a provider declared as an OAuth public client (`tokenEndpointAuthMethod: "none"`
 * + PKCE S256) must complete the authorization flow with a client id alone —
 * `normalizeConfig` accepts an empty client secret, the authorize URL carries the
 * PKCE challenge, and the code exchange sends the verifier without any secret.
 */
const publicClientProviders: Array<{
  provider: ProviderDefinition;
  /** Required `clientConfigFields` a real setup dialog would collect (no defaults declared). */
  extra?: Record<string, string>;
}> = [
  { provider: airtable },
  { provider: asana },
  { provider: datadog },
  { provider: gitlab, extra: { instanceUrl: "https://gitlab.com" } },
  { provider: hubspot },
  { provider: okta, extra: { subdomain: "dev-12345678" } },
  { provider: salesforce },
  { provider: trello },
];

/** Providers that must keep requiring a client secret (negative control for DO-766). */
const confidentialProviders: ProviderDefinition[] = [
  attio,
  calendly,
  canva,
  canvaCn,
  coinbase,
  excel,
  figma,
  indeed,
  mercadoLivre,
  microsoftTodo,
  monday,
  twitter,
];

const requestDatabases: SqliteRuntimeDatabase[] = [];
afterEach(() => {
  for (const database of requestDatabases.splice(0)) database.close();
  vi.unstubAllGlobals();
});

function createServices(definitions: ProviderDefinition[]): {
  clientConfigs: OAuthClientConfigService;
  flow: OAuthFlowService;
} {
  // Only the OAuth declaration is under test; actions would require executors in this runtime.
  const providers = definitions.map((provider) => ({ ...provider, actions: [] }));
  const requestDatabase = new SqliteRuntimeDatabase(":memory:");
  requestDatabases.push(requestDatabase);
  const catalog = createCatalogStore(providers);
  const providerLoader: IProviderLoader = {
    loadActionExecutor: async () => undefined,
    loadProxyExecutor: async () => undefined,
    loadCredentialValidators: async () => undefined,
  };
  const connections = new ConnectionService({
    catalog,
    providerLoader,
    store: new MemoryConnectionStore(),
  });
  const clientConfigs = new OAuthClientConfigService({
    catalog,
    origin: "http://localhost:3000",
    store: new MemoryOAuthClientConfigStore(),
    environmentClients: readOAuthClientEnvironment({}, catalog.providers),
  });
  return {
    clientConfigs,
    flow: new OAuthFlowService({
      clientConfigs,
      connections,
      providerLoader,
      states: new MemoryOAuthStateStore(),
      requests: requestDatabase.connectionRequestStore,
      isCustomClientConfigAllowed: () => false,
    }),
  };
}

function stubTokenEndpoint(): ReturnType<typeof vi.fn> {
  const fetcher = vi.fn(async () => Response.json({ access_token: "access-token", token_type: "Bearer" }));
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

async function tokenRequestFields(fetcher: ReturnType<typeof vi.fn>): Promise<{
  headers: Record<string, string>;
  fields: Record<string, string>;
}> {
  const init = fetcher.mock.calls[0]?.[1] as RequestInit | undefined;
  if (!init) throw new Error("token endpoint was not called");
  const headers = (init.headers ?? {}) as Record<string, string>;
  const contentType = headers["content-type"] ?? "";
  const raw = init.body?.toString() ?? "";
  const fields =
    contentType === "application/json"
      ? (JSON.parse(raw) as Record<string, string>)
      : Object.fromEntries(new URLSearchParams(raw));
  return { headers, fields };
}

describe("public client (PKCE) providers run the OAuth flow without a client secret", () => {
  it.each(publicClientProviders.map((entry) => [entry.provider.service, entry] as const))(
    "%s: setup accepts a client id alone and the exchange sends no secret",
    async (service, { provider, extra }) => {
      const services = createServices([provider]);

      // Acceptance: normalizeConfig allows an empty clientSecret for a public client,
      // so a client id alone completes the setup (no missing required inputs).
      const config = await services.clientConfigs.upsertConfig({
        service,
        clientId: "client-id",
        ...(extra ? { extra } : {}),
      });
      expect(config.configured).toBe(true);
      expect(config.missingFields).toEqual([]);

      const fetcher = stubTokenEndpoint();
      const started = await services.flow.startAuthorization({ service });

      // The authorize request carries the PKCE S256 challenge.
      const authorizationUrl = new URL(started.authorizationUrl);
      expect(authorizationUrl.searchParams.get("client_id")).toBe("client-id");
      expect(authorizationUrl.searchParams.get("response_type")).toBe("code");
      expect(authorizationUrl.searchParams.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");

      await services.flow.completeAuthorization({ state: started.state, code: "auth-code" });

      // The code exchange authenticates with the PKCE verifier alone: no secret anywhere.
      const { headers, fields } = await tokenRequestFields(fetcher);
      expect(headers.authorization).toBeUndefined();
      expect(fields.code_verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
      expect(fields.client_secret).toBeUndefined();
      expect(fields.code).toBe("auth-code");
    },
  );

  it.each(confidentialProviders.map((provider) => [provider.service, provider] as const))(
    "%s stays confidential: setup without a client secret is rejected",
    async (service, provider) => {
      const services = createServices([provider]);
      await expect(services.clientConfigs.upsertConfig({ service, clientId: "client-id" })).rejects.toThrow(
        /clientSecret is required/,
      );
    },
  );
});

class MemoryConnectionStore implements IConnectionStore {
  private readonly store = new Map<string, StoredConnection>();

  async getById(id: string): Promise<StoredConnection | undefined> {
    return [...this.store.values()].find((connection) => connection.id === id);
  }

  async get(service: string, connectionName: string): Promise<StoredConnection | undefined> {
    return this.store.get(`${service}:${connectionName}`);
  }

  async getRetirementGeneration(service: string, connectionName: string): Promise<string> {
    return `${service}:${connectionName}`;
  }

  async setIfCurrentGeneration(
    service: string,
    connectionName: string,
    credential: ResolvedCredential,
    retirementGeneration: string,
  ) {
    if ((await this.getRetirementGeneration(service, connectionName)) !== retirementGeneration) return undefined;
    return this.set(service, connectionName, credential);
  }

  async set(service: string, connectionName: string, credential: ResolvedCredential) {
    const key = `${service}:${connectionName}`;
    const connection = {
      id: this.store.get(key)?.id ?? crypto.randomUUID(),
      revision: crypto.randomUUID(),
      service,
      connectionName,
      credential,
    };
    this.store.set(key, connection);
    return connection;
  }

  async updateCredential(input: StoredConnection): Promise<boolean> {
    const key = `${input.service}:${input.connectionName}`;
    const current = this.store.get(key);
    if (current?.id !== input.id || current.revision !== input.revision) return false;
    this.store.set(key, { ...input, revision: crypto.randomUUID() });
    return true;
  }

  async delete(service: string, connectionName: string): Promise<void> {
    this.store.delete(`${service}:${connectionName}`);
  }

  async list(): Promise<StoredConnection[]> {
    return [...this.store.values()];
  }
}

class MemoryOAuthClientConfigStore implements IOAuthClientConfigStore {
  private readonly configs = new Map<string, OAuthClientConfig>();

  async get(service: string): Promise<OAuthClientConfig | undefined> {
    return this.configs.get(service);
  }

  async set(config: OAuthClientConfig): Promise<void> {
    this.configs.set(config.service, config);
  }

  async delete(service: string): Promise<void> {
    this.configs.delete(service);
  }

  async list(): Promise<OAuthClientConfig[]> {
    return [...this.configs.values()];
  }
}

class MemoryOAuthStateStore implements IOAuthStateStore {
  private readonly states = new Map<string, OAuthAuthorizationState>();

  async deleteCreatedBefore(cutoff: string): Promise<void> {
    for (const [state, value] of this.states) {
      if (value.createdAt < cutoff) this.states.delete(state);
    }
  }

  async set(state: OAuthAuthorizationState): Promise<void> {
    this.states.set(state.state, state);
  }

  async take(state: string): Promise<OAuthAuthorizationState | undefined> {
    const value = this.states.get(state);
    this.states.delete(state);
    return value;
  }
}
