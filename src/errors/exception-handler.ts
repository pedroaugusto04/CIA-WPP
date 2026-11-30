import type { FastifyInstance } from 'fastify';
import { HttpStatus } from '../constants/http.js';
import { WebhookResponse } from '../constants/whatsapp.js';
import { isRecord } from '../utils/validation.js';
import { safeErrorDetails } from '../utils/logging.js';

/** Não expõe detalhes internos e permite nova tentativa quando o processamento falha. */
export function registerExceptionHandler(app: FastifyInstance): void {
  app.setErrorHandler((error, request, reply) => {
    if (
      isRecord(error) &&
      typeof error.statusCode === 'number' &&
      error.statusCode >= HttpStatus.BAD_REQUEST &&
      error.statusCode < HttpStatus.INTERNAL_SERVER_ERROR
    ) {
      request.log.warn(
        { event: 'http_error', statusCode: error.statusCode, ...safeErrorDetails(error) },
        'Requisição rejeitada',
      );
      return reply.code(error.statusCode).send(WebhookResponse.INVALID_REQUEST);
    }

    request.log.error(
      {
        event: 'http_error',
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        ...safeErrorDetails(error),
      },
      'Falha no processamento da requisição',
    );
    return reply.code(HttpStatus.SERVICE_UNAVAILABLE).send(WebhookResponse.PROCESSING_FAILED);
  });
}
