# 自托管托管 OAuth 网关（Managed OAuth Gateway）

> 关联卡：DO-765（自托管托管 OAuth 网关：设计 + 实现 + 单测）。父卡 DO-760。
> 本文档是 DO-765 交付物三件套之一（架构设计文档）。

## 1. 目标

集中托管 catalog 内 provider 的 OAuth client（`client_id` / `client_secret`）并集中刷新 token，
使 thin client（multica 侧，驱动现有 `SaasClient`）**零 clientId/secret 配置**接入：

- thin client 只配置「网关地址 + 项目 API key」；
- 网关代持 provider OAuth client，负责授权、token 刷新、action/proxy 执行；
- secret 加密落盘，不出现在日志 / API 返回，不随源码 ship。

## 2. 背景与边界

- 上游 `src/saas/*`（`saas-client.ts` / `saas-oauth-service.ts` / `saas-project-service.ts`）是
  **面向 OOMOL 商业后端（`connector.oomol.com`）的客户端**，消费一组固定 API surface
  （`discovery` / `connected-accounts/link` / `connection-requests` / `actions` / `proxy`）。
- 本卡在 `dolfly/open-connector` fork 上实现该 API surface 的**自托管服务端**，使现有
  `SaasClient` 只需把 `baseUrl` 指向自托管实例即可复用，无需改客户端代码。
- 复用现有本地运行时已经具备的能力：`OAuthFlowService`（授权流）、
  `OAuthCredentialRefreshService`（token 集中刷新）、`credential-resolver`（刷新合并与
  revision-safe 持久化）、`ActionRunner` / `ProxyRunner`（执行）。

## 3. 组件边界

```
┌──────────────┐   /v1/saas/* (Bearer project key)   ┌────────────────────────────┐
│  thin client │ ───────────────────────────────────▶ │  自托管托管 OAuth 网关      │
│  (multica /  │                                      │  ManagedOAuthGateway        │
│   SaasClient)│ ◀─────────────────────────────────── │  ┌──────────────────────┐  │
└──────────────┘          SaaS envelope               │  │ ManagedClientResolver │──┼──▶ ManagedProviderClient
                                                      │  │ (coverage / snapshot) │  │     (加密存储)
                                                      │  └──────────────────────┘  │
                                                      │  │  OAuthFlowService     │  │──▶ provider 授权端点
                                                      │  │  OAuthCredential-     │  │──▶ provider token 端点(刷新)
                                                      │  │    RefreshService     │  │
                                                      │  │  ActionRunner/Proxy   │  │──▶ provider API
                                                      │  └──────────────────────┘  │
                                                      └────────────────────────────┘
```

- **thin client**：`SaasClient`（现有），只持有项目 API key，零 provider client 配置。
- **`ManagedOAuthGateway`**（`src/saas/managed-gateway.ts`）：SaaS API surface 的服务端协议层，
  负责租户校验、secret 脱敏、以及把请求路由到既有能力。
- **`ManagedClientResolver`**（`src/oauth/managed-client-resolver.ts`）：把某个 provider 的
  托管 client 解析成现有授权/刷新流程所需的 `OAuthClientConfig` 快照，并给出「托管覆盖清单」。
- **`IManagedClientStore`**（`src/oauth/managed-client-store.ts` + `src/server/storage/managed-client-store.ts`）：
  托管 client 的加密存储与校验、脱敏。

## 4. API surface（与 `SaasClient` 兼容）

网关暴露与现有 SaaS 后端一致的 `/v1/saas/*` 协议（`SaasClient` 已实现的消费端即本协议的服务端）：

| SaaS 路由（`/v1/saas` 前缀）    | 网关方法       | 说明                                                                       | 复用                        |
| ------------------------------- | -------------- | -------------------------------------------------------------------------- | --------------------------- |
| `GET /oauth/provider-configs`   | `discover()`   | 列出托管 provider 的能力（callback/scopes/actions/proxy），**不含 secret** | 现有 `SaasDiscovery` schema |
| `POST /connected-accounts/link` | `createLink()` | 用托管 client 启动授权，返回 `authorizationUrl`                            | `OAuthFlowService`          |
| `GET /connection-requests/:id`  | （poll）       | 授权结果轮询                                                               | `ConnectionRequestStore`    |
| `GET /connected-accounts/:id`   | （account）    | 账号安全摘要                                                               | 现有 `SaasAccount` schema   |
| `POST /actions/:actionId`       | （execution）  | 集中刷新后执行 action                                                      | `ActionRunner` + 刷新       |
| `POST /proxy/:service`          | （execution）  | 集中刷新后执行 proxy                                                       | `ProxyRunner` + 刷新        |

