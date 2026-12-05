# Gitea CI/CD

The workflows in `.gitea/workflows/` use Gitea Actions; they are not GitHub
Actions workflows.

- `web.yaml` selects relevant Web changes with `test/web/select-web.cjs`, runs
  the Web tests, builds the Web image, and runs its HTTP/restart smoke test.
- `pocketbase.yaml` runs backend tests, builds PocketBase and watchdog images,
  and runs migration, race, watchdog, and packaging smoke tests.

Both workflows require a Linux AMD64 Gitea Actions runner with Docker/Buildx.
The Web workflow uses Node.js 22; the runner must allow the referenced
`actions/checkout` and Docker actions, either directly or through its configured
action mirror.

Image publishing is optional and is skipped unless all of these are configured
in the Gitea repository:

| Setting | Type | Purpose |
| --- | --- | --- |
| `PUBLIC_PREP_REGISTRY_HOST` | Variable | Private OCI registry hostname, without a scheme. |
| `PUBLIC_PREP_IMAGE_NAMESPACE` | Variable | Namespace/path in that registry. |
| `PUBLIC_PREP_REGISTRY_USERNAME` | Variable | Registry account used for publishing. |
| `PUBLIC_PREP_REGISTRY_TOKEN` | Secret | Registry access token. |

Publishing is limited to the default branch and requires the new
`PUBLIC_PREP_*` settings; the workflows have no registry or account defaults.
Build and smoke-test jobs do not require registry credentials. The workflows
publish tested images only; they do not deploy them. Portainer deployment
remains a separate manual operation using the image reference printed by the
workflow.
