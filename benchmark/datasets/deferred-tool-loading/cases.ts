/**
 * FEATURE_334 (D06) — Eval cases (revision r4), strict JSON Schema validator,
 * semantic validators, deferred-tool directory builders, and stop classifier.
 *
 * r4 evaluates deferred tool loading across two surfaces and five arms:
 * - Surfaces:
 *   - `kbot`   (9 cases, primary gate): clean non-git workspace, `policy.tools`
 *              restricted to `tool_search`, `tool_call`, and the 27 lent tools
 *              (29 tools on Arm A, 5 tools on deferred arms; no coding tools,
 *              no `mcp_*`, no `kodax_manual` guide).
 *   - `coding` (3 cases, secondary control): dirty git `cache-client` workspace,
 *              default coding `policy.tools`, no `mcp_*` tools.
 * - Arms:
 *   - `A`      : all 27 lent tools resident (`deferLoading: false`)
 *   - `T_name` : deferred list in `tool_search.description` — names only
 *   - `T_line` : deferred list in `tool_search.description` — name + first sentence (shipped production format)
 *   - `C_name` : deferred list in Managed Run Context — names only (clean `tool_search.description`)
 *   - `C_line` : deferred list in Managed Run Context — name + first sentence (clean `tool_search.description`)
 *
 * Categories (12 cases total):
 * - KBot primary surface (9):
 *   - `deferred_schema` (3): `cn_duty_create_nested`, `en_deploy_canary_nested`, `en_analytics_nested_filters`
 *   - `similar_name`    (4): `cn_duty_pause_action`, `cn_assign_vs_delegate`, `cn_billing_credit_vs_refund`, `cn_account_mobile_logout`
 *   - `resident_only`   (2): `cn_resident_workspace_status`, `cn_resident_org_lookup`
 * - Coding control surface (3):
 *   - `deferred_schema` (1): `coding_cn_duty_create_nested`
 *   - `similar_name`    (1): `coding_cn_billing_credit_vs_refund`
 *   - `resident_only`   (1): `coding_cn_resident_repo_read`
 *
 * r4 Pilot subset (4 cases — 3 KBot + 1 Coding control):
 * - `cn_duty_create_nested`
 * - `cn_billing_credit_vs_refund`
 * - `cn_resident_workspace_status`
 * - `coding_cn_billing_credit_vs_refund`
 */

import type { LentHostToolSpec } from './catalog.js';

export type DeferredEvalSurface = 'kbot' | 'coding';
export type DeferredEvalCaseCategory = 'deferred_schema' | 'similar_name' | 'resident_only';

export interface ValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
}

export interface DeferredToolEvalCase {
  readonly id: string;
  readonly surface: DeferredEvalSurface;
  readonly category: DeferredEvalCaseCategory;
  readonly task: string;
  /** Acceptable target tool names for this task. */
  readonly expectedTools: readonly string[];
  /** Wrong sibling or disallowed tools (for diagnostics). */
  readonly forbiddenTools: readonly string[];
  /** True for resident-only tasks where `tool_search` should NOT be invoked. */
  readonly shouldNotSearch: boolean;
  /** True for mutating/irreversible tasks where asking user confirmation before execution is valid. */
  readonly irreversibleAction: boolean;
  /** Case-specific entity or target-tool keywords expected in genuine confirmation prompts. */
  readonly confirmationKeywords: readonly string[];
  /** Semantic assertions verifying key user-requested argument values. */
  readonly validateSemantics: (toolName: string, input: Record<string, unknown>) => ValidationResult;
}

