import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config/env.js';
import { HttpMethod, JSON_CONTENT_TYPE } from '../constants/http.js';
import {
  WHATSAPP_GRAPH_ORIGIN,
  WHATSAPP_PRODUCT,
  WHATSAPP_RECIPIENT_TYPE,
} from '../constants/whatsapp.js';
import { ApplicationError, ErrorCode } from '../errors/application-error.js';
import type { OutboundMessage, TextSender } from '../types/whatsapp.js';
import { isRecord } from '../utils/validation.js';
import { logReference, safeErrorDetails } from '../utils/logging.js';

type ClientConfig = Pick<
  AppConfig,
  'accessToken' | 'graphVersion' | 'phoneNumberId' | 'requestTimeoutMs' | 'sessionHashSecret'
>;

export class WhatsAppClient implements TextSender {
  constructor(private readonly config: ClientConfig) {}

  async send(
    to: string,
    message: OutboundMessage,
    deadline?: number,
    logger?: FastifyBaseLogger,
  ): Promise<void> {
    const log = logger?.child({ outboundProvider: 'meta_graph' });
    const startedAt = Date.now();
    let stage = 'prepare';
    let statusCode: number | undefined;
    let providerErrorCode: number | undefined;
    let providerErrorSubcode: number | undefined;
    try {
      const content =
        message.type === 'text'
          ? { type: 'text', text: { body: message.body } }
          : {
              type: 'interactive',
              interactive: {
                type: 'list',
                body: { text: message.body },
                action: {
                  button: message.button,
                  sections: [{ title: message.section, rows: message.rows }],
                },
              },
            };
      const timeout = Math.min(this.config.requestTimeoutMs, (deadline ?? Infinity) - Date.now());
      if (timeout <= 0) {
        stage = 'deadline';
        throw new ApplicationError(ErrorCode.META_REQUEST_FAILED, 'Prazo de resposta expirado.');
      }
      stage = 'request';
      log?.info(
        { event: 'whatsapp_send_attempt', timeoutMs: timeout },
        'Solicitando envio ao WhatsApp',
      );
      const response = await fetch(
        `${WHATSAPP_GRAPH_ORIGIN}/${this.config.graphVersion}/${this.config.phoneNumberId}/messages`,
        {
          method: HttpMethod.POST,
          headers: {
            Authorization: `Bearer ${this.config.accessToken}`,
            'Content-Type': JSON_CONTENT_TYPE,
          },
          signal: AbortSignal.timeout(timeout),
          body: JSON.stringify({
            messaging_product: WHATSAPP_PRODUCT,
            recipient_type: WHATSAPP_RECIPIENT_TYPE,
            to,
            ...content,
          }),
        },
      );

      statusCode = response.status;
      stage = 'response_json';
      const payload: unknown = await response.json();

      if (!response.ok) {
        stage = 'provider_http';
        const metaError = isRecord(payload) && isRecord(payload.error) ? payload.error : undefined;
        if (typeof metaError?.code === 'number') providerErrorCode = metaError.code;
        if (typeof metaError?.error_subcode === 'number')
          providerErrorSubcode = metaError.error_subcode;
        throw new ApplicationError(
          ErrorCode.META_REQUEST_FAILED,
          `Meta Graph API retornou HTTP ${response.status}.`,
        );
      }

      stage = 'provider_confirmation';
      const messageId =
        isRecord(payload) && Array.isArray(payload.messages)
          ? (payload.messages as unknown[]).find(
              (message): message is { id: string } =>
                isRecord(message) && typeof message.id === 'string' && message.id.length > 0,
            )?.id
          : undefined;
      if (!messageId) {
        throw new ApplicationError(
          ErrorCode.META_REQUEST_FAILED,
          'Meta não confirmou o identificador da mensagem enviada.',
        );
      }
      log?.info(
        {
          event: 'whatsapp_send_result',
          result: 'aceito',
          statusCode,
          durationMs: Date.now() - startedAt,
          outboundRef: logReference(this.config.sessionHashSecret, 'message', messageId),
        },
        'WhatsApp aceitou o envio',
      );
    } catch (cause) {
      log?.error(
        {
          event: 'whatsapp_send_result',
          result: 'erro',
          stage,
          statusCode,
          providerErrorCode,
          providerErrorSubcode,
          durationMs: Date.now() - startedAt,
          ...safeErrorDetails(cause),
        },
        'Falha no envio ao WhatsApp',
      );
      if (cause instanceof ApplicationError) {
        throw cause;
      }

      throw new ApplicationError(
        ErrorCode.META_REQUEST_FAILED,
        'Falha na comunicação com a Meta Graph API.',
        { cause },
      );
    }
  }
}
