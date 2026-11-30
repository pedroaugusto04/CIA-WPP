import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config/env.js';
import { AttendanceState } from '../domain/attendance/types.js';
import { transitionAttendance } from '../flows/cia/attendance-machine.js';
import type { SessionRepository } from '../repositories/session-repository.js';
import type { HumanReplyEcho, InboundMessage, TextSender } from '../types/whatsapp.js';
import { SerialQueue } from '../utils/serial-queue.js';
import { combineOutboundMessages } from '../utils/outbound-message.js';
import { safeErrorDetails } from '../utils/logging.js';

export class AttendanceService {
  private readonly queue = new SerialQueue();

  constructor(
    private readonly config: Pick<AppConfig, 'attendance' | 'shortLimitMessage' | 'replyWindowMs'>,
    private readonly repository: SessionRepository,
    private readonly sender: TextSender,
  ) {}

  process(
    message: InboundMessage,
    receivedAt = Date.now(),
    logger?: FastifyBaseLogger,
  ): Promise<void> {
    return this.queue.run(async () => {
      const startedAt = Date.now();
      const providerTime =
        message.sentAt !== undefined && message.sentAt <= receivedAt ? message.sentAt : undefined;
      let log = logger?.child({
        contentType: message.content.type,
        queueMs: startedAt - receivedAt,
        providerSentAtMs: message.sentAt,
      });
      let stage = 'deduplication';
      let acceptedSendCount = 0;
      try {
        if (this.repository.hasProcessed(message.id)) {
          log?.info(
            {
              event: 'inbound_result',
              result: 'duplicada',
              messageAgeMs: providerTime === undefined ? undefined : startedAt - providerTime,
            },
            'Mensagem já processada',
          );
          return;
        }

        stage = 'first_receipt';
        const sentAt =
          providerTime ?? (await this.repository.rememberFirstReceipt(message.id, receivedAt));
        const deadline = sentAt + this.config.replyWindowMs;
        log = log?.child({
          timeSource: providerTime === undefined ? 'first_receipt' : 'provider',
          messageAgeMs: Date.now() - sentAt,
          replyDeadlineMs: deadline,
        });
        if (Date.now() >= deadline) {
          log?.info({ event: 'inbound_result', result: 'expirada' }, 'Prazo de resposta expirado');
          return;
        }

        stage = 'attendance_transition';
        const currentSession = this.repository.get(message.from);
        const transition = transitionAttendance(
          currentSession,
          message.content,
          this.config.attendance,
        );
        const outbounds = combineOutboundMessages(transition.messages);
        let limit: Awaited<ReturnType<SessionRepository['reserveOutbound']>> = 'ok';
        for (const outbound of outbounds) {
          stage = 'outbound_reservation';
          limit = await this.repository.reserveOutbound(message.from);
          if (limit === 'monthly' || limit === 'short-silent') break;

          if (Date.now() >= deadline) {
            log?.info(
              { event: 'inbound_result', result: 'expirada', acceptedSendCount },
              'Prazo de resposta expirado antes do envio',
            );
            return;
          }
          const response =
            limit === 'short'
              ? { type: 'text' as const, body: this.config.shortLimitMessage }
              : outbound;
          stage = 'outbound_send';
          await this.sender.send(
            message.from,
            response,
            deadline,
            log?.child({
              sendIndex: acceptedSendCount + 1,
              outboundType: response.type,
              outboundReason: limit === 'short' ? 'aviso_limite' : 'resposta_atendimento',
            }),
          );
          acceptedSendCount += 1;
          if (limit === 'short') break;
        }

        stage = 'state_commit';
        const blockedByLimit = limit !== 'ok';
        const processedAt = Date.now();
        const nextSession = blockedByLimit
          ? (currentSession ?? {
              state: AttendanceState.MENU,
              updatedAt: processedAt,
              invalidAttempts: 0,
            })
          : {
              state: transition.state,
              updatedAt: processedAt,
              invalidAttempts: transition.invalidAttempts,
            };
        await this.repository.commit(message.from, message.id, nextSession, processedAt);
        if (log) {
          log.info(
            {
              event: 'inbound_result',
              result: blockedByLimit
                ? 'limitada'
                : outbounds.length
                  ? 'processada'
                  : 'sem_resposta',
              limit: blockedByLimit ? limit : undefined,
              sessionState: nextSession.state,
              acceptedSendCount,
              durationMs: Date.now() - startedAt,
              ...this.repository.getOperationalStats(),
            },
            'Processamento da mensagem concluído',
          );
        }
      } catch (error) {
        log?.error(
          {
            event: 'inbound_result',
            result: 'erro',
            stage,
            acceptedSendCount,
            durationMs: Date.now() - startedAt,
            ...safeErrorDetails(error),
          },
          'Falha ao processar mensagem recebida',
        );
        throw error;
      }
    });
  }

  processHumanReply(echo: HumanReplyEcho, log?: FastifyBaseLogger): Promise<void> {
    return this.queue.run(async () => {
      if (this.repository.hasProcessed(echo.id)) {
        log?.info({ event: 'human_echo_result', result: 'duplicada' }, 'Eco já processado');
        return;
      }
      try {
        const processedAt = Date.now();
        await this.repository.commit(
          echo.to,
          echo.id,
          {
            state: AttendanceState.HUMAN,
            updatedAt: processedAt,
            invalidAttempts: 0,
          },
          processedAt,
        );
      } catch (error) {
        log?.error(
          {
            event: 'human_echo_result',
            result: 'erro',
            stage: 'state_commit',
            ...safeErrorDetails(error),
          },
          'Falha ao registrar eco de mensagem manual',
        );
        throw error;
      }
      log?.info(
        { event: 'human_echo_result', result: 'humano_echo', sessionState: AttendanceState.HUMAN },
        'Mensagem manual detectada; atendimento humano ativado',
      );
    });
  }

  cleanup(): Promise<void> {
    return this.queue.run(() => this.repository.cleanup());
  }

  drain(): Promise<void> {
    return this.queue.drain();
  }
}
