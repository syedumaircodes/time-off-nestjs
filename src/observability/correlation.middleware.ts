import { Injectable, NestMiddleware } from '@nestjs/common';
import { randomUUID } from 'crypto';
import type { NextFunction, Request, Response } from 'express';
import { runWithCorrelationId } from './correlation.context';
import { logStructured } from './logger';

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

@Injectable()
export class CorrelationMiddleware implements NestMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const header =
      req.headers['x-correlation-id'] ?? req.headers['x-request-id'];
    const candidate = Array.isArray(header) ? header[0] : header;
    const correlationId =
      typeof candidate === 'string' && CORRELATION_ID_PATTERN.test(candidate)
        ? candidate
        : randomUUID();

    res.setHeader('x-correlation-id', correlationId);
    const startedAt = Date.now();
    let completed = false;

    runWithCorrelationId(correlationId, () => {
      res.on('finish', () => {
        completed = true;
        const statusCode = res.statusCode;
        const level =
          statusCode >= 500 ? 'error' : statusCode >= 400 ? 'warn' : 'info';
        logStructured(level, 'http_request_completed', {
          correlationId,
          method: req.method,
          path: req.originalUrl,
          statusCode,
          durationMs: Date.now() - startedAt,
        });
      });
      res.on('close', () => {
        if (completed || res.writableFinished) return;
        logStructured('warn', 'http_request_aborted', {
          correlationId,
          method: req.method,
          path: req.originalUrl,
          durationMs: Date.now() - startedAt,
        });
      });
      next();
    });
  }
}
