import { AsyncLocalStorage } from 'async_hooks';

export interface CorrelationContext {
  correlationId: string;
}

const storage = new AsyncLocalStorage<CorrelationContext>();

export function runWithCorrelationId<T>(
  correlationId: string,
  callback: () => T,
): T {
  return storage.run({ correlationId }, callback);
}

export function getCorrelationId(): string | undefined {
  return storage.getStore()?.correlationId;
}
