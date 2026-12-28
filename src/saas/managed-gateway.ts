import type { CatalogStore } from "../catalog-store.ts";
import type { ResolvedCredential } from "../core/types.ts";
import type { IOAuthCredentialRefresher } from "../oauth/oauth-credential-refresh-service.ts";
import type { SaasConnectionRequest, SaasDiscovery, SaasProviderConfig } from "./saas-client.ts";

import { ManagedClientResolver } from "../oauth/managed-client-resolver.ts";
import { ManagedClientError } from "../oauth/managed-client-store.ts";
import { SaasError } from "./saas-client.ts";

export interface ManagedGatewayOptions {
  catalog: CatalogStore;
  resolver: ManagedClientResolver;
  /** The gateway project identity reported in discovery. */
  projectId: string;
  /** Whether a service supports proxy execution; defaults to false when omitted. */
  proxyAvailable?: (service: string) => boolean;
  /** Central token refresh. Omit to disable refresh on this gateway instance. */
  refresher?: IOAuthCredentialRefresher;
  /** Starts a provider OAuth flow using the hosted client; wired to the OAuth flow service. */
  flow?: IManagedGatewayFlow;
}

/** The OAuth-flow boundary the gateway drives; the server adapts its OAuth flow service to it. */
export interface IManagedGatewayFlow {
  start(input: {
    service: string;
    externalUserId: string;
    alias: string;
    returnUri: string;
  }): Promise<{ id: string; authorizationUrl: string; expiresAt: string }>;
}

export interface ManagedGatewayLinkInput {
  providerConfigId: string;
  userId: string;
  alias: string;
  returnUri: string;
}

/** Stable provider config id a thin client selects from discovery. */
export function managedProviderConfigId(service: string): string {
  return `managed:${service}`;
}

/**
 * Server side of the SaaS OAuth contract, backed by the local catalog and the
 * centrally-hosted provider clients. A thin client drives `SaasClient` against
 * this gateway with only a project API key.
 */
export class ManagedOAuthGateway {
  private readonly options: ManagedGatewayOptions;

  constructor(options: ManagedGatewayOptions) {
    this.options = options;
  }

  /** `GET /v1/saas/oauth/provider-configs` — hosted providers, never any client secret. */
  async discover(): Promise<SaasDiscovery> {
    return this.guard(async () => {
      const providerConfigs: SaasProviderConfig[] = [];
      for (const summary of await this.options.resolver.listSummaries()) {
        const service = summary.service;
        const provider = this.options.catalog.providers.find((candidate) => candidate.service === service);
        if (!provider) continue;
        const actionIds = provider.actions
          .filter((action) => this.options.catalog.actionsById.get(action.id)?.service === service)
          .map((action) => action.id);
        providerConfigs.push({
          id: managedProviderConfigId(service),
          service,
          displayName: provider.displayName,
          callbackUrl: this.options.resolver.callbackUrl(service),
          effectiveScopes: this.options.resolver.effectiveScopes(service, summary.requestedScopes ?? undefined),
          actionIds,
          proxyAvailable: this.options.proxyAvailable?.(service) ?? false,
        });
      }
      return { projectId: this.options.projectId, providerConfigs };
    });
  }

  /** The managed provider coverage list signal, coordinated with DO-753 sub-card B. */
  async coverage(): Promise<Map<string, boolean>> {
    return this.guard(() => this.options.resolver.coverage());
  }

  /** `POST /v1/saas/connected-accounts/link` — start authorization with the hosted client. */
  async createLink(input: ManagedGatewayLinkInput): Promise<SaasConnectionRequest> {
    return this.guard(async () => {
      const flow = this.options.flow;
      if (!flow) throw new SaasError("oauth_source_unavailable", "Managed OAuth flow is not configured.", 503);
      const service = this.serviceForConfig(input.providerConfigId);
      // Resolving the hosted client first fails a missing client or a confidential
      // client without a secret before any authorization work begins.
      await this.options.resolver.resolveSnapshot(service);
      const userId = (input.userId ?? "").trim();
      const alias = (input.alias ?? "").trim();
      const returnUri = normalizeReturnUri(input.returnUri);
      if (!userId || !alias) throw new SaasError("invalid_input", "userId and alias are required.");
      const remote = await flow.start({ service, externalUserId: userId, alias, returnUri });
      return {
        id: remote.id,
        status: "initiated",
        projectId: this.options.projectId,
        providerConfigId: input.providerConfigId,
        externalUserId: userId,
        service,
        alias,
        authorizationUrl: remote.authorizationUrl,
        connectedAccountId: null,
        webhookId: null,
        errorCode: null,
        errorMessage: null,
        expiresAt: remote.expiresAt,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
    });
  }

  /** Central token refresh for a managed connection, using the hosted client. */
  async refresh(service: string, credential: ResolvedCredential): Promise<ResolvedCredential> {
    return this.guard(async () => {
      const refresher = this.options.refresher;
      if (!refresher) throw new SaasError("oauth_source_unavailable", "Token refresh is not configured.", 503);
      if (credential.authType !== "oauth2") {
        throw new SaasError("invalid_input", "Only OAuth credentials are refreshed centrally.", 400);
      }
      // Resolve the hosted client first: a missing or invalid managed client fails
      // before any token-endpoint request is made.
      await this.options.resolver.resolveSnapshot(service);
      return refresher.refresh(service, credential);
    });
  }

  private serviceForConfig(providerConfigId: string): string {
    const service = providerConfigId.replace(/^managed:/, "");
    if (!service || service === providerConfigId) {
      throw new SaasError("provider_config_not_found", "Select an available managed provider configuration.", 404);
    }
    return service;
  }

  private async guard<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw toSaasError(error);
    }
  }
}

function normalizeReturnUri(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SaasError("invalid_input", "returnUri must be an absolute HTTPS URL.");
  }
  if (url.protocol !== "https:") throw new SaasError("invalid_input", "returnUri must use https.");
  return url.toString();
}

/** Translate a managed-client configuration error into the SaaS error contract. */
export function toSaasError(error: unknown): SaasError {
  if (error instanceof SaasError) return error;
  if (error instanceof ManagedClientError) {
    const status = error.code === "unknown_service" ? 404 : error.code === "unsupported_auth_type" ? 404 : 400;
    return new SaasError("oauth_source_configuration_error", error.message, status, undefined, error.code);
  }
  // Domain errors surfaced by the wired OAuth flow: a validation failure is bad
  // input, not a gateway outage. Preserve the original code as `reason`.
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string") {
    if (code === "invalid_connection_name" || code === "invalid_input" || code === "provider_unavailable") {
      return new SaasError("invalid_input", (error as Error).message, 400, undefined, code);
    }
    if (code === "unknown_service" || code === "unsupported_auth_type") {
      return new SaasError("provider_config_not_found", (error as Error).message, 404, undefined, code);
    }
  }
  return error instanceof Error
    ? new SaasError("oauth_source_unavailable", error.message, 502)
    : new SaasError("oauth_source_unavailable", "Managed gateway failed.", 502);
}
