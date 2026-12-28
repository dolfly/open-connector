import type { CatalogStore, RuntimeProviderDefinition } from "../catalog-store.ts";
import type { OAuth2AuthDefinition } from "../core/types.ts";
import type { IManagedClientStore, ManagedProviderClientSummary } from "./managed-client-store.ts";
import type { OAuthClientConfig } from "./oauth-client-config-service.ts";

import { ManagedClientError, redactManagedProviderClient } from "./managed-client-store.ts";
import { resolveRequestedOAuthScopes } from "./oauth-client-config-service.ts";

export interface ManagedClientResolverOptions {
  catalog: CatalogStore;
  clients: IManagedClientStore;
  /** Gateway public origin; the callback uses `<origin>/oauth/callback`. */
  origin: string;
}

/**
 * Resolves a provider's centrally-hosted OAuth client into the same
 * {@link OAuthClientConfig} shape the local OAuth flow and refresh service
 * consume. This is the seam that makes a managed client usable by the existing
 * authorization, refresh and execution machinery without a per-connection client.
 */
export class ManagedClientResolver {
  private readonly catalog: CatalogStore;
  private readonly clients: IManagedClientStore;
  private readonly origin: string;

  constructor(options: ManagedClientResolverOptions) {
    this.catalog = options.catalog;
    this.clients = options.clients;
    this.origin = options.origin.replace(/\/$/, "");
  }

  /** The managed provider coverage list: every OAuth provider mapped to whether the gateway hosts its client. */
  async coverage(): Promise<Map<string, boolean>> {
    const hosted = new Set((await this.clients.list()).map((client) => client.service));
    return new Map(this.oauthProviders().map((provider) => [provider.service, hosted.has(provider.service)]));
  }

  async isManaged(service: string): Promise<boolean> {
    this.oauthDefinition(service);
    return (await this.clients.get(service)) !== undefined;
  }

  /** Secret-free summaries of every hosted client, for discovery and admin listings. */
  async listSummaries(): Promise<ManagedProviderClientSummary[]> {
    const hosted = new Map((await this.clients.list()).map((client) => [client.service, client]));
    return this.oauthProviders()
      .filter((provider) => hosted.has(provider.service))
      .map((provider) => redactManagedProviderClient(hosted.get(provider.service)!));
  }

  /**
   * Resolve the hosted client into an OAuth client config. Throws when the
   * service has no hosted client, or when a confidential client is missing its
   * secret.
   */
  async resolveSnapshot(service: string): Promise<OAuthClientConfig> {
    const auth = this.oauthDefinition(service);
    const client = await this.clients.get(service);
    if (!client) {
      throw new ManagedClientError(
        "managed_client_not_configured",
        `No managed OAuth client is hosted for ${service}.`,
      );
    }
    if (auth.tokenEndpointAuthMethod !== "none" && !client.clientSecret) {
      throw new ManagedClientError(
        "managed_client_missing_secret",
        `The managed ${service} client requires a clientSecret (tokenEndpointAuthMethod ${auth.tokenEndpointAuthMethod}).`,
      );
    }
    return {
      service,
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      requestedScopes: client.requestedScopes,
      redirectUri: client.redirectUri,
      extra: {},
      secretExtra: {},
    };
  }

  /** The gateway callback URL a provider must redirect the browser back to. */
  callbackUrl(service: string): string {
    this.oauthDefinition(service);
    return `${this.origin}/oauth/callback`;
  }

  oauthDefinition(service: string): OAuth2AuthDefinition {
    const provider = this.catalog.providers.find((candidate) => candidate.service === service);
    if (!provider) throw new ManagedClientError("unknown_service", `Unknown service: ${service}.`);
    const auth = provider.auth.find((candidate) => candidate.type === "oauth2");
    if (!auth || auth.type !== "oauth2") {
      throw new ManagedClientError("unsupported_auth_type", `${service} does not support OAuth.`);
    }
    return auth;
  }

  effectiveScopes(service: string, requestedScopes?: string[]): string[] {
    return resolveRequestedOAuthScopes(this.oauthDefinition(service), requestedScopes);
  }

  private oauthProviders(): RuntimeProviderDefinition[] {
    return this.catalog.providers.filter((provider) => provider.auth.some((auth) => auth.type === "oauth2"));
  }
}
