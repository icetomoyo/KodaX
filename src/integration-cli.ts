import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  createAgentExecutorPlane,
  type AgentCredentialBroker,
  type AgentTaskSnapshot,
  type ExternalAgentRegistration,
  type McpServerConfig,
} from "@kodax-ai/agent";
import {
  createExtensionRuntime,
  loadMarkdownAgentScope,
  resolveExtensionEntrypoint,
} from "@kodax-ai/coding";
import {
  IntegrationConfigController,
  KODAX_CONFIG_FILE,
  KODAX_DIR,
  KODAX_EXAMPLE_CONFIG_FILE,
  KODAX_INTEGRATION_EXAMPLE_FILES,
  getConfigTemplate,
  migrateLegacyIntegrationConfig,
  parseExtensionsIntegrationDocument,
  planLegacyIntegrationMigration,
  readExtensionsIntegration,
  readMcpIntegration,
  removeMcpServer,
  resolveIntegrationConfigPath,
  upsertMcpServer,
  writeIntegrationDocument,
  KODAX_VERSION,
} from "@kodax-ai/host/headless";
import type { Command } from "commander";
import { INTEGRATION_COMMAND_DESCRIPTIONS } from './integration-cli-lazy.js';
import { reported, withJsonOption } from './cli/output.js';

import {
  migrateA2AIntegrationV1,
  removeA2AOutboundAgent,
  setA2AOutboundAgentEnabled,
  setA2AServerConfig,
  upsertA2AOutboundAgent,
} from "@kodax-ai/host/internal/a2a/config";
import {
  CONFIGURED_A2A_TASK_RESPONSE_BYTES,
  configuredA2AArtifactPolicy,
  createA2AAgentExecutorFactory,
  discoverA2ARegistration,
  inspectA2AIntegration,
  migrateA2ALegacyTaskOwners,
  parseA2AIntegrationDocument,
  readA2AIntegration,
  type A2AAgentCard,
  type A2AIntegrationDocument,
  type A2ANetworkPolicy,
  type A2AOutboundEffect,
  type A2AOutboundAgentConfig,
  type A2AServerConfig,
} from "@kodax-ai/host/internal/a2a/index";
import { mergeCommandOptionsWithGlobals, removedHostProfileOption } from "./cli_option_helpers.js";
import { connectHostRpc } from "@kodax-ai/host/internal/host-protocol/client";
import { createKodaXHostClient } from "@kodax-ai/host/host-client";
import {
  isRuntimeDaemonOwnerPidAlive,
  observeRuntimeDaemonHealth,
  runtimeDaemonEndpointFromState,
} from "@kodax-ai/host/internal/runtime-daemon/lifecycle";
import { dialRuntimeDaemonHostRpc, type RuntimeDaemonEndpoint } from "@kodax-ai/host/internal/runtime-daemon/transport";
import {
  classifyRuntimeDaemonHealth,
  isSameRuntimeDaemonPath,
  readRuntimeDaemonLockOwner,
  readRuntimeDaemonToken,
  resolveRuntimeDaemonPathsFromConfigHome,
} from "@kodax-ai/host/internal/runtime-daemon/state";
import {
  doctorSandboxExecution,
  prepareSandboxRuntimeForSetup,
  sandboxRuntimeCapability,
  sandboxSetupGuidance,
} from "@kodax-ai/host/internal/sandbox-runtime";

function stdout(value: string): void {
  process.stdout.write(`${value}\n`);
}

function stderr(value: string): void {
  process.stderr.write(`${value}\n`);
}

