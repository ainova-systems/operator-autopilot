import { randomUUID } from 'node:crypto';
import { OperatorError } from './errors.ts';
import type { DocStore } from './state/types.ts';

/**
 * Orders one host gives another through the shared state. The set is closed: an order names one of
 * these actions and carries no command text, so whoever writes one can only ask the target's own
 * daemon to do what it would do by itself. Reaching another host any other way is not offered.
 */
export const ORDER_ACTIONS = ['update', 'restart'] as const;
export type OrderAction = (typeof ORDER_ACTIONS)[number];

export const HOST_ORDERS_COLLECTION = 'host-orders';
const ORDER_TTL_MS = 7 * 86_400_000;

export interface HostOrder {
  id: string;
  host: string;
  action: OrderAction;
  /** Who asked: user@machine of the shell that wrote it. */
  by: string;
  at: string;
  status: 'pending' | 'done' | 'failed';
  /** What the target's daemon did, in a sentence. */
  result?: string;
  doneAt?: string;
}

export function isOrderAction(value: unknown): value is OrderAction {
  return typeof value === 'string' && (ORDER_ACTIONS as readonly string[]).includes(value);
}

function orderKey(host: string, id: string): string {
  return `${host}.${id}`;
}

/** Writes an order for `host`; its daemon carries it out at its next poll. */
export async function placeOrder(docs: DocStore, host: string, action: string, by: string, now = new Date()): Promise<HostOrder> {
  if (!isOrderAction(action)) throw new OperatorError('UNKNOWN_ORDER', `an order is one of ${ORDER_ACTIONS.join(', ')}; ${JSON.stringify(action)} is none of them`);
  const order: HostOrder = { id: randomUUID(), host, action, by, at: now.toISOString(), status: 'pending' };
  await docs.create(HOST_ORDERS_COLLECTION, orderKey(host, order.id), order, ORDER_TTL_MS);
  return order;
}

/** Every order kept, oldest first; with `host`, only that host's. */
export async function listOrders(docs: DocStore, host?: string): Promise<HostOrder[]> {
  const items = await docs.list<HostOrder>(HOST_ORDERS_COLLECTION, host === undefined ? {} : { where: { host } });
  return items.map((item) => item.value).sort((a, b) => a.at.localeCompare(b.at));
}

/** Records what the target did with an order; it is kept a week from then. */
export async function settleOrder(docs: DocStore, order: HostOrder, status: 'done' | 'failed', result: string, now = new Date()): Promise<void> {
  await docs.replace(HOST_ORDERS_COLLECTION, orderKey(order.host, order.id), { ...order, status, result, doneAt: now.toISOString() }, { ttlMs: ORDER_TTL_MS });
}