鉴权：`Authorization: Bearer <project api key>`（与现有 SaaS 一致）；租户由
`projectId` + `externalUserId` 共同界定。响应沿用 `{ success, data }` / `{ success, data, meta }`
envelope，错误码沿用 `SaasError` 契约。

本 PR 落地并单测了 `discover()`、`coverage()`、`createLink()`、`refresh()`（集中刷新入口），
轮询 / account / action / proxy 在服务端接入时通过既有 `ConnectionRequestStore` /
`OAuthFlowService` / `ActionRunner` / `ProxyRunner` 逐项接线（见 §10）。

## 5. secret 存储与加密

- 复用现有 `AesGcmSecretCodec`（`src/server/secrets/secret-codec.ts`）：`scryptSync(passphrase,
  salt, 32)` 派生 256-bit key + AES-256-GCM，`enc:v1:` 前缀。
- 加密 key 来自部署环境 `OOMOL_CONNECT_ENCRYPTION_KEY`（`createSecretCodec`）；**key 不进源码、
  不进日志、不进 API 返回**。
- 托管 client 落库到新表 `managed_provider_clients(service PK, revision, value)`，`value` 是
  加密后的 JSON（`{ clientId, clientSecret, tokenEndpointAuthMethod, requestedScopes, redirectUri }`）。
  单测断言：写库的 statement 值不含明文 secret。
- **脱敏**：`redactManagedProviderClient()` 与 `discover()` 的返回结构只含 `clientId`、不含
  `clientSecret`；网关任何响应路径不返回 secret。
- PKCE 公开 client（`tokenEndpointAuthMethod: "none"`，DO-766 声明的 8 个 provider）允许空 secret；
  其余（confidential）在 `ManagedClientResolver.resolveSnapshot()` 强制要求 secret，缺则报
  `managed_client_missing_secret`。

## 6. 集中刷新机制

- 现有 `OAuthCredentialRefreshService`（`IOAuthCredentialRefresher`）已实现集中刷新：按 service
  解析 client 配置 → `requestRefreshToken`（或 provider runtime）→ 处理 expires_in / refresh_token
  保留 / scope / `oauthAuthorizationId`，由 `credential-resolver` 做刷新合并与 revision-safe 持久化。
- 托管模式下，`ManagedOAuthGateway.refresh(service, credential)` 先用 `ManagedClientResolver`
  解析**托管 client**（缺失/无效在发网络请求前失败），再委托注入的 `IOAuthCredentialRefresher`
  完成刷新。因此「集中托管 client + 集中刷新」由 `托管 client 解析 → 既有刷新服务` 组合达成，
  无需在 thin client 侧持有任何 provider secret。

## 7. 托管 provider 覆盖清单信号

- `ManagedClientResolver.coverage()` / `ManagedOAuthGateway.coverage()` 返回
  `service → 是否托管` 的映射，即「托管 provider 覆盖清单」信号。
- provider 元数据 `configured`（`GET /v1/providers/:service/setup`）本卡不改；覆盖清单作为
  **新增信号** 供 DO-753 子卡 B 使用（在 provider 接入 UI/文档上标注「已托管」）。

## 8. 部署形态

- 网关是现有 `connect-server` 的一种**运行模式/角色**，而非独立新进程：同一套 OAuth 流、
  刷新、执行代码，增加 `/v1/saas/*` 路由 + 托管 client 存储 + 项目 API key 鉴权即可。
- 配置项：`OOMOL_CONNECT_ENCRYPTION_KEY`（必填，secret 加密）、`OOMOL_CONNECT_ORIGIN`
  （网关公开 origin，回调地址）、`OOMOL_CONNECT_MANAGED_OAUTH_PROJECT_KEY`（网关项目 API key，
  服务端下发，thin client 持有）、`OOMOL_CONNECT_MANAGED_OAUTH_PROJECT_ID`（网关项目标识，可选，
  默认 `open-connector`）。
- 多租户：`projectId` + `externalUserId` 界定租户；每个 external user 的 connection 与
  credential 由现有 store 隔离（`source='saas'` 之外的「托管」来源需在服务端接入时补齐字段，
  见 §10）。

## 9. 关键风险

1. **secret 泄露面**：client secret 只在加密列与内存中出现；审计日志/错误响应必须继续走
   脱敏。已用单测锁定「写库不含明文」「discover 不含 secret」。
