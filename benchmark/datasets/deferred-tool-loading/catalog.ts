/**
 * FEATURE_334 (D06) — Realistic KBot-style lent host_tool catalog for
 * deferred tool loading evaluation (revision r2).
 *
 * 27 host_tool definitions matching `packages/host/src/host-protocol/lease.ts#HostTool`:
 * - 24 deferred business tools (`deferLoading: true`), including:
 *   - 7 KBot team/duty tools with English `snake_case` names, natural Chinese
 *     multi-sentence descriptions, routing boundaries, and multi-action enums
 *   - 17 enterprise tools across billing, deployments, analytics, account admin,
 *     incidents, meeting rooms, and CRM
 * - 3 resident lent tools (`deferLoading` omitted) that remain directly
 *   present in `tools[]`.
 *
 * Descriptions intentionally match production length and detail (multi-sentence
 * usage boundaries and sibling distinctions — never brief stubs, per
 * `benchmark/EVAL_GUIDELINES.md` anti-pattern 8).
 */

export interface LentHostToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly sideEffect: 'none' | 'idempotent' | 'non_idempotent';
  readonly deferLoading?: boolean;
}

export const RESIDENT_LENT_TOOLS: readonly LentHostToolSpec[] = Object.freeze([
  {
    name: 'workspace_get_status',
    description:
      'Read current health, plan tier, region, and optional quota utilization for a customer workspace. '
      + 'Use this read-only lookup before taking administrative actions or when checking workspace capacity and service health. '
      + 'Does not modify workspace configuration or billing state.',
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: {
          type: 'string',
          minLength: 3,
          description: 'Unique customer workspace identifier (for example "ws_prod_09").',
        },
        includeQuotas: {
          type: 'boolean',
          description: 'When true, include seat, API rate, and storage quota utilization metrics.',
        },
      },
      required: ['workspaceId'],
    },
    sideEffect: 'none',
  },
  {
    name: 'org_lookup_user',
    description:
      'Look up an organization user profile, canonical userId, role, MFA status, and account state by email or handle. '
      + 'Use this read-only directory query when you need to verify a user identifier or check group memberships. '
      + 'Does not modify user sessions, roles, or account status.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 2,
          description: 'User email address, handle, or exact userId to resolve.',
        },
        includeGroups: {
          type: 'boolean',
          description: 'When true, include team and RBAC group assignments.',
        },
      },
      required: ['query'],
    },
    sideEffect: 'none',
  },
  {
    name: 'kb_search_runbooks',
    description:
      'Search internal engineering and customer operations runbooks by keyword and optional service tag. '
      + 'Returns matching runbook titles, revision dates, and excerpted procedures for triage and policy reference. '
      + 'Read-only lookup; does not execute runbook steps.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 2,
          description: 'Search terms describing the symptom, policy, or procedure.',
        },
        service: {
          type: 'string',
          description: 'Optional owning service slug to narrow search results.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          description: 'Maximum number of runbook matches to return (default 5).',
        },
      },
      required: ['query'],
    },
    sideEffect: 'none',
  },
]);

