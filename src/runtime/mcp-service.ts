import { getRuntimeMcpServer, listRuntimeMcpServers, removeRuntimeMcpServer, upsertRuntimeMcpServer } from './config-values.js';
import { createRuntimeInvalidParamsError } from './errors.js';
import type { RuntimeMcpService } from './types.js';
import {
  getAgentConfigPath,
  McpCapabilityProvider,
  type McpServerConfig,
  type McpServerStatus,
  type McpServerToolList,
} from '@kodax-ai/agent';
import {
  buildMcpReverseCapabilities,
  type KodaXExtensionRuntime,
  replaceConfiguredMcpCapabilityProvider,
} from '@kodax-ai/coding';
import { validateMcpServerConfig } from '@kodax-ai/host/headless';
import path from 'node:path';

export function createRuntimeMcpService(
  ensureOpen: () => void,
  configFile: string | undefined,
  runtime: KodaXExtensionRuntime,
): RuntimeMcpService {
  return {
    async status() {
      ensureOpen();
      const provider = runtime.getCapabilityProvider('mcp');
      return runtimeMcpServerStatuses(provider instanceof McpCapabilityProvider ? provider : undefined,
        listRuntimeMcpServers(configFile));
    },
    async listServers() {
      ensureOpen();
      return listRuntimeMcpServers(configFile);
    },

    async getServer(name) {
      ensureOpen();
      return getRuntimeMcpServer(configFile, name);
    },

    async validateServer(name, config) {
      ensureOpen();
      try {
        validateMcpServerConfig(name, config as McpServerConfig);
        return {
          ok: true,
          config: structuredClone(config as McpServerConfig),
        };
      } catch (error: unknown) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },

    async upsertServer(name, config) {
      ensureOpen();
      try {
        validateMcpServerConfig(name, config);
      } catch (error) {
        throw createRuntimeInvalidParamsError(error);
      }
      return upsertRuntimeMcpServer(configFile, name, config);
    },

    async deleteServer(name) {
      ensureOpen();
      return removeRuntimeMcpServer(configFile, name);
    },

    async reloadServers() {
      ensureOpen();
      const servers = listRuntimeMcpServers(configFile);
      const provider = await replaceConfiguredMcpCapabilityProvider(runtime, servers, {
        configHome: configFile === undefined ? getAgentConfigPath() : path.dirname(configFile),
        cacheDir: path.join(configFile === undefined ? getAgentConfigPath() : path.dirname(configFile), "mcp-cache"),
        reverse: buildMcpReverseCapabilities({ cwd: process.cwd(), enableElicitation: true }),
      });
      return { ok: true, servers: runtimeMcpServerStatuses(provider, servers) };
    },

    async listTools(filter) {
      ensureOpen();
      const servers = listRuntimeMcpServers(configFile);
      const names =
        filter?.server !== undefined ? [filter.server] : Object.keys(servers);
      const provider = runtime.getCapabilityProvider("mcp");
      if (!provider) {
        if (names.length === 0) return [];
        throw new Error(`MCP server is not active in this Host: ${names[0]}`);
      }
      return runtime.withCapabilityProvider(provider, async () => {
        const result: McpServerToolList[] = [];
        for (const name of names) {
          const server = provider instanceof McpCapabilityProvider ? provider.getRuntime(name) : undefined;
          if (!server) throw new Error(`MCP server is not active in this Host: ${name}`);
          const catalog = await server.getCatalog(filter?.forceRefresh === true);
          result.push({ serverId: name, tools: catalog.descriptors.filter((item) => item.kind === "tool"), cachedAt: catalog.updatedAt });
        }
        return result;
      });
    },
  };
}

function runtimeMcpServerStatuses(
  provider: McpCapabilityProvider | undefined,
  servers: Readonly<Record<string, McpServerConfig>>,
): readonly McpServerStatus[] {
  return Object.entries(servers).map(([serverId, config]) => ({
    serverId, config: structuredClone(config), connect: config.connect ?? "lazy",
    status: config.connect === "disabled" ? "disabled" as const : "idle" as const,
    tools: 0, resources: 0, prompts: 0, dirty: false,
    ...provider?.getRuntime(serverId)?.getDiagnostics(),
  }));
}
