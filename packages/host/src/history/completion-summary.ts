import { t } from '../common/i18n.js';

/** Map an English managed-completion summary to its localized transcript label. */
export function localizeManagedCompletionSummary(summary: string): string {
  if (summary === 'Task completed') {
    return t('managed.completed');
  }
  if (summary === 'Task needs continuation') {
    return t('managed.completed.continuation');
  }
  if (summary === 'Task ended: blocked') {
    return t('managed.completed.blocked');
  }
  if (summary === 'Task ended: needs_continuation') {
    return t('managed.completed.continuation');
  }
  if (summary.startsWith('Task ended:')) {
    return t('managed.completed.blocked');
  }
  return summary;
}
