import { randomUUID } from 'node:crypto';
import Fastify, { LogController } from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from './config/env.js';
import { registerExceptionHandler } from './errors/exception-handler.js';
import { SessionRepository } from './repositories/session-repository.js';
import { AttendanceService } from './services/attendance-service.js';
import { WhatsAppClient } from './services/whatsapp-client.js';
import { registerWebhookRoutes } from './routes/webhook.js';
import { safeErrorDetails } from './utils/logging.js';

export async function buildApp(
  config: AppConfig,
  logStream?: NodeJS.WritableStream,
): Promise<FastifyInstance> {
  const repository = new SessionRepository(config);
  await repository.initialize();
  const app = Fastify({
    logger: { level: config.logLevel, ...(logStream ? { stream: logStream } : {}) },
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: false,
    genReqId: () => randomUUID(),
  });
  app.addHook('onResponse', async (request, reply) => {
    const level = reply.statusCode >= 500 ? 'error' : reply.statusCode >= 400 ? 'warn' : 'info';
    request.log[level](
      {
        event: 'http_response',
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
        statusCode: reply.statusCode,
        durationMs: Math.round(reply.elapsedTime),
      },
      'Requisição HTTP concluída',
    );
  });
  app.addHook('onRequestAbort', async (request) => {
    request.log.warn(
      {
        event: 'http_request_aborted',
        method: request.method,
        route: request.routeOptions.url ?? 'unmatched',
      },
      'Conexão encerrada pelo cliente antes de concluir a requisição',
    );
  });
  app.log.info(
    {
      ...repository.getOperationalStats(),
      monthlyLimit: config.monthlyMessageLimit,
      shortLimitPerContact: config.shortMessageLimit,
      shortWindowSeconds: config.shortWindowMs / 1000,
    },
    'Aplicação inicializada',
  );

  const attendance = new AttendanceService(
    config.attendance,
    repository,
    new WhatsAppClient(config),
    config,
    app.log,
  );

  const cleanupTimer = setInterval(() => {
    void attendance
      .cleanup()
      .catch((error: unknown) =>
        app.log.error(
          { event: 'state_cleanup_failed', ...safeErrorDetails(error) },
          'Falha na limpeza das sessões',
        ),
      );
  }, config.cleanupIntervalMs);
  cleanupTimer.unref();

  registerExceptionHandler(app);
  registerWebhookRoutes(app, config, attendance);
  app.addHook('onClose', async () => {
    clearInterval(cleanupTimer);
    await attendance.drain();
  });

  return app;
}
