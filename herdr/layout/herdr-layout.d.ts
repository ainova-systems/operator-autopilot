// Types for the shared layout helper, for this repository's TypeScript callers. The helper itself is plain JavaScript.
export type LayoutState = 'placed' | 'updated' | 'unchanged' | 'removed' | 'manual';
export interface LayoutResult { state: LayoutState; message: string; extensions: string[]; manual?: string }
export const LAYOUT_HELPER_VERSION: number;
export const MANAGED_LAYOUT: string;
export const MANAGED_TABS: string;
export const MANAGED_TITLE: string;
export function syncLayout(options: { home: string; herdrApp?: string; exclude?: string[]; dryRun?: boolean }): Promise<LayoutResult>;
export function layoutStatus(home: string): { placed: boolean; shown?: boolean; active: string | undefined; helper?: number; extensions: string[]; modified?: string[] };
export function windowState(home: string, herdrApp?: string): 'open' | 'closed' | 'unknown';
export function detectExtensions(home: string): string[];
