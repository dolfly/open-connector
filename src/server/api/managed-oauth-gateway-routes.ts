import type { ResolvedCredential } from "../../core/types.ts";
import type { ManagedOAuthGateway } from "../../saas/managed-gateway.ts";
import type { Context } from "hono";

import { Hono } from "hono";
import { toSaasError } from "../../saas/managed-gateway.ts";
import { constantTimeEqual } from "./auth-utils.ts";
import { HttpRequestError, readJsonBody } from "./http-utils.ts";

interface ManagedOAuthGatewayRoutesOptions {
  gateway: ManagedOAuthGateway;
  /**
   * Project API key the gateway authenticates with. Requests must present it
   * exactly as a bearer token; a missing or mismatching key is rejected before
   * any managed gateway logic runs.
   */
  projectKey: string;
}

/**
 * The self-hosted managed OAuth gateway's thin-client surface, mounted at
 * `/v1/saas`. Thin clients (e.g. multica driving `SaasClient`) reach it with
 * only a project API key; success responses use the SaaS envelope
 * `{ success: true, data }` and errors the `SaasError` envelope
 * `{ error: { code, message, reason } }`.
 */
export function createManagedOAuthGatewayRoutes({ gateway, projectKey }: ManagedOAuthGatewayRoutesOptions): Hono {
  const app = new Hono();

  app.use("*", async (context, next) => {
    const provided = readBearerToken(context).trim();
    if (!provided || !constantTimeEqual(provided, projectKey)) {
      return context.json({ error: { code: "unauthorized", message: "A valid project API key is required." } }, 401);
    }
    await next();
  });

  // `GET /v1/saas/oauth/provider-configs` — hosted providers, never any client secret.
  app.get("/oauth/provider-configs", async (context) => {
    return context.json({ success: true, data: await gateway.discover() });
  });

  // `GET /v1/saas/oauth/coverage` — which OAuth providers the gateway hosts a client for.
  app.get("/oauth/coverage", async (context) => {
    const coverage = await gateway.coverage();
    return context.json({ success: true, data: Object.fromEntries(coverage) });
  });

  // `POST /v1/saas/connected-accounts/link` — start authorization with the hosted client.
  app.post("/connected-accounts/link", async (context) => {
    const body = await readJsonBody(context, 16 * 1024);
    const data = await gateway.createLink({
      providerConfigId: requireString(body.providerConfigId, "providerConfigId"),
      userId: requireString(body.userId, "userId"),
      alias: requireString(body.alias, "alias"),
      returnUri: requireString(body.returnUri, "returnUri"),
    });
    return context.json({ success: true, data });
  });

  // `POST /v1/saas/oauth/refresh` — central token refresh using the hosted client.
  app.post("/oauth/refresh", async (context) => {
    const body = await readJsonBody(context, 16 * 1024);
    const service = requireString(body.service, "service");
    const credential = body.credential;
    if (typeof credential !== "object" || credential === null || !("authType" in credential)) {
      throw new HttpRequestError("invalid_input", "credential is required.", 400);
    }
    const data = await gateway.refresh(service, credential as ResolvedCredential);
    return context.json({ success: true, data });
  });

  // Domain errors from the gateway already carry the SaaS error contract; map
  // everything else (malformed bodies, missing fields) onto the same envelope.
  app.onError((error, context) => {
    if (error instanceof HttpRequestError) {
      return context.json({ error: { code: error.code, message: error.message } }, error.status);
    }
    const saas = toSaasError(error);
    if (saas.retryAfter) context.header("Retry-After", saas.retryAfter);
    return context.json({ error: { code: saas.code, message: saas.message, reason: saas.reason } }, saas.status);
  });

  return app;
}

function readBearerToken(context: Context): string {
  const authorization = context.req.header("authorization") ?? "";
  const separator = authorization.indexOf(" ");
  if (separator < 0 || authorization.slice(0, separator).toLowerCase() !== "bearer") return "";
  return authorization.slice(separator + 1);
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpRequestError("invalid_input", `${field} is required.`, 400);
  }
  return value.trim();
}
