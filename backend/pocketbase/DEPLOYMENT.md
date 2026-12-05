# PocketBase Deployment

This guide describes manual deployment preparation. The repository does not
deploy to a remote host. Operators must adapt placeholders and validate the
target environment; no domain, registry, volume, account or credential is
assumed.

## Image and CI

The Docker build context is `backend/pocketbase`. The image is based on the
official PocketBase 0.40.5 release and supports Linux AMD64 and ARM64.
The Dockerfile verifies the upstream binary checksum and copies only the
versioned hooks and migrations. Do not change the PocketBase version without
revalidating the checksum, flags, migrations, hooks and tests.

The [Gitea CI/CD guide](../../docs/Gitea-CI-CD.md) covers the Linux AMD64
Docker/Buildx runner and optional private registry publishing. Workflows test
and build images; they do not deploy them. Use immutable image digests for
deployment. A private registry and its read-only credentials are optional and
must remain outside the repository.

From the repository root, local validation is:

```powershell
node --test test\backend\*.test.cjs
docker build --platform linux/amd64 -t quest-pb-local backend\pocketbase
node test\backend\pocketbase-smoke.cjs --image quest-pb-local
```

The smoke uses disposable containers and data; it is not a production health
check.

## Services and secrets

The [Compose stack](compose.yaml) binds PocketBase to `127.0.0.1:8090` and
persists data under `pb_data`. It also starts `quest-clock`, which calls the
protected server clock route; provision an application user in `quest_users`
with exact role `quest_clock`. Keep its password file outside Git and set
`QUEST_CLOCK_IDENTITY` and `QUEST_CLOCK_PASSWORD_FILE` before Compose startup.
The clock service has no published host port and depends on a healthy
PocketBase service. For local setup and test accounts, see the
[PocketBase README](README.md).

For Portainer, use [portainer.stack.yaml](portainer.stack.yaml) and supply
values through the stack's protected configuration:

| Variable | Requirement |
| --- | --- |
| `QUEST_PB_IMAGE` | Immutable image reference, preferably digest-pinned. |
| `PB_DATA_VOLUME`, `PB_PUBLIC_VOLUME` | Exact pre-created Docker volume names. |
| `ENCRYPTION` | Stable, randomly generated 32-character key, kept in an external secrets vault and included with backup materials. |
| `QUEST_CLOCK_IMAGE` | Tested clock image version/digest. |
| `QUEST_CLOCK_IDENTITY`, `QUEST_CLOCK_SECRET_PATH` | Dedicated account and absolute host path to its secret file, mounted read-only. |

PocketBase's encryption key protects application settings, not the entire
SQLite database or files. Preserve the exact existing key when restoring or
upgrading. Docker/Portainer administrators can read container environment
variables, so restrict access and do not include full environments in logs or
screenshots. Do not mount replacement `pb_hooks` or `pb_migrations` volumes over
the files packaged in the image.

The watchdog ticks on a sub-second schedule; its service health is not implied
by `/api/health`. Monitor both services, host UTC/NTP, restarts and the
server's watchdog diagnostics. Clock and bridge readiness requirements are
described in [Race](../../docs/Race.md) and
[Bridge Reliability](../../docs/Bridge-Reliability.md). Never fabricate
readiness evidence by editing server records.

## New installation

1. Select the PocketBase image digest, domain, TLS termination, volumes and
   backup location. Provision external secrets before starting the stack.
2. Create new, explicitly named data and public volumes. Do not reuse or delete
   an existing `pb_data` volume by assumption.
3. Configure the standalone stack and deploy manually. PocketBase applies
   migrations on startup; inspect private logs and wait for the service health
   check. A migration/decryption error is not successful deployment.
4. Bootstrap the PocketBase superuser from its one-time link in private logs.
   Do not publish the link. Create application accounts explicitly; migrations
   do not seed credentials. Clients use `quest_users` roles such as
   `quest_admin` and `quest_bridge`; the clock service uses `quest_clock`.
5. From the configured web origin, verify TLS, CORS/preflight, authentication,
   route authorization, public snapshot, and SSE. Only the public snapshot and
   intended public endpoints should be accessible without operator role.

Before any event, follow [Session Operations](../../docs/Session-Operations.md)
and verify the bridge and watchdog requirements. No service is deployed by
these instructions.

## Upgrade, backup and rollback

Upgrades and schema migrations require a maintenance window, no active duel,
and a tested restore plan.

1. Record the current image digest, PocketBase version, stack settings, actual
   volume names and the exact encryption key. Do not expose credentials in a
   report.
2. Stop all writers, including PocketBase, then make a **cold backup of the
   complete data volume and relevant public files**. Keep the encryption key
   separately and copy backups off-host. Copying only `data.db` while SQLite
   is writing is not a valid backup.
3. Restore the backup to a separate test volume/server and validate it with the
   previous image before testing the candidate. Keep old images and volumes
   until an explicit acceptance decision.
4. Deploy the new immutable image with the same intended volumes, encryption
   key, network and clock service. Inspect migration logs and verify health,
   authentication, retained records, authorized routes and watchdog activity.
5. If rollback is needed, stop the new service and restore the tested backup
   and previous image as an operator-controlled procedure. Do not run
   destructive `migrate down` steps against production data. Some schema
   rollbacks deliberately refuse when they would truncate audit records.

Lease rearming is not a deployment workaround. It is allowed only for the same
owner, bridge instance and Gateway boot, outside an active duel; see
[Bridge Reliability](../../docs/Bridge-Reliability.md). Never alter cursors,
leases, acknowledgements or session configuration directly to force a
successful status.

## Validation boundaries

Node tests validate code and domain rules. PocketBase smokes validate routes
and migrations against disposable local data. Docker builds validate the
packaging on the architecture actually built. Gitea's Linux AMD64 workflow
does not qualify ARM64 deployment, live backups, hosted CORS/TLS, radio,
hardware or event-scale operation.
