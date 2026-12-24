import { stableId } from './jobs.ts';
import type { Provider } from './provider-quota.ts';

/** Herdr tabs a finished run could not close, or keeps open for a person; a tab never expires by itself. */
export const TABS_COLLECTION = 'tabs';

/** Per-subject terminal tabs, one per workflow, subject, operation and workspace member. */
export const SUBJECT_TABS_COLLECTION = 'subject-tabs';

/** A terminal tab kept for its subject: later runs of the same operation there run in it. */
export interface SubjectTab {
  provider?: Provider;
  workflow: string;
  subject: string;
  operation: string;
  member?: string;
  /** The host whose terminal holds the tab. */
  host: string;
  workspaceId: string;
  tabId: string;
  paneId: string;
  /** The claude session the tab's runs continue; absent until a claude run left one to continue. */
  sessionId?: string;
  /** The last run in the tab, and its run directory. */
  jobId: string;
  runDir: string;
  since: string;
  updatedAt: string;
  /** When the record's lifetime was last renewed; it is renewed while the tab stays open. */
  refreshedAt?: string;
}

export function subjectTabKey(workflow: string, subject: string, operation: string, member: string | undefined): string {
  return stableId('st', workflow, subject, operation, member ?? '');
}
