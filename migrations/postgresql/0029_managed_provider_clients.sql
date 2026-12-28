create table managed_provider_clients (
  service text primary key not null,
  revision text not null,
  value text not null
);