2. **刷新风暴**：多连接并发刷新同一 provider client；依赖 `credential-resolver` 现有刷新合并，
   托管接入时需保持 `OAuthCredentialRefreshService` 的合并路径不被绕过。
3. **租户越权**：`providerConfigId`/`userId` 必须与连接归属强绑定，防止跨租户复用连接；
   网关 `createLink`/`refresh` 已做前置校验，服务端 HTTP 层需再加鉴权与归属校验。
4. **回调安全**：`returnUri` 必须 HTTPS、与授权请求一一对应（state），避免 open-redirect 与
   授权码劫持；`normalizeReturnUri` 已拒绝非 HTTPS，state/verifier 由 `OAuthFlowService` 承载。
5. **PKCE 公开 client 边界**：空 secret 只允许 `tokenEndpointAuthMethod === "none"` 的 provider；
   resolver 强制，避免把 confidential client 误配成公开 client。

## 10. 实现现状与后续集成步骤

已落地（DO-765 协议层 + DO-772 HTTP 接线，均已自测）：

**协议层（DO-765）**：

- `src/oauth/managed-client-store.ts`：托管 client 类型 / 校验 / 脱敏 / 内存实现；
- `src/server/storage/managed-client-store.ts`：加密 SQL 实现；
- `migrations/0029_managed_provider_clients.sql`（SQLite + PostgreSQL，等价性 probe 通过）；
- `src/oauth/managed-client-resolver.ts`：覆盖清单 + 托管 client → `OAuthClientConfig` 解析；
- `src/saas/managed-gateway.ts`：`discover` / `coverage` / `createLink` / `refresh` 协议层；
- 单测：`managed-client-store.test.ts`、`managed-client-resolver.test.ts`、`managed-gateway.test.ts`
  （21 例，覆盖加密落盘、脱敏、PKCE 空 secret、集中刷新入口、租户/URL 校验、错误路径）。

**HTTP 接线（DO-772）**：

- `src/server/api/managed-oauth-gateway-routes.ts`：`/v1/saas/*` 路由 + 项目 API key 鉴权，
  success 返回 `{ success: true, data }`，error 返回 `{ error: { code, message, reason } }`；
- `src/server/connect-server.ts`：新增 `managedOAuthGateway` 选项并挂载 `/v1/saas`；全局
  admin/runtime 中间件将 `/v1/saas/*` 视为公开路径（网关自鉴权，见下）；
- `src/server/connect-app.ts`：`ManagedClientResolver` + `ManagedOAuthGateway` 装配，
  `IManagedGatewayFlow` 适配到 `OAuthFlowService`（`startConnectionRequest` 新增 `clientConfig`
  注入，绕过 outbound SaaS 与本地 client 存储），复用 `OAuthCredentialRefreshService` 作集中刷新；
- `src/server/storage/*`：`RuntimeDatabase` 暴露 `managedClientStore`（SQLite/PostgreSQL/D1）；
- 环境变量：`OOMOL_CONNECT_MANAGED_OAUTH_PROJECT_KEY`（项目 API key，配置即挂载网关）、
  `OOMOL_CONNECT_MANAGED_OAUTH_PROJECT_ID`（网关项目标识，默认 `open-connector`）；
- 单测：`managed-oauth-gateway-routes.test.ts`（端到端 HTTP，含鉴权失败、secret 脱敏、
  错误路径）。

路由表：

| 方法 | 路径（`/v1/saas` 前缀）    | 网关方法       | 说明                              |
| ---- | -------------------------- | -------------- | --------------------------------- |
| GET  | `/oauth/provider-configs`  | `discover()`   | 托管 provider 能力，不含 secret   |
| GET  | `/oauth/coverage`          | `coverage()`   | `service → 是否托管` 覆盖清单信号 |
| POST | `/connected-accounts/link` | `createLink()` | 用托管 client 启动授权            |
| POST | `/oauth/refresh`           | `refresh()`    | 集中刷新入口                      |

鉴权方式：`Authorization: Bearer <OOMOL_CONNECT_MANAGED_OAUTH_PROJECT_KEY>`，常量时间比较；
无 key / 错误 key 一律返回 `401 { error: { code: "unauthorized" } }`，且不触发任何托管逻辑。

剩余后续（另行卡）：

- 托管 connection 的存储字段（`source='managed'` 或复用 `source='saas'`）与轮询/account 路由；
- action/proxy 接线到 `ActionRunner`/`ProxyRunner`（集中刷新后执行）；
- 覆盖清单信号接入 DO-753 子卡 B 的 UI/文档标注。
