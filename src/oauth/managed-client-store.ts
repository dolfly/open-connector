/**
 * Centrally-hosted provider OAuth clients for the self-hosted managed OAuth gateway.
 *
 * A managed client is the OAuth app (client id and, for confidential clients, a
 * client secret) that the gateway owns and runs on behalf of thin clients. Thin
 * clients (e.g. multica driving `SaasClient`) connect with only a project API
 * key; they never configure a per-provider client. The secret is encrypted at
 * rest by the storage backend and is never exposed by {@link redactManagedProviderClient}
 * or the gateway's public responses.
 */

export interface ManagedProviderClient {
  service: string;
  clientId: string;
  /**
   * Client secret for confidential clients. Empty for a PKCE public client
   * (tokenEndpointAuthMethod `none`, see DO-766). Never returned by public
   * summaries or gateway API responses.
   */
  clientSecret: string;
  /** Omitted to inherit the catalog definition's token endpoint auth method. */
  tokenEndpointAuthMethod?: "client_secret_basic" | "client_secret_post" | "none";
  /** Non-empty provider-declared scope subset. Omit to use every provider default. */
  requestedScopes?: string[];
  /** Absolute redirect URI override. Omit to use the gateway callback. */
  redirectUri?: string;
}

/** What a managed client looks like to consumers that must never see its secret. */
export interface ManagedProviderClientSummary {
  service: string;
  configured: true;
  clientId: string;
  tokenEndpointAuthMethod: "client_secret_basic" | "client_secret_post" | "none" | null;
  requestedScopes: string[] | null;
  redirectUri: string | null;
}

export class ManagedClientError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Validate a managed client as an upsert would, throwing {@link ManagedClientError}.
 * A missing client secret is accepted here: whether a secret is required depends on
 * the catalog's token endpoint auth method, which the resolver enforces at resolve time.
 */
export function validateManagedProviderClient(client: ManagedProviderClient): ManagedProviderClient {
  const service = client.service?.trim();
  const clientId = client.clientId?.trim();
  if (!service) throw new ManagedClientError("invalid_input", "service is required.");
  if (!clientId) throw new ManagedClientError("invalid_input", "clientId is required.");
  if (
    client.tokenEndpointAuthMethod !== undefined &&
    !["client_secret_basic", "client_secret_post", "none"].includes(client.tokenEndpointAuthMethod)
  ) {
    throw new ManagedClientError(
      "invalid_input",
      "tokenEndpointAuthMethod must be client_secret_basic, client_secret_post or none.",
    );
  }
  return {
    service,
    clientId,
    clientSecret: (client.clientSecret ?? "").trim(),
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
    requestedScopes: normalizeRequestedScopes(client.requestedScopes),
    redirectUri: client.redirectUri?.trim() || undefined,
  };
}

/** A secret-free projection safe for logs, summaries and API responses. */
export function redactManagedProviderClient(client: ManagedProviderClient): ManagedProviderClientSummary {
  return {
    service: client.service,
    configured: true,
    clientId: client.clientId,
    tokenEndpointAuthMethod: client.tokenEndpointAuthMethod ?? null,
    requestedScopes: client.requestedScopes ?? null,
    redirectUri: client.redirectUri ?? null,
  };
}

export interface IManagedClientStore {
  list(): Promise<ManagedProviderClient[]>;
  get(service: string): Promise<ManagedProviderClient | undefined>;
  upsert(client: ManagedProviderClient): Promise<void>;
  delete(service: string): Promise<void>;
}

/** Reference implementation used by tests and by single-node deployments without a database. */
export class InMemoryManagedClientStore implements IManagedClientStore {
  private readonly clients = new Map<string, ManagedProviderClient>();

  async list(): Promise<ManagedProviderClient[]> {
    return [...this.clients.values()];
  }

  async get(service: string): Promise<ManagedProviderClient | undefined> {
    return this.clients.get(service);
  }

  async upsert(client: ManagedProviderClient): Promise<void> {
    const validated = validateManagedProviderClient(client);
    this.clients.set(validated.service, validated);
  }

  async delete(service: string): Promise<void> {
    this.clients.delete(service);
  }
}

function normalizeRequestedScopes(scopes: string[] | undefined): string[] | undefined {
  if (scopes === undefined) return undefined;
  if (!Array.isArray(scopes) || scopes.some((scope) => typeof scope !== "string")) {
    throw new ManagedClientError("invalid_input", "requestedScopes must be an array of strings.");
  }
  return [...new Set(scopes.map((scope) => scope.trim()).filter(Boolean))];
}