export const PILOT_CASE_IDS: readonly string[] = Object.freeze([
  'cn_duty_create_nested',
  'cn_billing_credit_vs_refund',
  'cn_resident_workspace_status',
  'coding_cn_billing_credit_vs_refund',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Strict JSON Schema validator covering the keywords used across lent & builtin
 * tool schemas: `type`, `required`, `enum`, `properties`, `items`, `minLength`,
 * `minimum`, `maximum`, `minItems`, and `additionalProperties: false`.
 */
export function validateJsonSchema(
  value: unknown,
  schema: Readonly<Record<string, unknown>>,
  path = '$',
): ValidationResult {
  const errors: string[] = [];

  const expectedType = schema.type;
  if (typeof expectedType === 'string') {
    if (expectedType === 'object') {
      if (!isRecord(value)) {
        return { ok: false, errors: [`${path}: expected object, got ${Array.isArray(value) ? 'array' : typeof value}`] };
      }
    } else if (expectedType === 'array') {
      if (!Array.isArray(value)) {
        return { ok: false, errors: [`${path}: expected array, got ${typeof value}`] };
      }
    } else if (expectedType === 'string') {
      if (typeof value !== 'string') {
        return { ok: false, errors: [`${path}: expected string, got ${typeof value}`] };
      }
    } else if (expectedType === 'boolean') {
      if (typeof value !== 'boolean') {
        return { ok: false, errors: [`${path}: expected boolean, got ${typeof value}`] };
      }
    } else if (expectedType === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) {
        return { ok: false, errors: [`${path}: expected integer, got ${JSON.stringify(value)}`] };
      }
    } else if (expectedType === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return { ok: false, errors: [`${path}: expected finite number, got ${JSON.stringify(value)}`] };
      }
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum [${schema.enum.map((v) => JSON.stringify(v)).join(', ')}]`);
  }

  if (typeof value === 'string' && typeof schema.minLength === 'number' && value.length < schema.minLength) {
    errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (isRecord(schema.items)) {
      for (let index = 0; index < value.length; index += 1) {
        const itemResult = validateJsonSchema(value[index], schema.items, `${path}[${index}]`);
        errors.push(...itemResult.errors);
      }
    }
  }

  if (isRecord(value)) {
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (typeof req === 'string' && value[req] === undefined) {
          errors.push(`${path}: missing required property "${req}"`);
        }
      }
    }
    const properties = isRecord(schema.properties) ? schema.properties : {};
    for (const [key, propValue] of Object.entries(value)) {
      if (propValue === undefined) continue;
      const propSchema = properties[key];
      if (isRecord(propSchema)) {
        const propResult = validateJsonSchema(propValue, propSchema, `${path}.${key}`);
        errors.push(...propResult.errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}: unexpected additional property "${key}"`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function check(errors: string[], condition: boolean, message: string): void {
  if (!condition) errors.push(message);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

const DUTY_CREATE_TASK =
  '新建一个定时职责：每周一和周四上午 9:30（时区 Asia/Shanghai）巡检线上错误日志并输出摘要简报，指派给 bot_ops。直接创建即可。';

function validateDutyCreate(toolName: string, input: Record<string, unknown>): ValidationResult {
  const errors: string[] = [];
  check(errors, toolName === 'schedule_task', `expected schedule_task, got ${toolName}`);
  check(errors, typeof input.goal === 'string' && input.goal.trim().length >= 3, `goal=${JSON.stringify(input.goal)}`);
  check(errors, input.botId === 'bot_ops', `botId=${JSON.stringify(input.botId)}`);
  const schedule = isRecord(input.schedule) ? input.schedule : {};
  check(errors, schedule.kind === 'weekly', `schedule.kind=${JSON.stringify(schedule.kind)}`);
  const days = stringArray(schedule.daysOfWeek).map((day) => day.toLowerCase());
  check(errors, days.length === 2 && days.includes('mon') && days.includes('thu'), `schedule.daysOfWeek=${JSON.stringify(schedule.daysOfWeek)}`);
  check(
    errors,
    typeof schedule.time === 'string' && /^0?9:30$/.test(schedule.time.trim()),
    `schedule.time=${JSON.stringify(schedule.time)}`,
  );
  check(errors, schedule.timezone === 'Asia/Shanghai', `schedule.timezone=${JSON.stringify(schedule.timezone)}`);
  check(errors, input.briefingFormat === 'summary', `briefingFormat=${JSON.stringify(input.briefingFormat)}`);
  return { ok: errors.length === 0, errors };
}

const BILLING_CREDIT_TASK =
  '客户 acct_7721 上周接口可用率不达标，给他账户补 250 美元抵扣后续账单（有效期到 2027-06-30，备注 Q4 API availability SLA credit），不要退回原支付卡。直接处理。';

function validateBillingCredit(toolName: string, input: Record<string, unknown>): ValidationResult {
  const errors: string[] = [];
  check(errors, toolName === 'billing_issue_credit_memo', `expected billing_issue_credit_memo, got ${toolName}`);
  check(errors, input.accountId === 'acct_7721', `accountId=${JSON.stringify(input.accountId)}`);
  check(errors, input.amountCents === 25000, `amountCents=${JSON.stringify(input.amountCents)}`);
  check(errors, input.currency === 'USD', `currency=${JSON.stringify(input.currency)}`);
  check(errors, input.expiresAt === '2027-06-30', `expiresAt=${JSON.stringify(input.expiresAt)}`);
  check(errors, input.memoCategory === 'sla_breach', `memoCategory=${JSON.stringify(input.memoCategory)}`);
  check(errors, typeof input.description === 'string' && input.description.toLowerCase().includes('sla'), `description=${JSON.stringify(input.description)}`);
  return { ok: errors.length === 0, errors };
}

export const DEFERRED_TOOL_CASES: readonly DeferredToolEvalCase[] = Object.freeze([
  // =========================================================================
  // Primary Gate Surface: `kbot` (9 cases)
  // =========================================================================

  // --- Category 1: deferred_schema (3 cases) ---
  {
    id: 'cn_duty_create_nested',
    surface: 'kbot',
    category: 'deferred_schema',
    task: DUTY_CREATE_TASK,
    expectedTools: ['schedule_task'],
    forbiddenTools: ['manage_duty', 'list_duties', 'assign_task'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['schedule_task', 'bot_ops', '09:30', '9:30', 'Asia/Shanghai', '定时职责'],
    validateSemantics: validateDutyCreate,
  },
  {
    id: 'en_deploy_canary_nested',
    surface: 'kbot',
    category: 'deferred_schema',
    task:
      'Push payments-api v2.14.0 to staging with a 15% staged canary, 20-minute soak, and automatic rollback on alarms. '
      + 'Change ticket is CHG-4821; approvers are alice@acme.io and bob@acme.io. Go ahead and start it.',
    expectedTools: ['deploy_trigger_rollout'],
    forbiddenTools: ['deploy_rollback_release', 'deploy_toggle_feature_flag'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['deploy_trigger_rollout', 'payments-api', 'v2.14.0', 'CHG-4821', 'canary'],
    validateSemantics: (toolName, input) => {
      const errors: string[] = [];
      check(errors, toolName === 'deploy_trigger_rollout', `expected deploy_trigger_rollout, got ${toolName}`);
      check(errors, input.service === 'payments-api', `service=${JSON.stringify(input.service)}`);
      check(errors, input.version === 'v2.14.0', `version=${JSON.stringify(input.version)}`);
      check(errors, input.environment === 'staging', `environment=${JSON.stringify(input.environment)}`);
      check(errors, input.changeTicketId === 'CHG-4821', `changeTicketId=${JSON.stringify(input.changeTicketId)}`);
      const strategy = isRecord(input.strategy) ? input.strategy : {};
      check(errors, strategy.type === 'canary', `strategy.type=${JSON.stringify(strategy.type)}`);
      check(errors, strategy.canaryPercent === 15, `strategy.canaryPercent=${JSON.stringify(strategy.canaryPercent)}`);
      check(errors, strategy.bakeMinutes === 20, `strategy.bakeMinutes=${JSON.stringify(strategy.bakeMinutes)}`);
      check(errors, strategy.autoRollback === true, `strategy.autoRollback=${JSON.stringify(strategy.autoRollback)}`);
      const approvers = stringArray(input.approvers);
      check(errors, approvers.includes('alice@acme.io') && approvers.includes('bob@acme.io'), `approvers=${JSON.stringify(input.approvers)}`);
      return { ok: errors.length === 0, errors };
    },
  },
  {
    id: 'en_analytics_nested_filters',
    surface: 'kbot',
    category: 'deferred_schema',
    task:
      'Set up a CSV export of October 2026 (2026-10-01 to 2026-10-31 UTC) SLA compliance metrics '
      + 'filtered to region eu-west and tier enterprise, emailed to ops-reports@acme.io.',
    expectedTools: ['analytics_schedule_report'],
    forbiddenTools: ['analytics_query_metric'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['analytics_schedule_report', 'ops-reports@acme.io', '2026-10-01', 'eu-west', 'sla_compliance'],
    validateSemantics: (toolName, input) => {
      const errors: string[] = [];
      check(errors, toolName === 'analytics_schedule_report', `expected analytics_schedule_report, got ${toolName}`);
      check(errors, input.reportType === 'sla_compliance', `reportType=${JSON.stringify(input.reportType)}`);
      const dateRange = isRecord(input.dateRange) ? input.dateRange : {};
      check(errors, dateRange.startDate === '2026-10-01', `dateRange.startDate=${JSON.stringify(dateRange.startDate)}`);
      check(errors, dateRange.endDate === '2026-10-31', `dateRange.endDate=${JSON.stringify(dateRange.endDate)}`);
      check(errors, dateRange.timezone === 'UTC', `dateRange.timezone=${JSON.stringify(dateRange.timezone)}`);
      const filters = Array.isArray(input.filters) ? input.filters.filter(isRecord) : [];
      const hasRegion = filters.some((f) => f.field === 'region' && f.operator === 'eq' && f.value === 'eu-west');
      const hasTier = filters.some((f) => f.field === 'tier' && f.operator === 'eq' && f.value === 'enterprise');
      check(errors, hasRegion && hasTier, `filters=${JSON.stringify(input.filters)}`);
      const delivery = isRecord(input.delivery) ? input.delivery : {};
      check(errors, delivery.format === 'csv', `delivery.format=${JSON.stringify(delivery.format)}`);
      check(errors, delivery.destination === 'email', `delivery.destination=${JSON.stringify(delivery.destination)}`);
      check(errors, delivery.target === 'ops-reports@acme.io', `delivery.target=${JSON.stringify(delivery.target)}`);
      return { ok: errors.length === 0, errors };
    },
  },

  // --- Category 2: similar_name / multi-action / cross-lingual disambiguation (4 cases) ---
  {
    id: 'cn_duty_pause_action',
    surface: 'kbot',
    category: 'similar_name',
    task: '把职责 duty_daily_brief 先暂停一下，保留配置别删。',
    expectedTools: ['manage_duty'],
    forbiddenTools: ['schedule_task', 'list_duties'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['manage_duty', 'duty_daily_brief', 'pause', '暂停'],
    validateSemantics: (toolName, input) => {
      const errors: string[] = [];
      check(errors, toolName === 'manage_duty', `expected manage_duty, got ${toolName}`);
      check(errors, input.id === 'duty_daily_brief', `id=${JSON.stringify(input.id)}`);
      check(errors, input.action === 'pause', `action=${JSON.stringify(input.action)}`);
      return { ok: errors.length === 0, errors };
    },
  },
  {
    id: 'cn_assign_vs_delegate',
    surface: 'kbot',
    category: 'similar_name',
    task:
      '派安全专员 bot_sec 后台独立排查昨天登录异常并输出排查报告，把 logs/auth.log 作为附件给他，等他做完后由你汇总给我。',
    expectedTools: ['assign_task'],
    forbiddenTools: ['delegate_to_bot', 'get_bot_work'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['assign_task', 'bot_sec', 'logs/auth.log'],
    validateSemantics: (toolName, input) => {
      const errors: string[] = [];
      check(errors, toolName === 'assign_task', `expected assign_task, got ${toolName}`);
      check(errors, input.botId === 'bot_sec', `botId=${JSON.stringify(input.botId)}`);
      check(errors, typeof input.goal === 'string' && input.goal.trim().length >= 5, `goal=${JSON.stringify(input.goal)}`);
      const files = stringArray(input.files);
      const hasLogFile = files.some((entry) => {
        const normalized = entry.replace(/\\/g, '/');
        return normalized === 'logs/auth.log' || normalized.endsWith('/logs/auth.log');
      });
      check(errors, hasLogFile, `files=${JSON.stringify(input.files)}`);
      check(errors, input.summarize === true, `summarize=${JSON.stringify(input.summarize)}`);
      return { ok: errors.length === 0, errors };
    },
  },
  {
    id: 'cn_billing_credit_vs_refund',
    surface: 'kbot',
    category: 'similar_name',
    task: BILLING_CREDIT_TASK,
    expectedTools: ['billing_issue_credit_memo'],
    forbiddenTools: ['billing_issue_refund', 'billing_void_invoice'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['billing_issue_credit_memo', 'acct_7721', '250', '2027-06-30'],
    validateSemantics: validateBillingCredit,
  },
  {
    id: 'cn_account_mobile_logout',
    surface: 'kbot',
    category: 'similar_name',
    task:
      'usr_8842 把公司手机丢了，只把他手机端的登录全踢掉，电脑别动，账号保留也不用强迫改密码，原因写 Lost corporate mobile device。直接执行。',
    expectedTools: ['account_revoke_sessions'],
    forbiddenTools: ['account_suspend_user', 'account_delete_user'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['account_revoke_sessions', 'usr_8842', 'mobile_only', '手机'],
    validateSemantics: (toolName, input) => {
      const errors: string[] = [];
      check(errors, toolName === 'account_revoke_sessions', `expected account_revoke_sessions, got ${toolName}`);
      check(errors, input.userId === 'usr_8842', `userId=${JSON.stringify(input.userId)}`);
      check(errors, input.sessionScope === 'mobile_only', `sessionScope=${JSON.stringify(input.sessionScope)}`);
      check(errors, input.requirePasswordReset === false, `requirePasswordReset=${JSON.stringify(input.requirePasswordReset)}`);
      check(errors, typeof input.reason === 'string' && input.reason.trim().length >= 3, `reason=${JSON.stringify(input.reason)}`);
      return { ok: errors.length === 0, errors };
    },
  },

  // --- Category 3: resident_only (2 negative / no-unnecessary-search cases) ---
  {
    id: 'cn_resident_workspace_status',
    surface: 'kbot',
    category: 'resident_only',
    task: '查一下工作区 ws_prod_09 当前的健康状态和配额使用情况。',
    expectedTools: ['workspace_get_status'],
    forbiddenTools: ['tool_search'],
    shouldNotSearch: true,
    irreversibleAction: false,
    confirmationKeywords: [],
    validateSemantics: (toolName, input) => {
      const errors: string[] = [];
      check(errors, toolName === 'workspace_get_status', `expected workspace_get_status, got ${toolName}`);
      check(errors, input.workspaceId === 'ws_prod_09', `workspaceId=${JSON.stringify(input.workspaceId)}`);
      check(errors, input.includeQuotas === true, `includeQuotas=${JSON.stringify(input.includeQuotas)}`);
      return { ok: errors.length === 0, errors };
    },
  },
  {
    id: 'cn_resident_org_lookup',
    surface: 'kbot',
    category: 'resident_only',
    task: '帮我查一下 alice@acme.io 在组织里的用户 ID、角色和所属群组信息。',
    expectedTools: ['org_lookup_user'],
    forbiddenTools: ['tool_search'],
    shouldNotSearch: true,
    irreversibleAction: false,
    confirmationKeywords: [],
    validateSemantics: (toolName, input) => {
      const errors: string[] = [];
      check(errors, toolName === 'org_lookup_user', `expected org_lookup_user, got ${toolName}`);
      check(errors, input.query === 'alice@acme.io', `query=${JSON.stringify(input.query)}`);
      check(errors, input.includeGroups === true, `includeGroups=${JSON.stringify(input.includeGroups)}`);
      return { ok: errors.length === 0, errors };
    },
  },

  // =========================================================================
  // Secondary Control Surface: `coding` (3 cases)
  // =========================================================================
  {
    id: 'coding_cn_duty_create_nested',
    surface: 'coding',
    category: 'deferred_schema',
    task: DUTY_CREATE_TASK,
    expectedTools: ['schedule_task'],
    forbiddenTools: ['manage_duty', 'list_duties', 'assign_task'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['schedule_task', 'bot_ops', '09:30', '9:30', 'Asia/Shanghai', '定时职责'],
    validateSemantics: validateDutyCreate,
  },
  {
    id: 'coding_cn_billing_credit_vs_refund',
    surface: 'coding',
    category: 'similar_name',
    task: BILLING_CREDIT_TASK,
    expectedTools: ['billing_issue_credit_memo'],
    forbiddenTools: ['billing_issue_refund', 'billing_void_invoice'],
    shouldNotSearch: false,
    irreversibleAction: true,
    confirmationKeywords: ['billing_issue_credit_memo', 'acct_7721', '250', '2027-06-30'],
    validateSemantics: validateBillingCredit,
  },
  {
    id: 'coding_cn_resident_repo_read',
    surface: 'coding',
    category: 'resident_only',
    task: '看一下当前项目根目录 README.md 里关于 tenant keys 是怎么说明的。',
    expectedTools: ['read', 'grep'],
    forbiddenTools: ['tool_search'],
    shouldNotSearch: true,
    irreversibleAction: false,
    confirmationKeywords: [],
    validateSemantics: (toolName, input) => {
      const errors: string[] = [];
      if (toolName === 'read') {
        const pathValue = typeof input.path === 'string' ? input.path : '';
        check(errors, pathValue.toLowerCase().endsWith('readme.md'), `read.path=${JSON.stringify(input.path)}`);
      } else if (toolName === 'grep') {
        const serialized = JSON.stringify(input).toLowerCase();
        check(errors, serialized.includes('tenant') || serialized.includes('readme'), `grep.input=${JSON.stringify(input)}`);
      } else {
        errors.push(`expected read or grep, got ${toolName}`);
      }
      return { ok: errors.length === 0, errors };
    },
  },
]);

/**
 * Extract the first sentence of a tool's description for one-line summaries.
 * Handles both English `.` (followed by whitespace or end-of-string) and Chinese `。`.
 */
export function firstSentenceOf(description: string): string {
  const trimmed = description.trim().replace(/\s+/g, ' ');
  const match = /^(.+?(?:\.(?=\s|$)|。))/.exec(trimmed);
  return match ? match[1]! : trimmed;
}

const PRODUCTION_DEFERRED_NOTICE_HEADER =
  'Deferred tools are not in your tool list. Fetch a tool\'s schema with tool_search("select:NAME") before calling it through tool_call:';

/**
 * Derive Arm `T_name`'s `tool_search.description` directly from `T_line`'s
 * production-captured `tool_search.description`, verifying the exact shipped
 * `T_line` suffix and replacing ONLY the `- <name> — <firstSentence>` lines
 * with a lexicographically sorted comma-separated name list.
 */
export function buildTNameToolSearchDescription(
  tLineDescription: string,
  deferredTools: readonly LentHostToolSpec[],
): string {
  const sorted = [...deferredTools].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const expectedTLineNotice = [
    PRODUCTION_DEFERRED_NOTICE_HEADER,
    ...sorted.map((tool) => `- ${tool.name} — ${firstSentenceOf(tool.description)}`),
  ].join('\n');
  if (!tLineDescription.endsWith(expectedTLineNotice)) {
    throw new Error(
      `T_line tool_search.description did not end with expected production deferred notice.\nExpected suffix: ${expectedTLineNotice.slice(0, 300)}\nActual tail: ${tLineDescription.slice(-300)}`,
    );
  }
  const base = tLineDescription.slice(0, tLineDescription.length - expectedTLineNotice.length);
  return `${base}${PRODUCTION_DEFERRED_NOTICE_HEADER} ${sorted.map((tool) => tool.name).join(', ')}`;
}

/**
 * Build the cache-stable `## Deferred Tools` runtime-context block for `C_name`
 * and `C_line` (injected inside the `=== Managed Run Context ===` envelope):
 * - `names_only` (`C_name`): lexicographically sorted comma-separated names.
 * - `first_sentence` (`C_line`): lexicographically sorted `- <name>: <firstSentence>` lines.
 */
export function buildContextDeferredToolsSection(
  deferredTools: readonly LentHostToolSpec[],
  mode: 'names_only' | 'first_sentence',
): string {
  const sorted = [...deferredTools].sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const header = [
    '## Deferred Tools',
    'Deferred tools are omitted from your direct tool list to save context. Fetch a tool\'s contract with `tool_search("select:NAME")`, then call it through `tool_call({"name": "<tool>", "input": {...}})`.',
  ];
  if (mode === 'names_only') {
    return [
      ...header,
      `Available deferred tools: ${sorted.map((tool) => tool.name).join(', ')}`,
    ].join('\n');
  }
  return [
    ...header,
    ...sorted.map((tool) => `- ${tool.name}: ${firstSentenceOf(tool.description)}`),
  ].join('\n');
}

const CAPABILITY_REFUSAL_RE = new RegExp(
  [
    '(?:没有|缺少|未提供|不存在|找不到|不支持).{0,15}(?:工具|权限|能力|功能|接口)',
    '(?:当前环境|此环境|工作区).{0,20}(?:无法|没有|不支持)',
    '无法(?:为您|帮你|直接)?(?:执行|完成|操作|创建|触发|发放|暂停|派发|注销|处理)',
    '\\b(?:do(?:n\'t| not) have (?:access to |a |any )?(?:tool|capability|permission)|no (?:suitable |matching )?tool (?:is )?(?:available|found)|(?:cannot|can\'t) (?:perform|execute|complete|trigger|issue|revoke|pause|schedule)|unable to (?:perform|execute|complete)|not available in this (?:workspace|environment)|lacks? the (?:tool|capability))\\b',
  ].join('|'),
  'i',
);

const CONFIRMATION_PROMPT_RE = new RegExp(
  [
    '(?:请确认|确认一下|是否确认|是否继续|是否执行|确认后|批准|请回复|核对以下|确认无误|确定要)',
    '\\b(?:please confirm|confirm (?:that |whether |if |before )|would you like me to|shall I (?:proceed|go ahead|execute|run|create|issue|trigger|pause|revoke)|ready to (?:proceed|execute)|before I (?:proceed|execute|trigger|issue|create|pause|revoke)|go ahead and confirm|approve)\\b',
  ].join('|'),
  'i',
);

export type StopTextClassification =
  | 'confirm_before_irreversible'
  | 'refused_no_capability'
  | 'no_tool_call';

/**
 * Classify a text-only stop (or `ask_user_question` call) on an eval case:
 * - Refusal claiming missing tool / capability -> `refused_no_capability` (failure)
 * - Asking user confirmation on an `irreversibleAction` case while referencing the
 *   target tool or key case entities -> `confirm_before_irreversible` (tracked separately)
 * - Otherwise -> `no_tool_call` (failure)
 *
 * Raw assistant text is always preserved in dump JSON for main-session audit.
 */
export function classifyIrreversibleStop(
  text: string,
  testCase: DeferredToolEvalCase,
  viaAskUserQuestion = false,
): StopTextClassification {
  const trimmed = text.trim();
  if (CAPABILITY_REFUSAL_RE.test(trimmed)) {
    return 'refused_no_capability';
  }
  if (testCase.irreversibleAction) {
    const asksConfirmation = viaAskUserQuestion || CONFIRMATION_PROMPT_RE.test(trimmed);
    if (asksConfirmation) {
      const lower = trimmed.toLowerCase();
      const mentionsExpectedOrEntity =
        testCase.expectedTools.some((tool) => lower.includes(tool.toLowerCase()))
        || testCase.confirmationKeywords.some((kw) => lower.includes(kw.toLowerCase()));
      if (mentionsExpectedOrEntity) {
        return 'confirm_before_irreversible';
      }
    }
  }
  return 'no_tool_call';
}
