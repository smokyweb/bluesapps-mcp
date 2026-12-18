# Bluesapps Publisher MCP

Remote Streamable HTTP MCP connector for Claude.ai. It validates prototypes, checks requested subdomain availability, prepares a deployment plan, and requires explicit user confirmation before deployment.

The production connector must receive `MCP_BEARER_TOKEN`, `COOLIFY_API_TOKEN`, and GitHub/Coolify credentials through the hosting platform's secret environment variables. Secrets are never committed to this repository.
