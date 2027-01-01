import { getCorrelationId } from './correlation.context';

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export function serializeError(error: unknown): Record<string, unknown> {
  if (error instanceof Error) {
    return {
      errorName: error.name,
      errorMessage: error.message,
      errorStack: error.stack,
    };
  }
  return { errorMessage: String(error) };
}

export function logStructured(
  level: LogLevel,
  message: string,
  context: Record<string, unknown> = {},
): void {
  const correlationId = getCorrelationId();
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...(correlationId ? { correlationId } : {}),
    ...context,
  };
  const line = JSON.stringify(entry);
  if (level === 'error') {
    process.stderr.write(`${line}\n`);
  } else {
    process.stdout.write(`${line}\n`);
  }
}
