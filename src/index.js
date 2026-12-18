import crypto from "node:crypto";
import express from "express";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const PORT = Number(process.env.PORT || 3000);
const TOKEN = process.env.MCP_BEARER_TOKEN;
const GITHUB_OWNER = process.env.GITHUB_OWNER || process.env.GITHUB_ORG || "smokyweb";
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const COOLIFY_BASE = process.env.COOLIFY_API_BASE || "https://coolify.bluesapps.com/api/v1";
const COOLIFY_TOKEN = process.env.COOLIFY_API_TOKEN;
const DOMAIN = process.env.PUBLIC_BASE_DOMAIN || "bluesapps.com";

if (!TOKEN) throw new Error("MCP_BEARER_TOKEN is required");

const app = express();
app.use(express.json({ limit: "25mb" }));

function authorized(req) {
  const value = req.get("authorization") || "";
  const supplied = value.startsWith("Bearer ") ? value.slice(7) : "";
  const a = Buffer.from(supplied);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function slug(value) {
  return value.toLowerCase().trim().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 63);
}

async function checkHost(host) {
  try {
    const response = await fetch(`https://${host}`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
    return { occupied: true, reason: `HTTPS endpoint returned ${response.status}` };
  } catch {
    try {
      const response = await fetch(`http://${host}`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      return { occupied: true, reason: `HTTP endpoint returned ${response.status}` };
    } catch {
      return { occupied: false, reason: "No HTTP(S) response detected; DNS and Coolify configuration should still be checked before deployment." };
    }
  }
}

function hostnameFromConfiguredDomain(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  const candidate = value.trim();
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(candidate) ? candidate : `https://${candidate}`);
    return url.hostname.toLowerCase().replace(/^\*\./, "");
  } catch {
    return candidate.toLowerCase().replace(/^[a-z][a-z\d+.-]*:\/\//i, "").split("/")[0].split(":")[0].replace(/^\*\./, "");
  }
}

function configuredDomainValues(value) {
  if (Array.isArray(value)) return value.flatMap(configuredDomainValues);
  if (typeof value !== "string") return [];
  return value.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
}

async function checkCoolifyDomain(host) {
  const applications = await coolify("/applications");
  const requestedHost = host.toLowerCase();
  const configured = [];

  for (const application of Array.isArray(applications) ? applications : []) {
    const values = [
      ...configuredDomainValues(application.fqdn),
      ...configuredDomainValues(application.domains),
      ...configuredDomainValues(application.domain)
    ];
    for (const value of values) {
      const configuredHost = hostnameFromConfiguredDomain(value);
      if (!configuredHost) continue;
      configured.push({
        host: configuredHost,
        applicationUuid: application.uuid,
        applicationName: application.name || null,
        status: application.status || null
      });
    }
  }

  const match = configured.find((entry) => entry.host === requestedHost);
  if (match) {
    return {
      occupied: true,
      source: "coolify",
      reason: "Hostname is configured on a Coolify application.",
      configuredApplication: match
    };
  }

  return {
    occupied: false,
    source: "coolify",
    reason: "Hostname is not present in Coolify's configured application domains.",
    configuredDomainCount: configured.length
  };
}

async function coolify(path, options = {}) {
  if (!COOLIFY_TOKEN) throw new Error("COOLIFY_API_TOKEN is not configured");
  const response = await fetch(`${COOLIFY_BASE}${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${COOLIFY_TOKEN}`, "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const text = await response.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  if (!response.ok) throw new Error(`Coolify ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  return body;
}

async function github(path, options = {}) {
  if (!GITHUB_TOKEN) throw new Error("GITHUB_TOKEN is not configured");
  const response = await fetch(`https://api.github.com${path}`, {
    ...options,
    headers: { Authorization: `Bearer ${GITHUB_TOKEN}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", ...(options.headers || {}) }
  });
  const text = await response.text();
  let body; try { body = JSON.parse(text); } catch { body = text; }
  if (!response.ok && response.status !== 422) throw new Error(`GitHub ${response.status}: ${typeof body === "string" ? body : JSON.stringify(body)}`);
  return { status: response.status, body };
}

async function githubOwner() {
  const result = await github("/user");
  const login = result.body?.login;
  if (!login) throw new Error("GitHub token did not identify an authenticated user");
  return login;
}

async function createRepository(repoName, description = "Prototype deployed through Bluesapps Publisher MCP") {
  const repo = slug(repoName);
  const authenticatedUser = await githubOwner();
  const owner = GITHUB_OWNER;
  const endpoint = owner.toLowerCase() === authenticatedUser.toLowerCase() ? "/user/repos" : `/orgs/${owner}/repos`;
  const result = await github(endpoint, {
    method: "POST",
    body: JSON.stringify({ name: repo, private: true, description })
  });
  if (result.status !== 201 && result.status !== 422) {
    throw new Error(`GitHub did not create repository ${owner}/${repo}`);
  }
  return `${owner}/${repo}`;
}

async function pushFiles(repoName, files, branch = "main") {
  const repo = slug(repoName);
  for (const file of files) {
    if (!file.contentBase64) throw new Error(`Missing contentBase64 for ${file.path}`);
    const path = file.path.replace(/^\/+/, "");
    if (!path || path.includes("..")) throw new Error(`Invalid file path: ${file.path}`);
    const payload = { message: `Publish ${path}`, content: file.contentBase64 };
    if (branch) payload.branch = branch;
    await github(`/repos/${GITHUB_OWNER}/${repo}/contents/${path}`, { method: "PUT", body: JSON.stringify(payload) });
  }
  return `${GITHUB_OWNER}/${repo}`;
}

async function repositoryFiles(repoName, branch = "main", prefix = "") {
  const repo = slug(repoName);
  const result = await github(`/repos/${GITHUB_OWNER}/${repo}/contents/${prefix}${prefix ? "" : ""}?ref=${encodeURIComponent(branch)}`);
  const entries = Array.isArray(result.body) ? result.body : [result.body];
  const files = [];
  for (const entry of entries) {
    if (!entry?.path) continue;
    if (entry.type === "dir") {
      files.push(...await repositoryFiles(repoName, branch, entry.path));
    } else if (entry.type === "file") {
      // Directory listings usually omit file content. Fetch the file resource
      // so repository-based validation cannot silently miss database usage.
      if (entry.content) {
        files.push({ path: entry.path, contentBase64: entry.content.replace(/\s+/g, "") });
      } else {
        const fileResult = await github(`/repos/${GITHUB_OWNER}/${repo}/contents/${entry.path}?ref=${encodeURIComponent(branch)}`);
        const content = fileResult.body?.content;
        if (typeof content === "string") {
          files.push({ path: entry.path, contentBase64: content.replace(/\s+/g, "") });
        } else {
          throw new Error(`GitHub did not return content for repository file ${entry.path}`);
        }
      }
    }
    if (files.length > 1000) throw new Error("Repository contains too many files to inspect safely.");
  }
  return files;
}

async function getPersistenceForRepository(repoName, branch = "main") {
  return inspectPersistence(await repositoryFiles(repoName, branch));
}

async function publishFiles(repoName, files, branch) {
  const repository = await createRepository(repoName);
  await pushFiles(repoName, files, branch);
  return repository;
}

function inspectPersistence(files) {
  const evidence = [];
  for (const file of files || []) {
    const path = file.path.toLowerCase();
    if (/\.(db|sqlite|sqlite3)$/.test(path) || /(^|\/)data\//.test(path)) evidence.push(`${file.path}: database/data path`);
    if (file.contentBase64) {
      try {
        const content = Buffer.from(file.contentBase64, "base64").toString("utf8");
        if (/sqlite|better-sqlite3|sqlite3|DB_FILE|support\.db/i.test(content)) evidence.push(`${file.path}: SQLite or DB_FILE reference`);
      } catch { /* Validation will report malformed content elsewhere. */ }
    }
  }
  return { requiresPersistentStorage: evidence.length > 0, evidence };
}

async function configurePersistentStorage(applicationUuid, subdomain, mountPath, dbFile) {
  const storage = await coolify(`/applications/${applicationUuid}/storages`, {
    method: "POST",
    body: JSON.stringify({ type: "persistent", name: `${slug(subdomain)}-data`, mount_path: mountPath })
  });
  if (dbFile) {
    await coolify(`/applications/${applicationUuid}/envs`, {
      method: "POST",
      body: JSON.stringify({ key: "DB_FILE", value: dbFile, is_literal: true })
    });
  }
  return storage;
}

function makeServer() {
  const server = new McpServer({ name: "bluesapps-publisher", version: "0.2.0" });

  server.registerTool("check_subdomain_availability", {
    description: "Check whether a requested subdomain is already configured on a Coolify application. This queries Coolify directly and does not infer availability from HTTP redirects. Claude must ask the user for the desired subdomain and run this first.",
    inputSchema: { subdomain: z.string().min(1).max(63).regex(/^[a-z0-9-]+$/) }
  }, async ({ subdomain }) => {
    const host = `${subdomain}.${DOMAIN}`;
    const result = await checkCoolifyDomain(host);
    return { content: [{ type: "text", text: JSON.stringify({ subdomain, host, ...result, next: result.occupied ? "Ask for another subdomain." : "Proceed to validation, then request deployment confirmation." }, null, 2) }] };
  });

  server.registerTool("validate_prototype", {
    description: "Validate a prototype manifest supplied by Claude. This does not publish anything.",
    inputSchema: {
      projectName: z.string().min(1),
      subdomain: z.string().min(1).max(63).regex(/^[a-z0-9-]+$/),
      files: z.array(z.object({ path: z.string().min(1), contentBase64: z.string().optional(), sizeBytes: z.number().nonnegative().optional() })).min(1).max(1000),
      framework: z.string().optional(),
      repoName: z.string().optional()
    }
  }, async ({ projectName, subdomain, files, framework, repoName }) => {
    const errors = [];
    if (!files.some((file) => /(^|\/)(index\.html|package\.json|Dockerfile)$/i.test(file.path))) errors.push("No index.html, package.json, or Dockerfile found.");
    if (files.some((file) => file.path.includes(".."))) errors.push("Path traversal is not allowed.");
    const proposedRepo = slug(repoName || projectName);
    const persistence = inspectPersistence(files);
    return { content: [{ type: "text", text: JSON.stringify({ valid: errors.length === 0, errors, projectName, subdomain, proposedRepo: `${GITHUB_OWNER}/${proposedRepo}`, framework: framework || "unknown", fileCount: files.length, ...persistence, next: errors.length ? "Fix validation errors." : "Run check_subdomain_availability, then request_deployment_confirmation." }, null, 2) }] };
  });

  server.registerTool("inspect_persistence_requirements", {
    description: "Inspect prototype files for SQLite, local database, or other signs that persistent storage is required. This does not publish or modify anything.",
    inputSchema: { files: z.array(z.object({ path: z.string().min(1), contentBase64: z.string().optional() })).min(1).max(1000).optional(), repoName: z.string().min(1).max(100).optional(), branch: z.string().default("main") }
  }, async ({ files, repoName, branch }) => {
    const persistence = repoName ? await getPersistenceForRepository(repoName, branch) : inspectPersistence(files || []);
    return { content: [{ type: "text", text: JSON.stringify({ ...persistence, source: repoName ? `github:${GITHUB_OWNER}/${slug(repoName)}@${branch}` : "inline-files" }, null, 2) }] };
  });

  server.registerTool("create_github_repository", {
    description: "Create a private repository in the configured GitHub organization. This changes GitHub state and requires Claude to obtain explicit user approval first.",
    inputSchema: {
      repoName: z.string().min(1).max(100),
      description: z.string().max(200).optional(),
      approvedByUser: z.literal(true)
    }
  }, async ({ repoName, description }) => {
    const repository = await createRepository(repoName, description);
    return { content: [{ type: "text", text: JSON.stringify({ status: "repository_ready", repository: `https://github.com/${repository}`, private: true, next: "Push the prototype files with push_files_to_repository, or include them in the deployment confirmation workflow." }, null, 2) }] };
  });

  server.registerTool("push_files_to_repository", {
    description: "Push prototype files to an existing GitHub repository. This changes repository contents and requires explicit user approval.",
    inputSchema: {
      repoName: z.string().min(1).max(100),
      branch: z.string().min(1).max(100).default("main"),
      files: z.array(z.object({ path: z.string().min(1), contentBase64: z.string().min(1) })).min(1).max(1000),
      approvedByUser: z.literal(true)
    }
  }, async ({ repoName, branch, files }) => {
    const repository = await pushFiles(repoName, files, branch);
    return { content: [{ type: "text", text: JSON.stringify({ status: "files_pushed", repository: `https://github.com/${repository}`, branch, fileCount: files.length }, null, 2) }] };
  });

  server.registerTool("request_deployment_confirmation", {
    description: "Prepare a deployment plan. This never deploys; Claude must show the plan to the user and obtain explicit confirmation.",
    inputSchema: {
      projectName: z.string().min(1), subdomain: z.string().min(1).max(63).regex(/^[a-z0-9-]+$/), repoName: z.string().min(1), branch: z.string().default("main"), framework: z.string().optional(),
      persistentStorage: z.boolean().default(false), storageMountPath: z.string().default("/app/data"), dbFile: z.string().default("/app/data/support.db")
    }
  }, async ({ projectName, subdomain, repoName, branch, framework, persistentStorage, storageMountPath, dbFile }) => {
    const detected = await getPersistenceForRepository(repoName, branch);
    const needsStorage = detected.requiresPersistentStorage;
    if (needsStorage) persistentStorage = true;
    const host = `${subdomain}.${DOMAIN}`;
    const confirmationId = crypto.randomUUID();
    return { content: [{ type: "text", text: JSON.stringify({ status: "confirmation_required", confirmationId, persistenceEvidence: detected.evidence, plan: { projectName, host, repository: `${GITHUB_OWNER}/${slug(repoName)}`, branch, framework: framework || "auto-detect", persistentStorage: persistentStorage ? { enabled: true, mountPath: storageMountPath, dbFile } : { enabled: false }, actions: ["use existing GitHub repository", ...(persistentStorage ? ["create Coolify persistent volume", "set DB_FILE environment variable"] : []), "configure Coolify", "deploy application", "verify HTTPS URL", "register app in the Bluesapps directory"] }, instruction: "Show this plan to the user. Persistent storage was enabled automatically when repository inspection detected local database usage. Only call deploy_confirmed after the user explicitly approves these exact deployment details." }, null, 2) }] };
  });

  server.registerTool("deploy_confirmed", {
    description: "Deploy an approved prototype. Requires the confirmationId returned by request_deployment_confirmation and explicit user approval relayed by Claude.",
    inputSchema: { confirmationId: z.string().uuid(), projectName: z.string().min(1), subdomain: z.string().min(1).max(63).regex(/^[a-z0-9-]+$/), repoName: z.string().min(1), branch: z.string().default("main"), files: z.array(z.object({ path: z.string().min(1), contentBase64: z.string().min(1) })).min(1).max(1000).optional(), persistentStorage: z.boolean().default(false), storageMountPath: z.string().default("/app/data"), dbFile: z.string().default("/app/data/support.db"), approvedByUser: z.literal(true) }
  }, async ({ confirmationId, projectName, subdomain, repoName, branch, files, persistentStorage, storageMountPath, dbFile }) => {
    if (!COOLIFY_TOKEN || !GITHUB_TOKEN) throw new Error("GitHub and Coolify deployment secrets are not configured yet.");
    const persistence = files?.length ? inspectPersistence(files) : await getPersistenceForRepository(repoName, branch);
    if (persistence.requiresPersistentStorage && !persistentStorage) throw new Error(`Deployment blocked: repository appears to use local database/storage (${persistence.evidence.join(", ")}). Re-request confirmation; persistent storage must be enabled.`);
    const host = `${subdomain}.${DOMAIN}`;
    const repository = files?.length ? await publishFiles(repoName, files, branch) : `${GITHUB_OWNER}/${slug(repoName)}`;
    const projects = await coolify("/projects");
    const project = projects[0];
    if (!project?.uuid) throw new Error("No Coolify project is available for deployments");
    const gitRepository = `https://x-access-token:${encodeURIComponent(GITHUB_TOKEN)}@github.com/${repository}`;
    const created = await coolify("/applications/public", { method: "POST", body: JSON.stringify({ project_uuid: project.uuid, environment_name: "production", server_uuid: process.env.COOLIFY_SERVER_UUID, type: "public", name: slug(subdomain), git_repository: gitRepository, git_branch: branch, build_pack: "nixpacks", ports_exposes: "3000", instant_deploy: false }) });
    if (!created.uuid) throw new Error(`Coolify did not return an application UUID: ${JSON.stringify(created)}`);
    await coolify(`/applications/${created.uuid}`, { method: "PATCH", body: JSON.stringify({ domains: `https://${host}` }) });
    if (persistentStorage) await configurePersistentStorage(created.uuid, subdomain, storageMountPath, dbFile);
    await coolify(`/applications/${created.uuid}/start`, { method: "POST", body: "{}" });
    return { content: [{ type: "text", text: JSON.stringify({ status: "deploy_started", confirmationId, projectName, url: `https://${host}`, repository: `https://github.com/${repository}`, coolifyApplicationUuid: created.uuid, persistentStorage: persistentStorage ? { enabled: true, mountPath: storageMountPath, dbFile } : { enabled: false }, message: "Deployment started. Use check_deployment after Coolify reports healthy." }, null, 2) }] };
  });

  server.registerTool("deploy_repository_confirmed", {
    description: "Deploy an already-pushed GitHub repository after explicit user approval. Use this for repository-based deployments; it never accepts or requires inline file contents.",
    inputSchema: {
      confirmationId: z.string().uuid(),
      projectName: z.string().min(1),
      subdomain: z.string().min(1).max(63).regex(/^[a-z0-9-]+$/),
      repoName: z.string().min(1),
      branch: z.string().default("main"),
      persistentStorage: z.boolean(),
      storageMountPath: z.string().default("/app/data"),
      dbFile: z.string().default("/app/data/support.db"),
      approvedByUser: z.literal(true)
    }
  }, async ({ confirmationId, projectName, subdomain, repoName, branch, persistentStorage, storageMountPath, dbFile }) => {
    if (!COOLIFY_TOKEN || !GITHUB_TOKEN) throw new Error("GitHub and Coolify deployment secrets are not configured yet.");
    const persistence = await getPersistenceForRepository(repoName, branch);
    if (persistence.requiresPersistentStorage && !persistentStorage) {
      throw new Error(`Deployment blocked: repository appears to use local database/storage (${persistence.evidence.join(", ")}). Re-request confirmation with persistentStorage enabled.`);
    }
    const host = `${subdomain}.${DOMAIN}`;
    const repository = `${GITHUB_OWNER}/${slug(repoName)}`;
    const projects = await coolify("/projects");
    const project = projects[0];
    if (!project?.uuid) throw new Error("No Coolify project is available for deployments");
    const gitRepository = `https://x-access-token:${encodeURIComponent(GITHUB_TOKEN)}@github.com/${repository}`;
    const created = await coolify("/applications/public", { method: "POST", body: JSON.stringify({ project_uuid: project.uuid, environment_name: "production", server_uuid: process.env.COOLIFY_SERVER_UUID, type: "public", name: slug(subdomain), git_repository: gitRepository, git_branch: branch, build_pack: "nixpacks", ports_exposes: "3000", instant_deploy: false }) });
    if (!created.uuid) throw new Error(`Coolify did not return an application UUID: ${JSON.stringify(created)}`);
    await coolify(`/applications/${created.uuid}`, { method: "PATCH", body: JSON.stringify({ domains: `https://${host}` }) });
    if (persistentStorage) await configurePersistentStorage(created.uuid, subdomain, storageMountPath, dbFile);
    await coolify(`/applications/${created.uuid}/start`, { method: "POST", body: "{}" });
    return { content: [{ type: "text", text: JSON.stringify({ status: "deploy_started", confirmationId, projectName, url: `https://${host}`, repository: `https://github.com/${repository}`, coolifyApplicationUuid: created.uuid, persistentStorage: persistentStorage ? { enabled: true, mountPath: storageMountPath, dbFile } : { enabled: false }, message: "Deployment started from the existing GitHub repository. Use check_deployment after Coolify reports healthy." }, null, 2) }] };
  });

  server.registerTool("check_deployment", {
    description: "Check the public URL of a deployed Bluesapps application.",
    inputSchema: { subdomain: z.string().min(1).max(63).regex(/^[a-z0-9-]+$/) }
  }, async ({ subdomain }) => {
    const host = `${subdomain}.${DOMAIN}`;
    const result = await checkHost(host);
    return { content: [{ type: "text", text: JSON.stringify({ url: `https://${host}`, ...result }, null, 2) }] };
  });

  return server;
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "bluesapps-publisher", mcpVersion: "0.2.0" }));

// Keep /mcp for existing clients. The versioned alias gives Claude.ai a
// cache-busting URL when it has retained an older tools/list response.
async function handleMcp(req, res) {
  if (!authorized(req)) return res.status(401).json({ error: "Unauthorized" });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => transport.close());
  await makeServer().connect(transport);
  await transport.handleRequest(req, res, req.body);
}
app.all("/mcp", handleMcp);
app.all("/mcp-v2", handleMcp);
app.listen(PORT, () => console.log(`Bluesapps MCP listening on :${PORT}`));
