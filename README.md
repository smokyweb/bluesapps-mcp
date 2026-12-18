# Bluesapps Publisher MCP

Remote Streamable HTTP MCP connector for Claude.ai. It validates prototypes, checks requested subdomain availability, can create private GitHub repositories and push prototype files, prepares a deployment plan, and requires explicit user confirmation before deployment.

Repository workflow:

1. Call `create_github_repository` with `approvedByUser: true`.
2. Call `push_files_to_repository` with the prototype files and `approvedByUser: true`.
3. Check the requested subdomain, prepare the deployment plan, and deploy only after explicit approval.

Persistence safety:

- `validate_prototype` and `inspect_persistence_requirements` identify SQLite/local database usage.
- SQLite-style deployments are blocked unless `persistentStorage: true` is included in the approved plan and deployment call.
- Persistent storage is created in Coolify at `/app/data` by default, and `DB_FILE` is set to `/app/data/support.db`.

The production connector must receive `MCP_BEARER_TOKEN`, `COOLIFY_API_TOKEN`, and GitHub/Coolify credentials through the hosting platform's secret environment variables. Secrets are never committed to this repository.
