import type { RequestTransaction } from "../server/storage/connection-request-store.ts";

import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { AesGcmSecretCodec } from "../server/secrets/secret-codec.ts";
import { SqlManagedClientStore } from "../server/storage/managed-client-store.ts";
import {
  InMemoryManagedClientStore,
  ManagedClientError,
  redactManagedProviderClient,
  validateManagedProviderClient,
} from "./managed-client-store.ts";

describe("managed provider client store", () => {
  it("normalizes a managed client", () => {
    const client = validateManagedProviderClient({
      service: "github",
      clientId: "  client-id ",
      clientSecret: " secret ",
      requestedScopes: ["repo", "repo", ""],
    });
    expect(client.clientId).toBe("client-id");
    expect(client.clientSecret).toBe("secret");
    expect(client.requestedScopes).toEqual(["repo"]);
  });

  it("rejects a client without a service or client id", () => {
    expect(() => validateManagedProviderClient({ service: "  ", clientId: "x", clientSecret: "s" })).toThrow(
      ManagedClientError,
    );
    expect(() => validateManagedProviderClient({ service: "github", clientId: "", clientSecret: "s" })).toThrow(
      ManagedClientError,
    );
  });

  it("accepts an empty secret for a PKCE public client and rejects an unknown auth method", () => {
    expect(
      validateManagedProviderClient({
        service: "airtable",
        clientId: "x",
        clientSecret: "",
        tokenEndpointAuthMethod: "none",
      }),
    ).toBeTruthy();
    expect(() =>
      validateManagedProviderClient({
        service: "github",
        clientId: "x",
        clientSecret: "s",
        tokenEndpointAuthMethod: "client_secret_weird" as never,
      }),
    ).toThrow(ManagedClientError);
  });

  it("redacts the client secret from summaries", () => {
    const summary = redactManagedProviderClient({ service: "github", clientId: "client", clientSecret: "top-secret" });
    expect(summary.clientId).toBe("client");
    expect(summary).not.toHaveProperty("clientSecret");
    expect(JSON.stringify(summary)).not.toContain("top-secret");
  });

  it("round-trips through the in-memory store", async () => {
    const store = new InMemoryManagedClientStore();
    await store.upsert({ service: "github", clientId: "client", clientSecret: "secret" });
    await expect(store.get("github")).resolves.toMatchObject({ clientId: "client", clientSecret: "secret" });
    await store.delete("github");
    await expect(store.get("github")).resolves.toBeUndefined();
  });

  it("stores the SQL value encrypted at rest and decodes on read", async () => {
    const codec = new AesGcmSecretCodec("test-key");
    const db = new DatabaseSync(":memory:");
    db.exec(
      "create table managed_provider_clients (service text primary key not null, revision text not null, value text not null)",
    );
    const captured: string[] = [];
    const transaction: RequestTransaction = async (statements) =>
      statements.map((statement) => {
        captured.push(JSON.stringify(statement.values));
        return db.prepare(statement.sql).all(...statement.values) as Record<string, unknown>[];
      });

    const store = new SqlManagedClientStore(transaction, codec);
    await store.upsert({ service: "github", clientId: "client", clientSecret: "top-secret" });

    // The plaintext secret never appears in a statement value.
    expect(captured.join("")).not.toContain("top-secret");
    await expect(store.get("github")).resolves.toMatchObject({ clientId: "client", clientSecret: "top-secret" });
    await store.delete("github");
    await expect(store.get("github")).resolves.toBeUndefined();
    db.close();
  });
});
