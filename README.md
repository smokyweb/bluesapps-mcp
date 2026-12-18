# Bluesapps Publisher MCP

Remote Streamable HTTP MCP connector for Claude.ai. It validates prototypes, checks requested subdomain availability, can create private GitHub repositories and push prototype files, prepares a deployment plan, and requires explicit user confirmation before deployment.

If Claude.ai retains an older tool list for `/mcp`, reconnect it using the cache-busting endpoint `https://bluesapps-mcp.bluesapps.com/mcp-v2`.

Repository workflow:

1. Call `create_github_repository` with `approvedByUser: true`.
2. Call `push_files_to_repository` with the prototype files and `approvedByUser: true`.
3. Check the requested subdomain, prepare the deployment plan, and deploy only after explicit approval.

Persistence safety:

- `validate_prototype` and `inspect_persistence_requirements` identify SQLite/local database usage, including by reading an existing GitHub repository when Claude has already pushed the files.
- Repository-based deployment does not require resending files as inline base64. The connector can deploy an existing repository and inspect it for persistence requirements.
- SQLite-style deployments automatically get `persistentStorage: true` in the confirmation plan and are blocked unless that setting is preserved in the approved deployment call.
- Persistent storage is created in Coolify at `/app/data` by default, and `DB_FILE` is set to `/app/data/support.db`.

The production connector must receive `MCP_BEARER_TOKEN`, `COOLIFY_API_TOKEN`, and GitHub/Coolify credentials through the hosting platform's secret environment variables. Secrets are never committed to this repository.
