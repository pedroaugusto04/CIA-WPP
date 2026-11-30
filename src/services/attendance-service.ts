import type { FastifyBaseLogger } from 'fastify';
import { AttendanceState } from '../domain/attendance/types.js';
import type { AttendanceConfig } from '../domain/attendance/types.js';
import { transitionAttendance } from '../flows/cia/attendance-machine.js';
import type { SessionRepository } from '../repositories/session-repository.js';
import type { HumanReplyEcho, InboundMessage, TextSender } from '../types/whatsapp.js';
import { SerialQueue } from '../utils/serial-queue.js';
import { combineOutboundMessages } from '../utils/outbound-message.js';
import { safeErrorDetails } from '../utils/logging.js';

export class AttendanceService {
  private readonly queue = new SerialQueue();

  constructor(
    private readonly config: AttendanceConfig,
    private readonly repository: SessionRepository,
    private readonly sender: TextSender,
    private readonly limits: Pick<
      import('../config/env.js').AppConfig,
      'shortLimitMessage' | 'replyWindowMs'
    > = {
      shortLimitMessage:
        'Recebemos várias mensagens em pouco tempo. Aguarde um pouco e tente novamente.',
      replyWindowMs: 180_000,
    },
    private readonly logger?: FastifyBaseLogger,
  ) {}

  process(message: InboundMessage, receivedAt = Date.now(), logger = this.logger): Promise<void> {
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
        const deadline = sentAt + this.limits.replyWindowMs;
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
        const transition = transitionAttendance(currentSession, message.content, this.config);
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
              ? { type: 'text' as const, body: this.limits.shortLimitMessage }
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
        const sessionState = blockedByLimit
          ? (currentSession?.state ?? AttendanceState.MENU)
          : transition.state;
        await this.repository.commit(
          message.from,
          sessionState,
          message.id,
          blockedByLimit ? (currentSession?.updatedAt ?? Date.now()) : Date.now(),
          blockedByLimit ? (currentSession?.invalidAttempts ?? 0) : transition.invalidAttempts,
        );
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
              sessionState,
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

  processHumanReply(echo: HumanReplyEcho, log = this.logger): Promise<void> {
    return this.queue.run(async () => {
      if (this.repository.hasProcessed(echo.id)) {
        log?.info({ event: 'human_echo_result', result: 'duplicada' }, 'Eco já processado');
        return;
      }
      try {
        await this.repository.commit(echo.to, AttendanceState.HUMAN, echo.id);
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
