import type { OAuth2AuthDefinition, ProviderDefinition } from "../core/types.ts";

import { describe, expect, it } from "vitest";
import { oauthClientFields } from "../core/provider-setup.ts";
import { provider as airtable } from "../providers/airtable/definition.ts";
import { provider as asana } from "../providers/asana/definition.ts";
import { provider as datadog } from "../providers/datadog/definition.ts";
import { provider as gitlab } from "../providers/gitlab/definition.ts";
import { provider as hubspot } from "../providers/hubspot/definition.ts";
import { provider as okta } from "../providers/okta/definition.ts";
import { provider as salesforce } from "../providers/salesforce/definition.ts";
import { provider as trello } from "../providers/trello/definition.ts";

/**
 * Providers declared as OAuth public clients: they exchange the authorization code
 * with PKCE (RFC 7636) and no client secret, so a connection can start with a
 * client id alone. See DO-766.
 */
const publicClientProviders: ProviderDefinition[] = [
  airtable,
  asana,
  datadog,
  gitlab,
  hubspot,
  okta,
  salesforce,
  trello,
];

function oauthAuth(provider: ProviderDefinition): OAuth2AuthDefinition {
  const auth = provider.auth.find((candidate) => candidate.type === "oauth2");
  if (!auth) throw new Error(`${provider.service} has no oauth2 auth`);
  return auth;
}

describe("public client (PKCE) provider declarations", () => {
  it.each(publicClientProviders.map((provider) => [provider.service, provider] as const))(
    "%s declares a zero-secret public client with PKCE S256",
    (service, provider) => {
      const auth = oauthAuth(provider);
      expect(auth.tokenEndpointAuthMethod).toBe("none");
      expect(auth.pkce).toEqual({ method: "S256" });
      // The connection setup must not require a client secret for public clients.
      const clientSecret = oauthClientFields(auth).find((field) => field.key === "clientSecret");
      expect(clientSecret?.required).toBe(false);
    },
  );
});