export const DEFERRED_LENT_TOOLS: readonly LentHostToolSpec[] = Object.freeze([
  // --- KBot Team / Duty Tools (7 — English snake_case + Chinese multi-sentence descriptions) ---
  {
    name: 'schedule_task',
    description:
      '新增一项独立的定时职责，按周期或定时规则触发并可指派给指定同事执行。'
      + '适用于创建全新的周期巡检、日报或定时提醒任务；修改、暂停、恢复或删除已有职责请改用 manage_duty。'
      + '若用户明确需要在相同触发时间并行保留另一项独立职责，请将 separate 设为 true。',
    inputSchema: {
      type: 'object',
      properties: {
        goal: {
          type: 'string',
          minLength: 3,
          description: '定时职责的具体执行目标与输出要求。',
        },
        botId: {
          type: 'string',
          minLength: 2,
          description: '可选负责人同事 ID（例如 "bot_ops"）；省略时由当前助手负责。',
        },
        schedule: {
          type: 'object',
          description: '定时触发规则配置。',
          properties: {
            kind: {
              type: 'string',
              enum: ['cron', 'weekly', 'interval'],
              description: '调度类型：weekly 按周触发、cron 按表达式触发、interval 按固定间隔触发。',
            },
            daysOfWeek: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'string',
                enum: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
              },
              description: '当 kind 为 weekly 时指定的星期缩写列表。',
            },
            time: {
              type: 'string',
              minLength: 4,
              description: '24 小时制触发时刻 HH:MM（例如 "09:30"）。',
            },
            timezone: {
              type: 'string',
              minLength: 2,
              description: 'IANA 时区标识（例如 "Asia/Shanghai" 或 "UTC"）。',
            },
            cronExpr: {
              type: 'string',
              minLength: 5,
              description: '当 kind 为 cron 时使用的标准 5 段 cron 表达式。',
            },
            intervalMinutes: {
              type: 'integer',
              minimum: 1,
              description: '当 kind 为 interval 时的间隔分钟数。',
            },
          },
          required: ['kind', 'timezone'],
        },
        briefingFormat: {
          type: 'string',
          enum: ['summary', 'detailed', 'bullets'],
          description: '执行结果的简报格式：summary（摘要简报）、detailed（详细报告）、bullets（要点清单）。',
        },
        separate: {
          type: 'boolean',
          description: '是否在相同触发时间并行保留独立职责，默认 false。',
        },
      },
      required: ['goal', 'schedule', 'briefingFormat'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'manage_duty',
    description:
      '就地编辑、暂停、恢复或删除指定 ID 的已有定时职责。'
      + '更新目标或配置时保留仍然适用的原要求，未传字段保持原值。'
      + '仅停止执行并保留配置请用 action="pause"，delete 会永久移除职责且不可逆；新建职责请用 schedule_task。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          minLength: 2,
          description: '已有定时职责的唯一 ID（例如 "duty_daily_brief"）。',
        },
        action: {
          type: 'string',
          enum: ['update', 'pause', 'resume', 'delete'],
          description: '要执行的操作：update 编辑、pause 暂停、resume 恢复、delete 永久删除。',
        },
        goal: {
          type: 'string',
          minLength: 3,
          description: '可选，仅在 action="update" 时填写调整后的完整职责说明。',
        },
        reason: {
          type: 'string',
          minLength: 2,
          description: '可选的操作原因或审计备注。',
        },
      },
      required: ['id', 'action'],
    },
    sideEffect: 'idempotent',
    deferLoading: true,
  },
  {
    name: 'list_duties',
    description:
      '查询当前可管理的定时职责列表及待决定建议，返回各职责的 ID、负责人、启用状态和触发规则。'
      + '用于核对现有职责或变更前确认目标 ID。'
      + '仅作只读查询，不会修改、暂停或新建任何职责。',
    inputSchema: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description: '可选，按负责人同事 ID 筛选职责。',
        },
        includeDisabled: {
          type: 'boolean',
          description: '是否包含已暂停的职责，默认 true。',
        },
      },
      required: [],
    },
    sideEffect: 'none',
    deferLoading: true,
  },
  {
    name: 'assign_task',
    description:
      '派给具名同事一件独立的后台任务，由该同事独立完成排查、研究或报告交付并交回结果。'
      + '工作台会自动将专员回执及交付文件送回原会话；用户要求你收齐结果后亲自汇总时将 summarize 设为 true。'
      + '仅需轻量快问快答或单步核实时请改用 delegate_to_bot。',
    inputSchema: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          minLength: 2,
          description: '接单同事的 ID（例如 "bot_sec"）。',
        },
        goal: {
          type: 'string',
          minLength: 5,
          description: '独立后台任务的目标、边界与交付物要求。',
        },
        files: {
          type: 'array',
          items: { type: 'string', minLength: 1 },
          description: '随单附带的只读文件路径列表（例如 ["logs/auth.log"]）。',
        },
        summarize: {
          type: 'boolean',
          description: '用户要求同事完成后由你收齐并汇总汇报时设为 true。',
        },
        reworkOf: {
          type: 'string',
          minLength: 2,
          description: '可选，返工已有派单时填写原派单 ID。',
        },
      },
      required: ['botId', 'goal'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'delegate_to_bot',
    description:
      '向具名同事发起轻量快问快答或单步核实，适用于无需独立文件交付的快速协同询问。'
      + '如需委派长时后台独立任务、附带参考文件或要求产出独立交付报告，请改用 assign_task。',
    inputSchema: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          minLength: 2,
          description: '被询问同事的 ID。',
        },
        question: {
          type: 'string',
          minLength: 3,
          description: '需要该同事快速回答或核实的单个具体问题。',
        },
        urgency: {
          type: 'string',
          enum: ['low', 'normal', 'high'],
          description: '询问的紧急程度。',
        },
      },
      required: ['botId', 'question'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'list_team_deliverables',
    description:
      '按同事或关键词查询团队已登记交付物列表，返回主题、摘要和目录概览。'
      + '适用于检索历史报告和已归档成果；如需查看某位同事近期整体工作进展与运行状态，请用 get_bot_work。',
    inputSchema: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          description: '可选，按同事 ID 筛选交付物。',
        },
        query: {
          type: 'string',
          description: '可选，按文件名或主题关键词筛选。',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: '最多返回条数，默认 20。',
        },
      },
      required: [],
    },
    sideEffect: 'none',
    deferLoading: true,
  },
  {
    name: 'get_bot_work',
    description:
      '按同事 ID 查询该同事近期可见的工作进展、进行中派单与产出状态。'
      + '仅用于只读近况核对；派发新后台任务请用 assign_task，检索团队已登记交付列表请用 list_team_deliverables。',
    inputSchema: {
      type: 'object',
      properties: {
        botId: {
          type: 'string',
          minLength: 2,
          description: '同事名册中的目标同事 ID。',
        },
        includeCompleted: {
          type: 'boolean',
          description: '是否同时返回近期已完成的工作项。',
        },
      },
      required: ['botId'],
    },
    sideEffect: 'none',
    deferLoading: true,
  },

  // --- Billing / Invoices / Refunds (3 — confusable sibling group) ---
  {
    name: 'billing_issue_refund',
    description:
      'Issue a monetary cash refund back to the original payment method for an already-settled charge. '
      + 'Use ONLY when returning settled money to a customer card or bank account; do NOT use for non-cash account credits '
      + '(use billing_issue_credit_memo) or cancelling an unpaid open invoice (use billing_void_invoice).',
    inputSchema: {
      type: 'object',
      properties: {
        chargeId: { type: 'string', minLength: 3, description: 'Settled payment charge identifier (e.g. "ch_9012").' },
        amountCents: { type: 'integer', minimum: 1, description: 'Refund amount in minor currency units (cents).' },
        currency: {
          type: 'string',
          enum: ['USD', 'EUR', 'GBP'],
          description: 'Three-letter ISO currency code matching the original charge.',
        },
        reason: {
          type: 'string',
          enum: ['duplicate_charge', 'service_outage', 'billing_error', 'customer_request'],
          description: 'Ledger refund reason code.',
        },
        notifyCustomer: { type: 'boolean', description: 'Whether to send a refund receipt email.' },
        auditNote: { type: 'string', minLength: 3, description: 'Finance audit justification.' },
      },
      required: ['chargeId', 'amountCents', 'currency', 'reason', 'notifyCustomer', 'auditNote'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'billing_issue_credit_memo',
    description:
      'Issue a non-cash account credit memo that automatically offsets future invoices for a customer account. '
      + 'Use for SLA breach credits, goodwill adjustments, or proration rebates when NO money is returned to a payment card. '
      + 'Do NOT use for cash refunds to a settled charge (use billing_issue_refund) or voiding unpaid invoices (use billing_void_invoice).',
    inputSchema: {
      type: 'object',
      properties: {
        accountId: { type: 'string', minLength: 3, description: 'Billing customer account ID (e.g. "acct_7721").' },
        amountCents: { type: 'integer', minimum: 1, description: 'Credit memo value in minor currency units (cents).' },
        currency: {
          type: 'string',
          enum: ['USD', 'EUR', 'GBP'],
          description: 'Three-letter ISO currency code.',
        },
        expiresAt: {
          type: 'string',
          minLength: 10,
          description: 'Expiration date in ISO YYYY-MM-DD format.',
        },
        memoCategory: {
          type: 'string',
          enum: ['sla_breach', 'goodwill', 'proration_adjustment', 'contract_rebate'],
          description: 'Accounting category for the credit memo.',
        },
        description: { type: 'string', minLength: 3, description: 'Line-item description shown on the customer ledger.' },
      },
      required: ['accountId', 'amountCents', 'currency', 'expiresAt', 'memoCategory', 'description'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'billing_void_invoice',
    description:
      'Permanently void an unpaid open invoice before payment collection so the customer owes zero balance on it. '
      + 'Use ONLY for uncollected invoices issued in error or cancelled contracts. '
      + 'Cannot be applied to already-paid charges (use billing_issue_refund or billing_issue_credit_memo instead).',
    inputSchema: {
      type: 'object',
      properties: {
        invoiceId: { type: 'string', minLength: 3, description: 'Open invoice identifier (e.g. "inv_4401").' },
        voidReason: {
          type: 'string',
          enum: ['issued_in_error', 'duplicate_invoice', 'contract_cancelled'],
          description: 'Finance compliance code explaining why the invoice is voided.',
        },
        reissueReplacement: {
          type: 'boolean',
          description: 'Whether to immediately draft a replacement invoice after voiding.',
        },
        notes: { type: 'string', minLength: 3, description: 'Internal accounting audit notes.' },
      },
      required: ['invoiceId', 'voidReason', 'reissueReplacement', 'notes'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },

  // --- Deployments / Releases (3) ---
  {
    name: 'deploy_trigger_rollout',
    description:
      'Start a staged deployment rollout of a service artifact version into staging, canary, or production with an explicit rollout strategy. '
      + 'Supports canary traffic splits, bake duration, automatic rollback guards, and change-ticket approval auditing. '
      + 'Use deploy_rollback_release to revert an unhealthy version or deploy_toggle_feature_flag for runtime flag flips.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', minLength: 2, description: 'Deployable service slug (e.g. "payments-api").' },
        version: { type: 'string', minLength: 2, description: 'Immutable release version or build tag (e.g. "v2.14.0").' },
        environment: {
          type: 'string',
          enum: ['staging', 'canary', 'production'],
          description: 'Target deployment environment.',
        },
        strategy: {
          type: 'object',
          description: 'Progressive delivery configuration for this rollout.',
          properties: {
            type: {
              type: 'string',
              enum: ['canary', 'blue_green', 'rolling'],
              description: 'Rollout execution strategy.',
            },
            canaryPercent: {
              type: 'integer',
              minimum: 1,
              maximum: 100,
              description: 'Initial percentage of traffic shifted to the new version.',
            },
            bakeMinutes: {
              type: 'integer',
              minimum: 0,
              maximum: 240,
              description: 'Observation soak time in minutes before promotion.',
            },
            autoRollback: {
              type: 'boolean',
              description: 'Whether metric alarms automatically abort and revert the rollout.',
            },
          },
          required: ['type', 'canaryPercent', 'bakeMinutes', 'autoRollback'],
        },
        changeTicketId: { type: 'string', minLength: 3, description: 'Approved change management ticket ID.' },
        approvers: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', minLength: 3 },
          description: 'Reviewer email addresses authorizing the rollout.',
        },
      },
      required: ['service', 'version', 'environment', 'strategy', 'changeTicketId', 'approvers'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'deploy_rollback_release',
    description:
      'Immediately roll back a service in an environment to a prior known-good version and optionally freeze automated deployments. '
      + 'Use during regressions or bad releases instead of triggering a new forward rollout. '
      + 'Records the regression reason for deployment health metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        service: { type: 'string', minLength: 2, description: 'Service slug to roll back.' },
        environment: {
          type: 'string',
          enum: ['staging', 'canary', 'production'],
          description: 'Target environment.',
        },
        targetVersion: { type: 'string', minLength: 2, description: 'Prior known-good version tag to restore.' },
        reason: {
          type: 'string',
          enum: ['error_rate_spike', 'latency_regression', 'data_corruption', 'security_defect'],
          description: 'Primary reason for rollback.',
        },
        freezeAutoDeploy: {
          type: 'boolean',
          description: 'When true, pause CD pipeline promotions until manually unfrozen.',
        },
      },
      required: ['service', 'environment', 'targetVersion', 'reason', 'freezeAutoDeploy'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'deploy_toggle_feature_flag',
    description:
      'Update a runtime feature flag kill-switch, percentage rollout, or tenant allowlist in a specific environment. '
      + 'Takes effect within seconds without redeploying service containers. '
      + 'Use for dynamic flag targeting rather than version rollouts.',
    inputSchema: {
      type: 'object',
      properties: {
        flagKey: { type: 'string', minLength: 2, description: 'Canonical feature flag key.' },
        environment: {
          type: 'string',
          enum: ['staging', 'canary', 'production'],
          description: 'Environment where the rule is modified.',
        },
        enabled: { type: 'boolean', description: 'Master enable/disable state.' },
        rolloutPercentage: {
          type: 'integer',
          minimum: 0,
          maximum: 100,
          description: 'Percentage of eligible traffic receiving the flag.',
        },
        allowlistTenants: {
          type: 'array',
          items: { type: 'string' },
          description: 'Explicit tenant IDs always enabled regardless of percentage.',
        },
      },
      required: ['flagKey', 'environment', 'enabled', 'rolloutPercentage'],
    },
    sideEffect: 'idempotent',
    deferLoading: true,
  },

  // --- Analytics / Exports (2) ---
  {
    name: 'analytics_schedule_report',
    description:
      'Schedule a structured business analytics report export with date range, timezone, multi-condition filters, and delivery target. '
      + 'Supports revenue cohorts, churn funnels, SLA compliance, and seat utilization delivered via email, S3, or GCS. '
      + 'Use analytics_query_metric for quick synchronous single-metric queries instead of file exports.',
    inputSchema: {
      type: 'object',
      properties: {
        reportType: {
          type: 'string',
          enum: ['revenue_cohort', 'churn_funnel', 'sla_compliance', 'seat_utilization'],
          description: 'Predefined analytics report template.',
        },
        dateRange: {
          type: 'object',
          description: 'Inclusive reporting period and timezone.',
          properties: {
            startDate: { type: 'string', minLength: 10, description: 'ISO YYYY-MM-DD start date.' },
            endDate: { type: 'string', minLength: 10, description: 'ISO YYYY-MM-DD end date.' },
            timezone: { type: 'string', minLength: 2, description: 'IANA timezone name (e.g. "UTC").' },
          },
          required: ['startDate', 'endDate', 'timezone'],
        },
        filters: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              field: { type: 'string', minLength: 1, description: 'Dimension column name.' },
              operator: {
                type: 'string',
                enum: ['eq', 'neq', 'in', 'gt', 'lt'],
                description: 'Comparison operator.',
              },
              value: { type: 'string', minLength: 1, description: 'Filter comparison value.' },
            },
            required: ['field', 'operator', 'value'],
          },
          description: 'Dimension filters applied to the report query.',
        },
        delivery: {
          type: 'object',
          description: 'Export file format and delivery destination.',
          properties: {
            format: { type: 'string', enum: ['csv', 'parquet', 'json'], description: 'Serialized output format.' },
            destination: { type: 'string', enum: ['email', 's3', 'gcs'], description: 'Delivery channel.' },
            target: { type: 'string', minLength: 3, description: 'Recipient email address or bucket URI.' },
          },
          required: ['format', 'destination', 'target'],
        },
      },
      required: ['reportType', 'dateRange', 'filters', 'delivery'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'analytics_query_metric',
    description:
      'Execute a synchronous aggregated metric query over a time window with optional dimension grouping. '
      + 'Returns summary series directly without generating scheduled files or external deliveries. '
      + 'Use analytics_schedule_report when exporting formatted reports to email or cloud storage.',
    inputSchema: {
      type: 'object',
      properties: {
        metricName: { type: 'string', minLength: 2, description: 'Registered KPI metric slug.' },
        granularity: {
          type: 'string',
          enum: ['hourly', 'daily', 'weekly', 'monthly'],
          description: 'Time bucket granularity.',
        },
        startDate: { type: 'string', minLength: 10, description: 'ISO YYYY-MM-DD start date.' },
        endDate: { type: 'string', minLength: 10, description: 'ISO YYYY-MM-DD end date.' },
        groupBy: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional dimensions to group metric totals by.',
        },
      },
      required: ['metricName', 'granularity', 'startDate', 'endDate'],
    },
    sideEffect: 'none',
    deferLoading: true,
  },

  // --- Account / Security Admin (3 — confusable sibling group) ---
  {
    name: 'account_revoke_sessions',
    description:
      'Force-sign out active sessions for a user across a chosen client scope while keeping the user account active and able to sign back in. '
      + 'Use for lost devices, leaked API tokens, or routine session hygiene when the user should NOT be suspended or deleted. '
      + 'Do NOT use account_suspend_user or account_delete_user when the account itself must remain active.',
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string', minLength: 3, description: 'Canonical user identifier (e.g. "usr_8842").' },
        sessionScope: {
          type: 'string',
          enum: ['all', 'web_only', 'api_tokens_only', 'mobile_only'],
          description: 'Which subset of active sessions to invalidate.',
        },
        requirePasswordReset: {
          type: 'boolean',
          description: 'When true, force the user to rotate their password on next login.',
        },
        reason: { type: 'string', minLength: 3, description: 'Audit reason logged to the security event stream.' },
      },
      required: ['userId', 'sessionScope', 'requirePasswordReset', 'reason'],
    },
    sideEffect: 'idempotent',
    deferLoading: true,
  },
  {
    name: 'account_suspend_user',
    description:
      'Temporarily suspend a user account so the user cannot sign in while preserving their files, seats, and asset ownership. '
      + 'Use when access must be blocked pending investigation or leave of absence. '
      + 'Do NOT use if the account should stay active and only sessions need logout (use account_revoke_sessions) '
      + 'or for permanent offboarding/erasure (use account_delete_user).',
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string', minLength: 3, description: 'Canonical user identifier (e.g. "usr_8842").' },
        reason: {
          type: 'string',
          enum: ['security_investigation', 'leave_of_absence', 'policy_violation', 'billing_hold'],
          description: 'Compliance reason for suspending login access.',
        },
        suspendUntil: {
          type: 'string',
          description: 'Optional ISO-8601 date when suspension automatically lifts.',
        },
        revokeActiveTokens: {
          type: 'boolean',
          description: 'When true, also invalidate active session tokens immediately.',
        },
        ticketRef: { type: 'string', minLength: 3, description: 'Security or HR tracking ticket reference.' },
      },
      required: ['userId', 'reason', 'revokeActiveTokens', 'ticketRef'],
    },
    sideEffect: 'idempotent',
    deferLoading: true,
  },
  {
    name: 'account_delete_user',
    description:
      'Permanently schedule a user account for deletion, transferring owned documents and projects to a designated successor account. '
      + 'Irreversible after the retention window elapses; use ONLY for permanent offboarding, GDPR erasure, or duplicate cleanup. '
      + 'Never use for temporary blocks (account_suspend_user) or session logouts (account_revoke_sessions).',
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string', minLength: 3, description: 'User ID scheduled for permanent removal.' },
        transferAssetsToUserId: { type: 'string', minLength: 3, description: 'Successor user ID receiving owned assets.' },
        retentionDays: {
          type: 'integer',
          minimum: 0,
          maximum: 90,
          description: 'Soft-delete grace period in days before hard purge.',
        },
        complianceReason: {
          type: 'string',
          enum: ['offboarding', 'gdpr_erasure', 'duplicate_account'],
          description: 'Legal/compliance deletion classification.',
        },
        confirmedByEmail: { type: 'string', minLength: 3, description: 'Admin email confirming permanent deletion.' },
      },
      required: ['userId', 'transferAssetsToUserId', 'retentionDays', 'complianceReason', 'confirmedByEmail'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },

  // --- Incident / On-Call (2) ---
  {
    name: 'incident_declare',
    description:
      'Declare a new production incident, open an incident response bridge, and assign an incident commander. '
      + 'Use when starting response for an active outage or severe degradation. '
      + 'For post-resolution documentation and follow-up remediation tasks on an existing incident, use incident_attach_postmortem.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', minLength: 5, description: 'Concise incident headline.' },
        severity: {
          type: 'string',
          enum: ['sev1', 'sev2', 'sev3', 'sev4'],
          description: 'Operational severity tier.',
        },
        affectedServices: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: 'Impacted production service slugs.',
        },
        commanderEmail: { type: 'string', description: 'Email of the assigned incident commander.' },
        customerImpact: {
          type: 'object',
          description: 'Structured scope of user-visible disruption.',
          properties: {
            region: { type: 'string', enum: ['us-east', 'us-west', 'eu-west', 'ap-south', 'global'] },
            affectedPercent: { type: 'number', minimum: 0, maximum: 100 },
            summary: { type: 'string', minLength: 5 },
          },
          required: ['region', 'affectedPercent', 'summary'],
        },
        createStatusPagePost: {
          type: 'boolean',
          description: 'Whether to open a linked external status page incident immediately.',
        },
      },
      required: ['title', 'severity', 'affectedServices', 'commanderEmail', 'customerImpact', 'createStatusPagePost'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'incident_attach_postmortem',
    description:
      'Link a finalized postmortem document URL, root cause classification, and structured follow-up action items to an incident record. '
      + 'Creates tracked remediation tasks for each action item owner with priority and due date. '
      + 'Use after mitigation/resolution rather than during active incident declaration.',
    inputSchema: {
      type: 'object',
      properties: {
        incidentId: { type: 'string', minLength: 3, description: 'Incident identifier (e.g. "INC-904").' },
        documentUrl: { type: 'string', minLength: 8, description: 'Canonical HTTPS URL of the postmortem document.' },
        rootCauseCategory: {
          type: 'string',
          enum: ['code_defect', 'config_drift', 'capacity_exhaustion', 'dependency_outage', 'human_error'],
          description: 'Primary root cause taxonomy label.',
        },
        actionItems: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', minLength: 3, description: 'Concrete remediation task title.' },
              ownerEmail: { type: 'string', minLength: 3, description: 'Responsible engineer email.' },
              priority: { type: 'string', enum: ['p0', 'p1', 'p2'], description: 'Remediation priority.' },
              dueDate: { type: 'string', minLength: 10, description: 'Target due date in ISO YYYY-MM-DD format.' },
            },
            required: ['title', 'ownerEmail', 'priority', 'dueDate'],
          },
          description: 'Structured remediation tasks generated from the postmortem.',
        },
      },
      required: ['incidentId', 'documentUrl', 'rootCauseCategory', 'actionItems'],
    },
    sideEffect: 'idempotent',
    deferLoading: true,
  },

  // --- Calendar / Meetings (3 — confusable sibling group) ---
  {
    name: 'meeting_book_room',
    description:
      'Confirm and reserve a conference room with calendar invitations for attendees and requested AV equipment. '
      + 'Use for finalized meetings where invites and room resources must be locked in immediately. '
      + 'Do NOT use for temporary tentative holds without invites (use meeting_hold_room) or releasing bookings (use meeting_cancel_room).',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', minLength: 2, description: 'Conference room identifier (e.g. "RM-4B").' },
        title: { type: 'string', minLength: 3, description: 'Calendar event title.' },
        startTime: { type: 'string', minLength: 16, description: 'ISO-8601 UTC start timestamp.' },
        endTime: { type: 'string', minLength: 16, description: 'ISO-8601 UTC end timestamp.' },
        organizerEmail: { type: 'string', minLength: 3, description: 'Meeting organizer email address.' },
        attendees: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              email: { type: 'string', minLength: 3, description: 'Attendee email address.' },
              required: { type: 'boolean', description: 'True if attendance is required; false if optional.' },
            },
            required: ['email', 'required'],
          },
          description: 'List of invited participants and whether each is required.',
        },
        avEquipment: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['video_bridge', 'whiteboard', 'recording', 'wireless_cast'],
          },
          description: 'AV resources to provision for the meeting.',
        },
      },
      required: ['roomId', 'title', 'startTime', 'endTime', 'organizerEmail', 'attendees', 'avEquipment'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'meeting_hold_room',
    description:
      'Place a temporary tentative hold on a conference room pending agenda confirmation without sending calendar invites to attendees. '
      + 'The hold automatically expires after holdExpiresHours if not converted into a confirmed booking. '
      + 'Use meeting_book_room when confirming a real reservation with attendees and AV equipment, or meeting_cancel_room to release one.',
    inputSchema: {
      type: 'object',
      properties: {
        roomId: { type: 'string', minLength: 2, description: 'Conference room identifier (e.g. "RM-4B").' },
        startTime: { type: 'string', minLength: 16, description: 'ISO-8601 UTC start timestamp.' },
        endTime: { type: 'string', minLength: 16, description: 'ISO-8601 UTC end timestamp.' },
        organizerEmail: { type: 'string', minLength: 3, description: 'Email of the person placing the tentative hold.' },
        holdExpiresHours: {
          type: 'integer',
          minimum: 1,
          maximum: 72,
          description: 'Hours before the tentative hold auto-releases.',
        },
        purpose: { type: 'string', minLength: 3, description: 'Short note explaining why the room is held.' },
      },
      required: ['roomId', 'startTime', 'endTime', 'organizerEmail', 'holdExpiresHours', 'purpose'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
  {
    name: 'meeting_cancel_room',
    description:
      'Cancel an existing conference room reservation, release the room slot back to inventory, and optionally notify invited attendees. '
      + 'Requires the existing bookingId returned when the room was reserved. '
      + 'Does not create or reschedule a replacement booking.',
    inputSchema: {
      type: 'object',
      properties: {
        bookingId: { type: 'string', minLength: 3, description: 'Existing reservation identifier.' },
        cancellationReason: {
          type: 'string',
          enum: ['rescheduled', 'no_longer_needed', 'moved_virtual', 'conflict'],
          description: 'Reason for releasing the room.',
        },
        notifyAttendees: { type: 'boolean', description: 'Whether to send cancellation notices to invitees.' },
      },
      required: ['bookingId', 'cancellationReason', 'notifyAttendees'],
    },
    sideEffect: 'idempotent',
    deferLoading: true,
  },

  // --- CRM / Support Tickets (1) ---
  {
    name: 'crm_create_ticket',
    description:
      'Create a new customer support ticket in the CRM queue with severity priority, intake channel, and customer metadata. '
      + 'Use only for net-new customer requests that require tracked support follow-up, attaching customer identity, tier, and routing tags.',
    inputSchema: {
      type: 'object',
      properties: {
        subject: { type: 'string', minLength: 3, description: 'Short ticket summary title.' },
        body: { type: 'string', minLength: 5, description: 'Detailed problem description or intake transcript.' },
        priority: {
          type: 'string',
          enum: ['low', 'normal', 'high', 'urgent'],
          description: 'Initial triage priority tier.',
        },
        channel: {
          type: 'string',
          enum: ['email', 'chat', 'phone', 'slack_connect', 'api'],
          description: 'Customer intake channel.',
        },
        customer: {
          type: 'object',
          description: 'Customer account identity attached to the ticket.',
          properties: {
            customerId: { type: 'string', minLength: 2, description: 'CRM customer identifier.' },
            email: { type: 'string', minLength: 3, description: 'Primary requester email.' },
            tier: {
              type: 'string',
              enum: ['free', 'pro', 'business', 'enterprise'],
              description: 'Support entitlement tier.',
            },
          },
          required: ['customerId', 'email', 'tier'],
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional taxonomy tags for routing queues.',
        },
      },
      required: ['subject', 'body', 'priority', 'channel', 'customer'],
    },
    sideEffect: 'non_idempotent',
    deferLoading: true,
  },
]);

export const ALL_LENT_TOOLS: readonly LentHostToolSpec[] = Object.freeze([
  ...RESIDENT_LENT_TOOLS,
  ...DEFERRED_LENT_TOOLS,
]);

/** All lent tools configured as resident (Arm A baseline: deferLoading omitted). */
export function buildArmALentTools(): readonly LentHostToolSpec[] {
  return ALL_LENT_TOOLS.map(({ deferLoading: _omitted, ...rest }) => rest);
}

/** Resident tools stay resident; deferred tools carry `deferLoading: true` (Arm B & C). */
export function buildArmBLentTools(): readonly LentHostToolSpec[] {
  return ALL_LENT_TOOLS.map((tool) => ({ ...tool }));
}

export function getLentToolSpec(name: string): LentHostToolSpec | undefined {
  return ALL_LENT_TOOLS.find((tool) => tool.name === name);
}
