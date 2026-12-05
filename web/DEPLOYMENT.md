# Web Deployment

The Web image is a static nginx site for Admin, Team, Control Center and BLE
Test. It does not contain PocketBase, credentials, game answers or a radio
service. This repository provides no remote deployment automation; the
operator manages image publication, TLS, reverse proxy and rollout.

## Image and CI

Build the image from the `web` directory. The
[Gitea workflow](../docs/Gitea-CI-CD.md) selects relevant Web changes, runs
tests, builds the image and performs an HTTP/restart smoke. It requires the
documented Linux AMD64 Docker/Buildx runner. Optional registry publication is
not deployment. Pin deployed images by immutable digest.

From the repository root:

```powershell
node --test test\web\*.test.mjs test\web\*.test.cjs
docker build -t quest-web-local web
node test\web\image-smoke.cjs --image quest-web-local
```

The smoke uses a disposable container and does not expose an application port.

## Stack and runtime configuration

Use the standalone [Portainer stack](deploy/portainer.stack.yaml). The
[environment example](deploy/.env.example) contains placeholders only.
For example, `https://quest.example.invalid/` represents the public Web
origin; replace it with your own configured origin.

| Variable | Purpose |
| --- | --- |
| `QUEST_WEB_IMAGE` | Required image reference; prefer an immutable digest. |
| `POCKETBASE_URL` | Public runtime configuration for the PocketBase origin; HTTPS for deployment. |
| `QUEST_WEB_PORT` | Host HTTP port (default 8088), mapped to container port 8080. |
| `QUEST_WEB_BIND_ADDRESS` | Host bind address (default `127.0.0.1`). |

The startup script validates `POCKETBASE_URL`, writes
`admin/runtime-config.json` with `no-store` behavior and limits Content
Security Policy `connect-src` to the configured PocketBase origin. An invalid
URL prevents startup. The URL is public configuration, not a secret; do not
place tokens or passwords in it. The application does not embed an instance
URL in JavaScript modules.

The image serves `/admin/`, `/team/`, `/control-center/`, `/ble-test/` and
`/healthz`. `/` redirects to the Control Center. Missing resources return 404;
there is no SPA fallback. The health endpoint checks nginx availability, not
PocketBase or radio health.

## Reverse proxy and browser requirements

Terminate public TLS at the reverse proxy and keep the internal nginx service
on its configured HTTP network. Choose a topology explicitly:

- Same Docker host: keep the web bind at loopback and proxy to
  `http://127.0.0.1:8088`.
- Separate proxy host: bind to the Docker host's LAN address, restrict it with
  a firewall and proxy to that address.
- Proxy in Docker: container loopback is not the Docker host. Use a
  specifically configured host route or a shared external network and the
  `web:8080` service alias.

Forward the original host and HTTPS scheme. Do not cache HTML, modules or
runtime configuration; preserve the shipped CSP, `nosniff`, `no-referrer`,
frame-denial and `Permissions-Policy: serial=(self), bluetooth=(self)`
headers. Do not inject third-party scripts/CDNs or host untrusted apps on the
same origin: Admin handles privileged bearer tokens.

PocketBase CORS and proxy settings are separate operator configuration. From
the deployed Web origin, verify TLS, `Authorization`, `Content-Type` and
`Idempotency-Key` preflight headers, authenticated `quest_users` requests,
route authorization and SSE at `/api/realtime`. Disable buffering for the
PocketBase SSE proxy and permit long-lived reads. The web container needs no
USB device: WebSerial accesses the computer running the browser.

Physical Gateway operation requires a supported Chromium desktop browser on
the final HTTPS origin (or localhost during development), `navigator.serial`,
user permission and a user gesture to select/reconnect the port. Do not use
an iframe or untrusted HTTP LAN origin. Close other serial tools before
connecting.

## Browser persistence and safe updates

Persistent login is opt-in. When enabled, bearer tokens are stored in browser
localStorage with expiry metadata; they are not encrypted, not HttpOnly
cookies, and the browser must read them to call PocketBase. Use a trusted,
isolated origin, restrictive CSP, short suitable token lifetimes, workstation
security and role-separated accounts. Clearing local access does not revoke a
token already copied; revoke sessions server-side if a workstation is
compromised.

IndexedDB may contain unacknowledged radio envelopes. Do not clear browser
storage or change profiles/origins as a routine deployment step. A new origin
does not migrate permissions or queued work. Reconnect using the original
profile/server and follow [Bridge Reliability](../docs/Bridge-Reliability.md).

For a manual update, work outside a live session, record the old image digest
and non-secret stack settings, pull the new immutable digest and redeploy only
the Web stack. Verify health and all four paths over HTTPS, reload Admin,
authenticate the intended roles and reconnect USB by explicit user gesture.
No PocketBase volume or migration should change during a Web-only rollout.
Rollback is the same manual process using the previous digest; it does not
reset browser state.

## Validation boundaries

Node tests and image smokes validate browser modules, static assets, headers,
configuration and container behavior. They do not prove deployed TLS/CORS,
real WebSerial reconnect, Buddy reception, RF, or event-scale performance.
Validate those separately on the actual configured origin and hardware.
