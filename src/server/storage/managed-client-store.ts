import type { IManagedClientStore, ManagedProviderClient } from "../../oauth/managed-client-store.ts";
import type { ISecretCodec } from "../secrets/secret-codec-core.ts";
import type { RequestTransaction } from "./connection-request-store.ts";

import { ManagedClientError, validateManagedProviderClient } from "../../oauth/managed-client-store.ts";
import { readString } from "./runtime-sql.ts";

type StoredValue = Omit<ManagedProviderClient, "service">;

/**
 * SQL-backed managed provider client storage. The client secret lives only as
 * encrypted bytes (`codec.encode`) in the `value` column; a plaintext secret
 * never appears in a statement value or a returned row.
 */
export class SqlManagedClientStore implements IManagedClientStore {
  private readonly transaction: RequestTransaction;
  private readonly codec: ISecretCodec;

  constructor(transaction: RequestTransaction, codec: ISecretCodec) {
    this.transaction = transaction;
    this.codec = codec;
  }

  async list(): Promise<ManagedProviderClient[]> {
    const [rows] = await this.transaction([
      { sql: "select service,revision,value from managed_provider_clients", values: [] },
    ]);
    return Promise.all(
      rows.map(async (row) => ({
        ...(await this.decodeValue(readString(row, "value"))),
        service: readString(row, "service"),
      })),
    );
  }

  async get(service: string): Promise<ManagedProviderClient | undefined> {
    const [rows] = await this.transaction([
      { sql: "select service,revision,value from managed_provider_clients where service=?", values: [service] },
    ]);
    const row = rows[0];
    if (!row) return undefined;
    return {
      ...(await this.decodeValue(readString(row, "value"))),
      service: readString(row, "service"),
    };
  }

  async upsert(client: ManagedProviderClient): Promise<void> {
    const validated = validateManagedProviderClient(client);
    const { service, ...value } = validated;
    const [rows] = await this.transaction([
      {
        sql: `insert into managed_provider_clients(service,revision,value) values(?,?,?)
          on conflict(service) do update set value=excluded.value,revision=excluded.revision returning service`,
        values: [service, crypto.randomUUID(), await this.codec.encode(JSON.stringify(value))],
      },
    ]);
    if (!rows.length) throw new ManagedClientError("managed_client_store_error", "Failed to save managed client.");
  }

  async delete(service: string): Promise<void> {
    await this.transaction([{ sql: "delete from managed_provider_clients where service=?", values: [service] }]);
  }

  private async decodeValue(encoded: string): Promise<StoredValue> {
    return JSON.parse(await this.codec.decode(encoded)) as StoredValue;
  }
}