async function assertA2AConfigOwnerCompatible(
  configHome = KODAX_DIR,
  requireStopped = false,
): Promise<void> {
  const resolvedConfigHome = path.resolve(configHome);
  const daemonRoot = path.join(resolvedConfigHome, "runtime", "daemon");
  if (!fs.existsSync(daemonRoot)) return;
  const profiles = fs
    .readdirSync(daemonRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  for (const profile of profiles) {
    const paths = resolveRuntimeDaemonPathsFromConfigHome(
      resolvedConfigHome,
      profile,
    );
    const observation = await observeRuntimeDaemonHealth(paths);
    if (fs.existsSync(paths.stateFile) && observation.state === undefined) {
      throw new Error(
        `Daemon profile "${profile}" has unreadable ownership state; clean or restart it before changing A2A configuration.`,
      );
    }
    const state = observation.state;
    if (state === undefined) {
      const lockOwner = readRuntimeDaemonLockOwner(paths.lockFile);
      if (lockOwner && isRuntimeDaemonOwnerPidAlive(lockOwner.pid, lockOwner.processStartIdentity, lockOwner.pidNamespace)) {
        throw new Error(
          `Daemon profile "${profile}" is starting without verifiable A2A config ownership; wait for it or stop it before changing A2A configuration.`,
        );
      }
      continue;
    }
    if (state.configHome === undefined) {
      throw new Error(
        `Running or stale daemon profile "${profile}" does not declare its A2A config home; restart or clean it with the current KodaX version before changing A2A configuration.`,
      );
    }
    if (!isSameRuntimeDaemonPath(state.configHome, resolvedConfigHome)) {
      throw new Error(
        `Daemon profile "${profile}" declares a different A2A config home; refuse to mutate ambiguous ownership state.`,
      );
    }
    const health = classifyRuntimeDaemonHealth(observation);
    if (
      requireStopped &&
      (health === "healthy" ||
        observation.pidAlive ||
        observation.endpointReachable)
    ) {
      throw new Error(
        `Daemon profile "${profile}" is still running; stop every daemon before explicitly migrating A2A config version 1.`,
      );
    }
    if (health === "stale" || health === "missing") continue;
    if (health !== "healthy") {
      throw new Error(
        `Daemon profile "${profile}" ownership cannot be verified; stop or restart it before changing A2A configuration.`,
      );
    }
    const cannotApply = (cause: unknown) => new Error(
      `Running daemon profile "${profile}" cannot safely apply A2A config version 2; restart it with the current KodaX version before changing A2A configuration.`,
      { cause },
    );
    let reloadsA2A: boolean;
    try {
      reloadsA2A = await hostReloadsA2AConfig(runtimeDaemonEndpointFromState(state), readRuntimeDaemonToken(paths));
    } catch (error: unknown) {
      throw cannotApply(error);
    }
    if (!reloadsA2A) throw cannotApply(new Error("The Host does not reload the A2A config."));
  }
}

/** Asks the running Host over v2 whether it watches and reloads the A2A config. */
async function hostReloadsA2AConfig(endpoint: RuntimeDaemonEndpoint, token: string | undefined): Promise<boolean> {
  if (token === undefined) throw new Error("The Host published no local credential.");
  const client = await createKodaXHostClient<'local'>({
    open: () => connectHostRpc(dialRuntimeDaemonHostRpc(endpoint), {
      client: { name: "kodax-a2a", version: KODAX_VERSION, instanceId: randomUUID() },
      auth: { scheme: "ipc", token },
    }),
  });
  try {
    const { integrations } = await client.call("host.get", {});
    return integrations?.domains.some((domain) => domain.domain === "a2a") ?? false;
  } finally {
    await client.close();
  }
}

function repeat(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function parseEffect(value: string): A2AOutboundEffect {
  if (!["none", "read", "write", "unknown"].includes(value))
    throw new Error("A2A effect must be none, read, write, or unknown.");
  return value as A2AOutboundEffect;
}

function parsePort(value: string): number {
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535)
    throw new Error("A2A port must be 1-65535.");
  return port;
}

function privateAllowed(url: URL, explicit: boolean): boolean {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return explicit || ["localhost", "127.0.0.1", "::1"].includes(hostname);
}

function assertLoopbackHostname(hostname: string): void {
  if (!["localhost", "127.0.0.1", "::1"].includes(hostname.toLowerCase())) {
    throw new Error(
      "The built-in A2A listener is loopback-only; use a reverse proxy for remote access.",
    );
  }
}

function networkPolicy(
  origins: readonly string[],
  allowPrivateAddresses: boolean,
  allowInsecureHttp = false,
): A2ANetworkPolicy {
  return {
    allowedOrigins: [...new Set(origins)],
    allowPrivateAddresses,
    allowInsecureHttp,
    requestTimeoutMs: 15_000,
    maxResponseBytes: 2_097_152,
    maxRedirects: 3,
  };
}

interface A2ANetworkOverrides {
  readonly allowPrivate?: boolean;
  readonly allowInsecureHttp?: boolean;
}

function configuredNetworkAccess(
  config: A2AOutboundAgentConfig,
  overrides: A2ANetworkOverrides,
): {
  readonly allowPrivateAddresses: boolean;
  readonly allowInsecureHttp: boolean;
} {
  return {
    allowPrivateAddresses:
      config.network?.allowPrivateAddresses === true ||
      overrides.allowPrivate === true,
    allowInsecureHttp:
      config.network?.allowInsecureHttp === true ||
      overrides.allowInsecureHttp === true,
  };
}

function configuredRegistrationInput(
  name: string,
  config: A2AOutboundAgentConfig,
) {
  return {
    agentId: `external:${name}`,
    agentCardUrl: config.cardUrl,
    ...(config.credentialEnv
      ? { credentialRef: `env:${config.credentialEnv}` }
      : {}),
    ...(config.authentication
      ? {
          authentication: {
            type: "oauth2-client-credentials" as const,
            scheme: config.authentication.scheme,
            issuer: config.authentication.issuer,
            tokenUrl: config.authentication.tokenUrl,
            clientId: config.authentication.clientId,
            clientSecretRef: `env:${config.authentication.clientSecretEnv}`,
            scopes: config.authentication.scopes,
            ...(config.authentication.resource
              ? { resource: config.authentication.resource }
              : {}),
            clientAuthentication: config.authentication.clientAuthentication,
          },
        }
      : {}),
    effects: { remote: config.effect },
  } as const;
}

async function discoverConfiguredAgent(
  name: string,
  overrides: A2ANetworkOverrides,
  requireEnabled = false,
): Promise<{
  readonly config: A2AIntegrationDocument["agents"][string];
  readonly card: A2AAgentCard;
  readonly registration: ExternalAgentRegistration;
}> {
  const config = readA2AIntegration(KODAX_DIR).document.agents[name];
  if (!config) throw new Error(`Unknown configured A2A Agent: ${name}.`);
  if (requireEnabled && !config.enabled)
    throw new Error(`Configured A2A Agent is disabled: ${name}.`);
  const cardUrl = new URL(config.cardUrl);
  const access = configuredNetworkAccess(config, overrides);
  const discovered = await discoverA2ARegistration(
    configuredRegistrationInput(name, config),
    {
      networkPolicy: networkPolicy(
        [cardUrl.origin],
        privateAllowed(cardUrl, access.allowPrivateAddresses),
        access.allowInsecureHttp,
      ),
      pollIntervalMs: 500,
    },
  );
  return {
    config,
    card: discovered.agentCard,
    registration: discovered.registration,
  };
}

function environmentCredentialBroker(): AgentCredentialBroker {
  const environmentName = (reference: string): string => {
    if (!reference.startsWith("env:") || reference.length === 4) {
      throw new Error(
        "Configured A2A credentials must use an environment reference.",
      );
    }
    return reference.slice(4);
  };
  return {
    isAvailable(reference) {
      const value = process.env[environmentName(reference)];
      return typeof value === "string" && value.length > 0;
    },
    async withCredential(reference, use) {
      const value = process.env[environmentName(reference)];
      if (!value) throw new Error("Configured A2A credential is unavailable.");
      return use(value);
    },
  };
}

function registrationInterfaceUrl(
  registration: ExternalAgentRegistration,
): URL {
  const value = registration.executorConfig?.interfaceUrl;
  if (typeof value !== "string")
    throw new Error("Configured A2A registration has no interface URL.");
  return new URL(value);
}

async function waitForA2ATask(
  getTask: () => Promise<AgentTaskSnapshot>,
): Promise<AgentTaskSnapshot> {
  let task = await getTask();
  while (task.state === "submitted" || task.state === "working") {
    await new Promise((resolve) => setTimeout(resolve, 50));
    task = await getTask();
  }
  return task;
}

async function callConfiguredAgent(
  name: string,
  prompt: string,
  overrides: A2ANetworkOverrides,
): Promise<AgentTaskSnapshot> {
  const { config, registration } = await discoverConfiguredAgent(
    name,
    overrides,
    true,
  );
  const access = configuredNetworkAccess(config, overrides);
  const cardUrl = new URL(config.cardUrl);
  const plane = await createAgentExecutorPlane({
    factories: [
      createA2AAgentExecutorFactory((active) => {
        const endpointUrl = registrationInterfaceUrl(active);
        const tokenUrl = config.authentication
          ? new URL(config.authentication.tokenUrl)
          : undefined;
        return {
          networkPolicy: networkPolicy(
            [
              cardUrl.origin,
              endpointUrl.origin,
              ...(tokenUrl ? [tokenUrl.origin] : []),
            ],
            privateAllowed(endpointUrl, access.allowPrivateAddresses) &&
              (tokenUrl === undefined ||
                privateAllowed(tokenUrl, access.allowPrivateAddresses)),
            access.allowInsecureHttp,
          ),
          maxTaskResponseBytes: CONFIGURED_A2A_TASK_RESPONSE_BYTES,
          pollIntervalMs: 500,
        };
      }),
    ],
    policy: () => ({ allowed: true }),
    credentialBroker: environmentCredentialBroker(),
    artifactPolicy: configuredA2AArtifactPolicy,
  });
  try {
    await plane.registrations.upsert(registration);
    const started = await plane.tasks.start({
      agentId: registration.agentId,
      objective: prompt,
      input: prompt,
      context: { actorId: "kodax-cli" },
      readOnly: config.effect === "none" || config.effect === "read",
    });
    return await waitForA2ATask(() => plane.tasks.get(started.taskId));
  } finally {
    await plane.close();
  }
}

function configureConfigCommands(program: Command, root?: Command): void {
  const config = root ?? program.command('config').description(INTEGRATION_COMMAND_DESCRIPTIONS.config);
  config
    .command("template [domain]")
    .description("Print the canonical core, mcp, a2a, or extensions template")
    .action((domain = "core") => {
      if (!["core", "mcp", "a2a", "extensions"].includes(domain))
        throw new Error("Unknown template domain.");
      stdout(
        getConfigTemplate(
          domain as "core" | "mcp" | "a2a" | "extensions",
        ).trimEnd(),
      );
    });
  withJsonOption(config
    .command("paths")
    .description("Print active and example configuration paths"))
    .action(reported(() => ({
        home: KODAX_DIR,
        core: KODAX_CONFIG_FILE,
        integrations: {
          mcp: resolveIntegrationConfigPath("mcp", KODAX_DIR),
          extensions: resolveIntegrationConfigPath("extensions", KODAX_DIR),
          a2a: resolveIntegrationConfigPath("a2a", KODAX_DIR),
        },
        coreExample: KODAX_EXAMPLE_CONFIG_FILE,
        integrationExamples: KODAX_INTEGRATION_EXAMPLE_FILES,
      })));
}

interface IntegrationDiskStatus {
  readonly domain: "mcp" | "a2a" | "extensions";
  readonly path: string;
  readonly state: "valid" | "invalid";
  readonly source?: "user" | "legacy-user" | "default";
  readonly revision?: string;
  readonly loadedAt?: string;
  readonly diagnostic?: string;
}

function integrationStatus(): readonly IntegrationDiskStatus[] {
  const domains = [
    {
      domain: "mcp" as const,
      read: () => readMcpIntegration(KODAX_DIR),
      fallbackPath: KODAX_CONFIG_FILE,
    },
    {
      domain: "a2a" as const,
      read: () => readA2AIntegration(KODAX_DIR),
      fallbackPath: undefined,
    },
    {
      domain: "extensions" as const,
      read: () => readExtensionsIntegration(KODAX_DIR),
      fallbackPath: KODAX_CONFIG_FILE,
    },
  ];
  return domains.map(({ domain, read, fallbackPath }) => {
    const configPath = resolveIntegrationConfigPath(domain, KODAX_DIR);
    try {
      const snapshot = read();
      return {
        domain,
        path: snapshot.path,
        state: "valid" as const,
        source: snapshot.source,
        revision: snapshot.revision,
        loadedAt: snapshot.loadedAt,
      };
    } catch {
      const usesLegacySource =
        !fs.existsSync(configPath) &&
        fallbackPath !== undefined &&
        fs.existsSync(fallbackPath);
      return {
        domain,
        path: usesLegacySource ? fallbackPath : configPath,
        state: "invalid" as const,
        source: usesLegacySource ? ("legacy-user" as const) : ("user" as const),
        diagnostic:
          "Integration configuration is invalid; check the file against its versioned schema.",
      };
    }
  });
}

function configureIntegrationManagement(program: Command, root?: Command): void {
  const integrations = root ?? program.command('integrations').description(INTEGRATION_COMMAND_DESCRIPTIONS.integrations);
  withJsonOption(integrations.command("status").description("Show whether each integration file is valid; exits 1 if one is not"))
    .action(reported(integrationStatus, integrationStatusText, allIntegrationsValid));
  withJsonOption(integrations.command("validate").description("Check every integration file; exits 1 if one is invalid"))
    .action(reported(integrationValidation, (result) => integrationStatusText(result.domains), (result) => result.ok));
  withJsonOption(integrations
    .command("reload")
    .description(
      "Validate current disk snapshots; running hosts watch independently",
    ))
    .action(reported(integrationValidation, (result) => integrationStatusText(result.domains), (result) => result.ok));
  withJsonOption(integrations
    .command("migrate")
    .option("--apply", "Create missing split files")
    .option(
      "--cleanup-legacy",
      "Remove migrated legacy fields from config.json",
    ))
    .action(reported((options: { apply?: boolean; cleanupLegacy?: boolean }) => {
      if (options.cleanupLegacy && !options.apply) {
        throw new Error("--cleanup-legacy requires --apply.");
      }
      const result = options.apply
        ? migrateLegacyIntegrationConfig({
            configHome: KODAX_DIR,
            cleanupLegacy: options.cleanupLegacy === true,
          })
        : planLegacyIntegrationMigration(KODAX_DIR);
      return result;
    }));
}

function allIntegrationsValid(domains: readonly IntegrationDiskStatus[]): boolean {
  return domains.every((domain) => domain.state === "valid");
}

function integrationValidation(): { readonly ok: boolean; readonly domains: readonly IntegrationDiskStatus[] } {
  const domains = integrationStatus();
  return { ok: allIntegrationsValid(domains), domains };
}

function integrationStatusText(domains: readonly IntegrationDiskStatus[]): string {
  return domains.map((domain) => {
    const line = `${domain.domain.padEnd(11)}${domain.state.padEnd(8)}${domain.path}`;
    return domain.diagnostic === undefined ? line : `${line}\n  ${domain.diagnostic}`;
  }).join("\n");
}

function configureMcpCommands(program: Command, root?: Command): void {
  const mcp = root ?? program.command('mcp').description(INTEGRATION_COMMAND_DESCRIPTIONS.mcp);
  withJsonOption(mcp.command("list").description("List configured MCP servers"))
    .action(reported(() => readMcpIntegration(KODAX_DIR).document.servers, mcpServersText));
  withJsonOption(mcp
    .command("add <name>")
    .description("Add or replace an MCP server"))
    .option("--command <command>", "stdio command")
    .option("--arg <value>", "stdio argument (repeatable)", repeat, [])
    .option("--cwd <dir>", "stdio working directory")
    .option("--url <url>", "HTTP/SSE endpoint")
    .option("--transport <type>", "stdio, sse, http, or streamable-http")
    .option("--connect <mode>", "lazy, prewarm, or disabled", "lazy")
    .action(reported(
      (
        name: string,
        options: {
          command?: string;
          arg: string[];
          cwd?: string;
          url?: string;
          transport?: string;
          connect: string;
        },
      ) => {
        if (Boolean(options.command) === Boolean(options.url))
          throw new Error("Choose exactly one of --command or --url.");
        const server: McpServerConfig = options.command
          ? {
              type: "stdio",
              command: options.command,
              args: options.arg,
              ...(options.cwd ? { cwd: path.resolve(options.cwd) } : {}),
              connect: options.connect as "lazy",
            }
          : {
              type: (options.transport ??
                "streamable-http") as "streamable-http",
              url: options.url!,
              connect: options.connect as "lazy",
            };
        return { name, config: upsertMcpServer(name, server) };
      },
      (result) => `Saved MCP server ${result.name}.`,
    ));
  withJsonOption(mcp.command("remove <name>").description("Remove an MCP server"))
    .action(reported(
      (name: string) => ({ name, removed: removeMcpServer(name) }),
      (result) => result.removed ? `Removed MCP server ${result.name}.` : `No MCP server named ${result.name}.`,
    ));
}

function mcpServersText(servers: Readonly<Record<string, McpServerConfig>>): string {
  const lines = Object.entries(servers).map(([name, server]) => {
    const target = server.type === "stdio" ? [server.command, ...(server.args ?? [])].join(" ") : server.url;
    return `${name}  ${server.type}  ${target}`;
  });
  return lines.length > 0 ? lines.join("\n") : "No MCP servers.";
}

async function writeExtensions(paths: readonly string[]): Promise<void> {
  const current = readExtensionsIntegration(KODAX_DIR);
  writeIntegrationDocument({
    domain: "extensions",
    configHome: KODAX_DIR,
    ...(current.source === "user"
      ? { expectedRevision: current.revision }
      : {}),
    document: { version: 1, paths },
    validate: parseExtensionsIntegrationDocument,
  });
}

async function validateExtensions(paths: readonly string[]): Promise<void> {
  const runtime = createExtensionRuntime();
  try {
    await runtime.loadExtensions([...paths], {
      continueOnError: false,
      loadSource: "config",
    });
  } finally {
    await runtime.dispose();
  }
}

function configureExtensionCommands(program: Command, root?: Command): void {
  const extensions = root ?? program.command('extensions').description(INTEGRATION_COMMAND_DESCRIPTIONS.extensions);
  withJsonOption(extensions.command("list").description("List configured extensions"))
    .action(reported(
      () => readExtensionsIntegration(KODAX_DIR).document.paths,
      (paths) => paths.length > 0 ? paths.join("\n") : "No extensions.",
    ));
  withJsonOption(extensions.command("add <extensionPath>").description("Validate and add an extension"))
    .action(reported(async (extensionPath: string) => {
      const resolved = await resolveExtensionEntrypoint(
        path.resolve(extensionPath),
      );
      await validateExtensions([resolved]);
      const current = readExtensionsIntegration(KODAX_DIR).document.paths;
      if (!current.includes(resolved))
        await writeExtensions([...current, resolved]);
      return { added: resolved };
    }, (result) => `Added extension ${result.added}.`));
  withJsonOption(extensions.command("remove <extensionPath>").description("Remove an extension"))
    .action(reported(async (extensionPath: string) => {
      let resolved = path.resolve(extensionPath);
      try {
        resolved = await resolveExtensionEntrypoint(resolved);
      } catch {
        /* Removing a missing exact path remains valid. */
      }
      const current = readExtensionsIntegration(KODAX_DIR).document.paths;
      const next = current.filter((item) => path.resolve(item) !== resolved);
      await writeExtensions(next);
      return { removed: current.length !== next.length, path: resolved };
    }, (result) => result.removed ? `Removed extension ${result.path}.` : `No extension at ${result.path}.`));
  withJsonOption(extensions
    .command("reload")
    .description("Validate the complete candidate set atomically"))
    .action(reported(async () => {
      const paths = readExtensionsIntegration(KODAX_DIR).document.paths;
      await validateExtensions(paths);
      return { ok: true, validated: paths.length };
    }, (result) => `Validated ${result.validated} extension${result.validated === 1 ? "" : "s"}.`));
}

function parseListenPort(raw: string | undefined): number {
  if (raw === undefined) {
    throw new Error(
      "--listen-port is required when Host-owned A2A serving is configured.",
    );
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error("--listen-port must be an integer between 1 and 65535.");
  }
  return port;
}

function groupPairs(
  values: readonly string[],
  label: string,
): Record<string, readonly string[]> {
  const result: Record<string, string[]> = {};
  for (const value of values) {
    const separator = value.indexOf(":");
    if (separator < 1 || separator === value.length - 1)
      throw new Error(`${label} must use name:value.`);
    const name = value.slice(0, separator);
    const item = value.slice(separator + 1);
    result[name] = [...(result[name] ?? []), item];
  }
  return result;
}

function configureA2AExpose(command: Command, version: string): void {
  withJsonOption(command
    .command("expose [agent]")
    .description(
      "Publish the Runtime default Agent or one ~/.kodax/agents Markdown Agent",
    ))
    .option("--name <name>", "Public Agent Card name", "KodaX Agent")
    .option(
      "--description <text>",
      "Public Agent Card description",
      "Completes approved general tasks.",
    )
    .option("--auth <type>", "bearer-env, oauth2-jwt, or host (the Host's own JWT check, on its network port)", "bearer-env")
    .option(
      "--token-env <name>",
      "Bearer token environment variable",
      "KODAX_A2A_TOKEN",
    )
    .option(
      "--principal <id>",
      "Authenticated principal id",
      "configured-client",
    )
    .option("--oauth-scheme <name>", "Published OAuth2 security scheme name")
    .option("--oauth-issuer <url>", "Trusted access-token issuer")
    .option("--oauth-audience <value>", "Expected access-token audience")
    .option("--oauth-jwks-url <url>", "Issuer JWKS endpoint")
    .option(
      "--oauth-token-url <url>",
      "Published client-credentials token endpoint",
    )
    .option("--oauth-metadata-url <url>", "Published RFC 8414 metadata URL")
    .option(
      "--required-scope <scope>",
      "Required OAuth2 scope (repeatable)",
      repeat,
      [],
    )
    .option("--workspace-mode <mode>", "managed or fixed", "managed")
    .option("--workspace-root <path>", "Absolute root for fixed mode")
    .option("--workspace-access <mode>", "none, read, or write")
    .option(
      "--tool <name>",
      "Exact narrow Extension Tool (repeatable)",
      repeat,
      [],
    )
    .option(
      "--mcp <server:capability>",
      "Exact MCP tool admission (repeatable)",
      repeat,
      [],
    )
    .option(
      "--skill-script <skill:scripts/path>",
      "Exact isolated Skill script (repeatable)",
      repeat,
      [],
    )
    .option(
      "--network-origin <origin>",
      "Exact script network origin (repeatable)",
      repeat,
      [],
    )
    .option(
      "--public-base-url <url>",
      "HTTPS public URL when served behind a reverse proxy",
    )
    .option(
      "--listen-hostname <host>",
      "Loopback hostname the Runtime daemon Host serves A2A on",
    )
    .option(
      "--listen-port <port>",
      "Port the Runtime daemon Host serves A2A on",
    )
    .option("--data-dir <dir>", "Durable task store", "~/.kodax/a2a/tasks")
    .action(reported(
      async (
        agent: string | undefined,
        options: {
          name: string;
          description: string;
          auth: string;
          tokenEnv: string;
          principal: string;
          oauthScheme?: string;
          oauthIssuer?: string;
          oauthAudience?: string;
          oauthJwksUrl?: string;
          oauthTokenUrl?: string;
          oauthMetadataUrl?: string;
          requiredScope: string[];
          workspaceMode: string;
          workspaceRoot?: string;
          workspaceAccess?: string;
          tool: string[];
          mcp: string[];
          skillScript: string[];
          networkOrigin: string[];
          publicBaseUrl?: string;
          listenHostname?: string;
          listenPort?: string;
          dataDir: string;
        },
      ) => {
        if (agent) {
          const scope = await loadMarkdownAgentScope({
            cwd: process.cwd(),
            configHome: KODAX_DIR,
            userOnly: true,
          });
          try {
            const loaded = scope.loaded.some(
              (entry) =>
                entry.name === agent && entry.source === "markdown:user",
            );
            if (!loaded) {
              const failure = scope.failed.find(
                (entry) => path.basename(entry.path, ".md") === agent,
              );
              throw new Error(
                failure?.reason ?? `User Markdown Agent not found: ${agent}`,
              );
            }
          } finally {
            scope.dispose();
          }
        }
        if (!["managed", "fixed"].includes(options.workspaceMode))
          throw new Error("workspace-mode must be managed or fixed.");
        if (options.workspaceMode === "fixed" && !options.workspaceRoot)
          throw new Error("--workspace-root is required for fixed mode.");
        const workspace =
          options.workspaceMode === "managed"
            ? { mode: "managed" as const }
            : {
                mode: "fixed" as const,
                root: path.resolve(options.workspaceRoot!),
              };
        const workspaceAccess =
          options.workspaceAccess ??
          (workspace.mode === "managed" ? "write" : "read");
        if (!["none", "read", "write"].includes(workspaceAccess))
          throw new Error("workspace-access must be none, read, or write.");
        const skillScripts = groupPairs(options.skillScript, "skill-script");
        const network =
          options.networkOrigin.length > 0
            ? { mode: "allowlist" as const, origins: options.networkOrigin }
            : { mode: "deny" as const };
        const execution = {
          kind: agent ? ("local-agent" as const) : ("runtime-default" as const),
          ...(agent
            ? { agentRef: { source: "markdown:user" as const, name: agent } }
            : {}),
          workspace,
          toolPolicy: {
            workspace: workspaceAccess,
            process: options.skillScript.length > 0 ? "isolated" : "deny",
            network,
            tools: options.tool,
            mcp: groupPairs(options.mcp, "mcp"),
            skillScripts,
            subagents: "deny",
          },
        };
        const current = readA2AIntegration(KODAX_DIR);
        if (!["bearer-env", "oauth2-jwt", "host"].includes(options.auth)) {
          throw new Error("--auth must be bearer-env, oauth2-jwt, or host.");
        }
        const authentication =
          options.auth === "host"
            ? { type: "host" }
            : options.auth === "bearer-env"
            ? {
                type: "bearer-env",
                tokenEnv: options.tokenEnv,
                principalId: options.principal,
              }
            : {
                type: "oauth2-jwt",
                scheme: options.oauthScheme,
                issuer: options.oauthIssuer,
                audience: options.oauthAudience,
                jwksUrl: options.oauthJwksUrl,
                tokenUrl: options.oauthTokenUrl,
                ...(options.oauthMetadataUrl
                  ? { metadataUrl: options.oauthMetadataUrl }
                  : {}),
                requiredScopes: options.requiredScope,
              };
        const parsed = parseA2AIntegrationDocument({
          version: 2,
          agents: current.document.agents,
          server: {
            execution,
            published: {
              name: options.name,
              description: options.description,
              version,
              skills: [
                {
                  id: "general",
                  name: "General",
                  description: options.description,
                  tags: [],
                },
              ],
              inputModes: ["text/plain", "application/json"],
              outputModes: ["text/plain"],
            },
            ...(options.publicBaseUrl
              ? { publicBaseUrl: options.publicBaseUrl }
              : {}),
            ...(options.listenHostname !== undefined || options.listenPort !== undefined
              ? {
                  listen: {
                    hostname: options.listenHostname ?? "127.0.0.1",
                    port: parseListenPort(options.listenPort),
                  },
                }
              : {}),
            authentication,
            dataDir: options.dataDir,
          },
        });
        await assertA2AConfigOwnerCompatible();
        setA2AServerConfig(KODAX_DIR, parsed.server);
        return {
          configured: true,
          server: parsed.server,
          credential:
            options.auth === "bearer-env"
              ? `env:${options.tokenEnv}`
              : options.auth === "host"
                ? "host-jwt"
                : "external-oauth2-issuer",
        };
      },
    ));
}

async function serveA2A(options: {
  readonly hostname: string;
  readonly port: number;
  readonly home?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly serveDaemonHost?: (input: A2AServeDelegateInput) => Promise<void>;
}): Promise<void> {
  assertLoopbackHostname(options.hostname);
  if (!options.serveDaemonHost) {
    throw new Error(
      "Host-owned A2A serving requires the runtime daemon host; run `kodax host serve` instead.",
    );
  }
  const controller = new IntegrationConfigController<A2AIntegrationDocument>({
    domain: "a2a",
    configHome: KODAX_DIR,
    validate: parseA2AIntegrationDocument,
    read: () => readA2AIntegration(KODAX_DIR),
  });
  try {
    const initial = await controller.initialize();
    if (!initial.document.server)
      throw new Error(
        "A2A server is not configured; run kodax a2a expose first.",
      );
    // FEATURE_298 T21 — serving is bootstrap config owned by the Host: the
    // requested address is persisted, then the daemon Host runs in the
    // foreground and owns the binding, workspaces, and A2A requests itself.
    // The adapter no longer creates a private embedded Runtime.
    await assertA2AConfigOwnerCompatible();
    setA2AServerConfig(KODAX_DIR, {
      ...initial.document.server,
      listen: { hostname: options.hostname, port: options.port },
    });
    const displayHost = options.hostname.includes(":")
      ? `[${options.hostname}]`
      : options.hostname;
    stdout(
      `A2A serving is Host-owned on ${displayHost}:${options.port}; config changes to serving need a Host restart.`,
    );
    await options.serveDaemonHost({
      homeDir: options.home,
      provider: options.provider,
      model: options.model,
    });
  } finally {
    controller.close();
  }
}

function configureA2ACommands(
  program: Command,
  version: string,
  serveDaemonHost?: (input: A2AServeDelegateInput) => Promise<void>,
  root?: Command,
): void {
  const a2a = root ?? program.command('a2a').description(INTEGRATION_COMMAND_DESCRIPTIONS.a2a);
  withJsonOption(a2a
    .command("migrate")
    .description(
      "Explicitly migrate a legacy non-empty A2A version 1 file to version 2",
    ))
    .option(
      "--confirm-daemons-stopped",
      "Confirm every daemon using this config home has been stopped",
    )
    .action(reported(async (options: { confirmDaemonsStopped?: boolean }) => {
      const inspection = inspectA2AIntegration(KODAX_DIR);
      if (inspection.sourceVersion === 2) {
        return {
          migrated: false,
          path: inspection.snapshot.path,
          version: inspection.snapshot.document.version,
        };
      }
      if (options.confirmDaemonsStopped !== true) {
        throw new Error(
          "A2A version 1 migration requires --confirm-daemons-stopped.",
        );
      }
      await assertA2AConfigOwnerCompatible(KODAX_DIR, true);
      const result = migrateA2AIntegrationV1(
        KODAX_DIR,
        inspection.snapshot.revision,
      );
      return {
        migrated: result.migrated,
        path: result.snapshot.path,
        version: result.snapshot.document.version,
      };
    }));
  withJsonOption(a2a
    .command("migrate-tasks")
    .description("Plan or apply the offline pre-realm A2A task-owner migration"))
    .option(
      "--subject <id>",
      "OAuth subject whose existing tasks should be migrated",
    )
    .option("--apply", "Apply the planned task-store changes")
    .option(
      "--confirm-server-stopped",
      "Confirm the A2A server using this task store has been stopped",
    )
    .action(reported(
      (options: {
        subject?: string;
        apply?: boolean;
        confirmServerStopped?: boolean;
      }) => {
        if (options.apply === true && options.confirmServerStopped !== true) {
          throw new Error(
            "A2A task-owner migration requires --confirm-server-stopped when --apply is used.",
          );
        }
        const server = readA2AIntegration(KODAX_DIR).document.server;
        if (!server)
          throw new Error(
            "A2A task-owner migration requires a configured server.",
          );
        let subject: string;
        let securityRealm: string;
        if (server.authentication.type === "bearer-env") {
          subject = server.authentication.principalId;
          if (options.subject !== undefined && options.subject !== subject) {
            throw new Error(
              "A2A bearer task-owner migration subject must match server.authentication.principalId.",
            );
          }
          securityRealm = `bearer-env:${server.authentication.tokenEnv}`;
        } else {
          subject = options.subject?.trim() ?? "";
          if (subject.length === 0) {
            throw new Error(
              "OAuth and Host A2A task-owner migration requires --subject.",
            );
          }
          securityRealm = server.authentication.type === "host"
            ? "kodax-host"
            : `oauth2-jwt:${server.authentication.issuer}`;
        }
        return migrateA2ALegacyTaskOwners({
          dataDir: server.dataDir,
          mappings: [{ subject, securityRealm }],
          apply: options.apply === true,
        });
      },
    ));
  withJsonOption(a2a.command("list").description("List configured Agents and the exposed server"))
    .action(reported(() => readA2AIntegration(KODAX_DIR).document, a2aDocumentText));
  withJsonOption(a2a
    .command("add <name> <cardUrl>")
    .description("Add a third-party A2A Agent"))
    .option("--credential-env <name>", "Bearer token environment variable")
    .option("--oauth-scheme <name>", "Agent Card OAuth2 security scheme name")
    .option("--oauth-issuer <url>", "Trusted OAuth2 issuer identifier")
    .option(
      "--oauth-token-url <url>",
      "Pinned OAuth2 token endpoint (must match the Agent Card)",
    )
    .option("--oauth-client-id <id>", "OAuth2 client identifier")
    .option(
      "--oauth-client-secret-env <name>",
      "OAuth2 client secret environment variable",
    )
    .option(
      "--oauth-scope <scope>",
      "OAuth2 scope to request (repeatable)",
      repeat,
      [],
    )
    .option("--oauth-resource <uri>", "RFC 8707 resource indicator")
    .option(
      "--oauth-client-auth <method>",
      "client-secret-basic or client-secret-post",
    )
    .option(
      "--disabled",
      "Store without activating the Agent for orchestration",
    )
    .option(
      "--allow-private",
      "Persist permission to connect to private network addresses",
    )
    .option(
      "--allow-insecure-http",
      "Persist permission to use plaintext HTTP beyond exact loopback",
    )
    .option(
      "--effect <effect>",
      "none, read, write, or unknown",
      parseEffect,
      "unknown",
    )
    .option("--no-test", "Store without fetching the Agent Card")
    .action(reported(
      async (
        name: string,
        cardUrl: string,
        options: {
          credentialEnv?: string;
          oauthScheme?: string;
          oauthIssuer?: string;
          oauthTokenUrl?: string;
          oauthClientId?: string;
          oauthClientSecretEnv?: string;
          oauthScope: string[];
          oauthResource?: string;
          oauthClientAuth?: string;
          disabled?: boolean;
          allowPrivate?: boolean;
          allowInsecureHttp?: boolean;
          effect: A2AOutboundEffect;
          test?: boolean;
        },
      ) => {
        const oauthRequested =
          [
            options.oauthScheme,
            options.oauthIssuer,
            options.oauthTokenUrl,
            options.oauthClientId,
            options.oauthClientSecretEnv,
            options.oauthResource,
            options.oauthClientAuth,
          ].some((value) => value !== undefined) ||
          options.oauthScope.length > 0;
        const rawCandidate = {
          cardUrl,
          enabled: options.disabled !== true,
          ...(options.credentialEnv
            ? { credentialEnv: options.credentialEnv }
            : {}),
          ...(oauthRequested
            ? {
                authentication: {
                  type: "oauth2-client-credentials",
                  scheme: options.oauthScheme,
                  issuer: options.oauthIssuer,
                  tokenUrl: options.oauthTokenUrl,
                  clientId: options.oauthClientId,
                  clientSecretEnv: options.oauthClientSecretEnv,
                  scopes: options.oauthScope,
                  ...(options.oauthResource
                    ? { resource: options.oauthResource }
                    : {}),
                  clientAuthentication:
                    options.oauthClientAuth ?? "client-secret-basic",
                },
              }
            : {}),
          ...(options.allowPrivate === true ||
          options.allowInsecureHttp === true
            ? {
                network: {
                  allowPrivateAddresses: options.allowPrivate === true,
                  allowInsecureHttp: options.allowInsecureHttp === true,
                },
              }
            : {}),
          effect: options.effect,
        };
        const candidate = parseA2AIntegrationDocument({
          version: 2,
          agents: { [name]: rawCandidate },
        }).agents[name]!;
        if (options.test !== false) {
          const url = new URL(cardUrl);
          await discoverA2ARegistration(
            configuredRegistrationInput(name, candidate),
            {
              networkPolicy: networkPolicy(
                [url.origin],
                privateAllowed(
                  url,
                  candidate.network?.allowPrivateAddresses === true,
                ),
                candidate.network?.allowInsecureHttp === true,
              ),
              pollIntervalMs: 500,
            },
          );
        }
        await assertA2AConfigOwnerCompatible();
        upsertA2AOutboundAgent(KODAX_DIR, name, candidate);
        return {
          added: name,
          cardUrl,
          enabled: candidate.enabled,
          authentication:
            candidate.authentication?.type ??
            (candidate.credentialEnv ? "http-bearer" : "none"),
        };
      },
      (result) => `Added Agent ${result.added} (${result.enabled ? "enabled" : "disabled"}).`,
    ));
  withJsonOption(a2a.command("remove <name>").description("Remove a configured Agent"))
    .action(reported(async (name: string) => {
      await assertA2AConfigOwnerCompatible();
      return { name, removed: removeA2AOutboundAgent(KODAX_DIR, name) };
    }, (result) => result.removed ? `Removed Agent ${result.name}.` : `No Agent named ${result.name}.`));
  withJsonOption(a2a
    .command("enable <name>")
    .description("Hot-activate a configured Agent for new orchestration"))
    .action(reported(async (name: string) => {
      await assertA2AConfigOwnerCompatible();
      const snapshot = setA2AOutboundAgentEnabled(KODAX_DIR, name, true);
      return { name, enabled: snapshot.document.agents[name]?.enabled === true };
    }, a2aEnabledText));
  withJsonOption(a2a
    .command("disable <name>")
    .description("Stop new orchestration without canceling in-flight tasks"))
    .action(reported(async (name: string) => {
      await assertA2AConfigOwnerCompatible();
      const snapshot = setA2AOutboundAgentEnabled(KODAX_DIR, name, false);
      return { name, enabled: snapshot.document.agents[name]?.enabled === true };
    }, a2aEnabledText));
  withJsonOption(a2a
    .command("test <name>")
    .description("Fetch and check a configured Agent's card"))
    .option("--allow-private", "One-shot private network authorization")
    .option("--allow-insecure-http", "One-shot plaintext HTTP authorization")
    .action(reported(async (name: string, options: A2ANetworkOverrides) => {
      const result = await discoverConfiguredAgent(name, options);
      return {
        ok: true,
        name: result.card.name,
        version: result.card.version,
        skills: result.card.skills,
      };
    }));
  withJsonOption(a2a
    .command("call <name> <prompt>")
    .description("Send one prompt to a configured Agent and print its task"))
    .option("--allow-private", "One-shot private network authorization")
    .option("--allow-insecure-http", "One-shot plaintext HTTP authorization")
    .action(reported(
      async (
        name: string,
        prompt: string,
        options: A2ANetworkOverrides,
      ) => callConfiguredAgent(name, prompt, options),
    ));
  configureA2AExpose(a2a, version);
  a2a
    .command("serve")
    .description("Run the Host in the foreground, serving A2A on a loopback port")
    .option("--host <hostname>", "Loopback hostname", "127.0.0.1")
    .option("--port <port>", "Non-zero listener port", parsePort, 8765)
    .addOption(removedHostProfileOption("kodax a2a serve"))
    .option("--home <dir>", "Runtime home directory")
    .option("--provider <name>", "Default provider")
    .option("--model <name>", "Default model")
    .action(
      (
        localOptions: {
          host: string;
          port: number;
          home?: string;
          provider?: string;
          model?: string;
        },
        command: Command,
      ) => {
        const options = mergeCommandOptionsWithGlobals(localOptions, command);
        return serveA2A({
          hostname: options.host,
          port: options.port,
          home: options.home,
          provider: options.provider,
          model: options.model,
          serveDaemonHost,
        });
      },
    );
}

function configureSandboxCommands(program: Command, root?: Command): void {
  const sandbox = root ?? program.command('sandbox').description(INTEGRATION_COMMAND_DESCRIPTIONS.sandbox);
  withJsonOption(sandbox.command("doctor").description("Check the Skill-script isolation backend"))
    .action(reported(async () => {
      const doctor = await doctorSandboxExecution();
      return {
        ...doctor,
        capability: sandboxRuntimeCapability(),
        guidance: sandboxSetupGuidance(doctor),
      };
    }));
  withJsonOption(sandbox
    .command("setup")
    .description("Activate or diagnose the platform ASRT backend (Windows may show UAC)"))
    .action(reported(async () => {
      const doctor = await doctorSandboxExecution();
      if (doctor.platform === "win32" && !doctor.ready) {
        stderr(
          "KodaX sandbox setup will request one-time UAC approval; the terminal itself does not need Administrator mode.",
        );
      }
      return prepareSandboxRuntimeForSetup({
        initialDoctor: doctor,
        onProgress: (phase) => stderr(SANDBOX_SETUP_PHASE_TEXT[phase]),
      });
    }));
}

function a2aEnabledText(result: { readonly name: string; readonly enabled: boolean }): string {
  return `Agent ${result.name} is ${result.enabled ? "enabled" : "disabled"}.`;
}

function a2aDocumentText(document: A2AIntegrationDocument): string {
  const agents = Object.entries(document.agents).map(([name, agent]) =>
    `${name}  ${agent.enabled ? "enabled" : "disabled"}  ${agent.cardUrl}`);
  const server = document.server
    ? `Exposed: ${document.server.published.name}${document.server.listen ? ` on ${document.server.listen.hostname}:${document.server.listen.port}` : ""}`
    : "Not exposed.";
  return [...(agents.length > 0 ? agents : ["No Agents."]), server].join("\n");
}

const SANDBOX_SETUP_PHASE_TEXT = {
  "waiting-for-other-setup": "Another sandbox setup is running; waiting for it to finish.",
  "awaiting-elevation": "Waiting for UAC approval (up to 10 minutes). If the prompt only flashes in the taskbar, click it there.",
  elevated: "Approved; finishing sandbox setup.",
} as const;

export interface A2AServeDelegateInput {
  readonly homeDir?: string;
  readonly provider?: string;
  readonly model?: string;
}

export interface IntegrationCommandOptions {
  readonly version: string;
  /** FEATURE_298 T21 — runs the daemon Host in the foreground; the Host owns A2A serving. */
  readonly serveDaemonHost?: (input: A2AServeDelegateInput) => Promise<void>;
}

export function configureIntegrationCommand(command: Command, options: IntegrationCommandOptions): void {
  const parent = command.parent;
  if (!parent) throw new Error('Integration command must belong to its CLI root.');
  switch (command.name()) {
    case 'config': return configureConfigCommands(parent, command);
    case 'integrations': return configureIntegrationManagement(parent, command);
    case 'mcp': return configureMcpCommands(parent, command);
    case 'extensions': return configureExtensionCommands(parent, command);
    case 'a2a': return configureA2ACommands(parent, options.version, options.serveDaemonHost, command);
    case 'sandbox': return configureSandboxCommands(parent, command);
    default: throw new Error(`Unknown integration command: ${command.name()}`);
  }
}

export function configureIntegrationCommands(program: Command, options: IntegrationCommandOptions): void {
  configureConfigCommands(program);
  configureIntegrationManagement(program);
  configureMcpCommands(program);
  configureExtensionCommands(program);
  configureA2ACommands(program, options.version, options.serveDaemonHost);
  configureSandboxCommands(program);
}
