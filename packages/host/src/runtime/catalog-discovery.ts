import type {
  RuntimeCommandInfo,
  RuntimeModelListFilter,
  RuntimeSkillDescription,
  RuntimeSkillFileSummary,
  RuntimeSkillSummary,
} from './types.js';
import { isRecord } from './validation.js';
import type { Skill, SkillMetadata } from '@kodax-ai/agent';
import { type ExtensionCommandDefinition, getActiveExtensionRuntime } from '@kodax-ai/coding';
import * as hostInfrastructure from '../headless.js';
import type { CommandInfo as ReplCommandInfo } from '../headless.js';

export function listRuntimeModels(
  providerList: unknown,
  filter: RuntimeModelListFilter | undefined,
): unknown {
  const providers = Array.isArray(providerList) ? providerList : [];
  if (filter?.provider !== undefined) {
    const provider = providers.find(
      (item) => isRecord(item) && item.name === filter.provider,
    );
    if (!isRecord(provider)) {
      return { provider: filter.provider, models: [] };
    }
    return {
      provider: filter.provider,
      models: Array.isArray(provider.models) ? provider.models : [],
    };
  }
  return providers.flatMap((item) => {
    if (!isRecord(item) || typeof item.name !== "string") return [];
    return [
      {
        provider: item.name,
        models: Array.isArray(item.models) ? item.models : [],
      },
    ];
  });
}

export function listRuntimeCommands(
  projectRoot?: string,
): readonly RuntimeCommandInfo[] {
  const registeredCommands = listReplCommands(projectRoot).map(
    replCommandToRuntimeCommandInfo,
  );
  const extensionCommands =
    getActiveExtensionRuntime()
      ?.listCommands()
      .filter(
        (command: ExtensionCommandDefinition) =>
          command.metadata?.userInvocable !== false,
      )
      .map(extensionCommandToRuntimeCommandInfo) ?? [];
  return [...registeredCommands, ...extensionCommands].sort((left, right) =>
    left.name.localeCompare(right.name),
  );
}

function listReplCommands(projectRoot?: string): readonly ReplCommandInfo[] {
  return hostInfrastructure.listRegisteredCommands(projectRoot);
}

function replCommandToRuntimeCommandInfo(
  command: ReplCommandInfo,
): RuntimeCommandInfo {
  return {
    name: command.name,
    ...(command.aliases !== undefined ? { aliases: command.aliases } : {}),
    description: command.description,
    source: command.source,
    ...(command.usage !== undefined ? { usage: command.usage } : {}),
    ...(command.argumentHint !== undefined
      ? { argumentHint: command.argumentHint }
      : {}),
    ...(command.location !== undefined ? { location: command.location } : {}),
    ...(command.path !== undefined ? { path: command.path } : {}),
    ...(command.userInvocable !== undefined
      ? { userInvocable: command.userInvocable }
      : {}),
    ...(command.disableModelInvocation !== undefined
      ? { disableModelInvocation: command.disableModelInvocation }
      : {}),
    ...(command.allowedTools !== undefined
      ? { allowedTools: command.allowedTools }
      : {}),
    ...(command.context !== undefined ? { context: command.context } : {}),
    ...(command.agent !== undefined ? { agent: command.agent } : {}),
    ...(command.model !== undefined ? { model: command.model } : {}),
  };
}

function extensionCommandToRuntimeCommandInfo(
  command: ExtensionCommandDefinition,
): RuntimeCommandInfo {
  return {
    name: command.name,
    ...(command.aliases !== undefined ? { aliases: command.aliases } : {}),
    description: command.description,
    source: "extension",
    ...(command.usage !== undefined ? { usage: command.usage } : {}),
  };
}

export function toRuntimeSkillSummary(skill: SkillMetadata): RuntimeSkillSummary {
  return {
    name: skill.name,
    description: skill.description,
    userInvocable: skill.userInvocable,
    ...(skill.hideFromCommandMenu ? { hideFromCommandMenu: true } : {}),
    ...(skill.argumentHint !== undefined
      ? { argumentHint: skill.argumentHint }
      : {}),
    path: skill.path,
    source: skill.source,
    disableModelInvocation: skill.disableModelInvocation,
  };
}

export function toRuntimeSkillDescription(skill: Skill): RuntimeSkillDescription {
  return {
    name: skill.name,
    description: skill.description,
    userInvocable: skill.userInvocable ?? true,
    ...(skill.argumentHint !== undefined
      ? { argumentHint: skill.argumentHint }
      : {}),
    path: skill.path,
    source: skill.source,
    disableModelInvocation: skill.disableModelInvocation ?? false,
    content: skill.content,
    skillFilePath: skill.skillFilePath,
    ...(skill.scripts !== undefined
      ? { scripts: skill.scripts.map(toRuntimeSkillFileSummary) }
      : {}),
    ...(skill.references !== undefined
      ? { references: skill.references.map(toRuntimeSkillFileSummary) }
      : {}),
    ...(skill.assets !== undefined
      ? { assets: skill.assets.map(toRuntimeSkillFileSummary) }
      : {}),
    ...(skill.templates !== undefined
      ? { templates: skill.templates.map(toRuntimeSkillFileSummary) }
      : {}),
    ...(skill.resources !== undefined
      ? { resources: skill.resources.map(toRuntimeSkillFileSummary) }
      : {}),
  };
}

function toRuntimeSkillFileSummary(file: {
  readonly name: string;
  readonly path: string;
  readonly relativePath: string;
}): RuntimeSkillFileSummary {
  return {
    name: file.name,
    path: file.path,
    relativePath: file.relativePath,
  };
}
