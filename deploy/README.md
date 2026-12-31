# Optional source container

This recipe packages an existing full Supabase SSR build. The managed OR3 Cloud installer, signed updates, vault and SQLite restore tooling do not apply. This container has a read-only filesystem and ephemeral scratch space for private transfers. Keep state in PostgreSQL, Auth and Storage. Do not enable extensions, admin features or other adapters that require local persistent state without provisioning and backing up the appropriate writable directories.

1. Follow the [provider build instructions](../README.md). Build a clean Linux Nitro output with no secrets or private data in the build environment. Use the deployment architecture if any dependencies include native bindings. Keep the current image and a pre-migration backup of all stores for rollback.
2. From this directory, set a unique local image name and an absolute path to a private runtime file outside the build context. Use a file readable only by the operator. Never print resolved Compose configuration with credentials.
3. Supply the role selectors used at build time and the runtime service settings from the provider guide. A container's loopback is its own network namespace. For external services configure both verified TLS modes with dedicated DNS names, certificate chains and an HTTPS reverse proxy. Never relax endpoint validation to reach a local CLI project.
4. Build and validate the definition. Only the generated server and public files enter the runtime image.

```sh
export OR3_SOURCE_IMAGE=or3-supabase:local-candidate
export OR3_SERVER_ENV=/absolute/private/server.env
docker build -f Dockerfile -t "$OR3_SOURCE_IMAGE" ../../or3-chat/.output
docker compose -p or3-source-candidate config --quiet
```

For an authorized source rollout, stop writers and use a separate test database, preserved Auth identities and a private bucket. Start with `docker compose -p or3-source-candidate up -d --no-build`. Verify container health and `/api/ready`, then exercise login, an authorized write, a second device pull, file integrity, membership denial and sign-out. Readiness alone does not open the database. Never run candidate workers against a live store alongside the old version. Stop the candidate with `docker compose -p or3-source-candidate stop`.

For upgrades, repeat with a new tag. Migration receipts are checked when the first pool opens. Preserve the prior image, configuration and coordinated pre-upgrade data. On failure, stop candidate workers, return to those original stores and configuration and verify the previous image before admitting traffic. A binary downgrade cannot reverse schema or identity changes. Never run the local recovery CLI against a remote service.
