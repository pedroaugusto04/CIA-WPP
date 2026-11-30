import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config/env.js';
import { HttpStatus } from '../constants/http.js';
import {
  GROWHUB_ECHO_EVENTS,
  GROWHUB_INBOUND_EVENTS,
  WEBHOOK_SUBSCRIPTION_MODE,
  WebhookQuery,
  WebhookResponse,
} from '../constants/whatsapp.js';
import type { AttendanceService } from '../services/attendance-service.js';
import {
  extractDeliveryStatuses,
  extractHumanReplyEchoes,
  extractMessages,
  webhookFormat,
} from '../services/webhook-parser.js';
import { logReference } from '../utils/logging.js';
import { isRecord } from '../utils/validation.js';

type VerificationQuery = Partial<Record<(typeof WebhookQuery)[keyof typeof WebhookQuery], string>>;

export function registerWebhookRoutes(
  app: FastifyInstance,
  config: AppConfig,
  attendance: AttendanceService,
): void {
  for (const path of config.webhookPaths) {
    app.get<{ Querystring: VerificationQuery }>(path, (request, reply) => {
      const mode = request.query[WebhookQuery.MODE];
      const token = request.query[WebhookQuery.VERIFY_TOKEN];
      const challenge = request.query[WebhookQuery.CHALLENGE];

      if (mode === WEBHOOK_SUBSCRIPTION_MODE && token === config.verifyToken && challenge) {
        request.log.info({ event: 'webhook_verification', result: 'aceita' }, 'Verificação aceita');
        return reply.code(HttpStatus.OK).send(challenge);
      }

      request.log.warn(
        { event: 'webhook_verification', result: 'recusada' },
        'Verificação recusada',
      );
      return reply.code(HttpStatus.FORBIDDEN).send(WebhookResponse.FORBIDDEN);
    });

    app.post<{ Body: unknown }>(path, async (request, reply) => {
      const receivedAt = Date.now();
      const payloadFormat = webhookFormat(request.body);
      const log = request.log.child({
        payloadFormat,
        receivedAt: new Date(receivedAt).toISOString(),
      });
      const echoes = extractHumanReplyEchoes(request.body, config.phoneNumberId);
      const messages = extractMessages(request.body, config.phoneNumberId);
      const statuses = extractDeliveryStatuses(request.body, config.phoneNumberId);
      const hasEvents = echoes.length + messages.length + statuses.length > 0;
      log.info(
        {
          event: 'webhook_received',
          result: hasEvents ? 'reconhecido' : 'ignorado',
          reason: hasEvents
            ? undefined
            : payloadFormat === 'unknown'
              ? 'formato_desconhecido'
              : 'sem_evento_para_este_bot',
          messageCount: messages.length,
          echoCount: echoes.length,
          statusCount: statuses.length,
        },
        'Webhook recebido',
      );
      if (config.logWebhookPayloadShape) {
        log.info(
          { event: 'webhook_shape', payloadShape: payloadShape(request.body) },
          'Formato do webhook',
        );
      }

      for (const status of statuses) {
        log[status.status === 'failed' ? 'warn' : 'info'](
          {
            event: 'whatsapp_delivery_status',
            outboundRef: logReference(config.sessionHashSecret, 'message', status.id),
            status: status.status,
            providerReportedAtMs: status.reportedAt,
            providerErrorCodes: status.errorCodes,
          },
          'Status de entrega informado pelo WhatsApp',
        );
      }

      for (const echo of echoes) {
        await attendance.processHumanReply(
          echo,
          log.child({
            messageRef: logReference(config.sessionHashSecret, 'message', echo.id),
            contactRef: logReference(config.sessionHashSecret, 'contact', echo.to),
          }),
        );
      }

      for (const message of messages) {
        await attendance.process(
          message,
          receivedAt,
          log.child({
            messageRef: logReference(config.sessionHashSecret, 'message', message.id),
            contactRef: logReference(config.sessionHashSecret, 'contact', message.from),
          }),
        );
      }

      return reply.code(HttpStatus.OK).send(WebhookResponse.RECEIVED);
    });
  }
}

const SAFE_PROTOCOL_KEYS = new Set([
  'entry',
  'changes',
  'value',
  'metadata',
  'messages',
  'message_echoes',
  'statuses',
  'contacts',
  'event',
  'field',
  'object',
  'messaging_product',
  'type',
  'direction',
  'messageId',
  'phoneNumberId',
  'phone_number_id',
  'from',
  'to',
  'id',
  'timestamp',
  'content',
  'text',
  'interactive',
  'body',
  'status',
  'errors',
]);

const PROTOCOL_VALUE_KEYS = new Set([
  'event',
  'field',
  'object',
  'messaging_product',
  'type',
  'status',
]);
const SAFE_PROTOCOL_VALUES = new Set([
  'whatsapp_business_account',
  'whatsapp',
  'messages',
  'smb_message_echoes',
  'message_echoes',
  ...GROWHUB_INBOUND_EVENTS,
  ...GROWHUB_ECHO_EVENTS,
  'text',
  'interactive',
  'reaction',
  'sent',
  'delivered',
  'read',
  'failed',
  'deleted',
]);

function payloadShape(value: unknown, depth = 0, key?: string): unknown {
  if (value === null) return null;
  if (typeof value === 'string') {
    return key && PROTOCOL_VALUE_KEYS.has(key) && SAFE_PROTOCOL_VALUES.has(value)
      ? value
      : '<string>';
  }
  if (typeof value === 'number') return '<number>';
  if (typeof value === 'boolean') return '<boolean>';
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      sample:
        depth < 7 ? value.slice(0, 2).map((item) => payloadShape(item, depth + 1)) : '<truncated>',
    };
  }
  if (isRecord(value)) {
    if (depth >= 7) return '<truncated>';
    return Object.fromEntries(
      Object.entries(value)
        .filter(([entryKey]) => SAFE_PROTOCOL_KEYS.has(entryKey))
        .map(([entryKey, item]) => [entryKey, payloadShape(item, depth + 1, entryKey)]),
    );
  }
  return `<${typeof value}>`;
}
