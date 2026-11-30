import { AttendanceState } from '../domain/attendance/types.js';
import type { AttendanceConfig } from '../domain/attendance/types.js';
import { transitionAttendance } from '../flows/cia/attendance-machine.js';
import type { SessionRepository } from '../repositories/session-repository.js';
import type { HumanReplyEcho, InboundMessage, TextSender } from '../types/whatsapp.js';
import { SerialQueue } from '../utils/serial-queue.js';
import { combineOutboundMessages } from '../utils/outbound-message.js';
import type { FastifyBaseLogger } from 'fastify';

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

  process(message: InboundMessage, receivedAt = Date.now()): Promise<void> {
    return this.queue.run(async () => {
      if (this.repository.hasProcessed(message.id)) {
        this.logProcessed(message, 'duplicada');
        return;
      }

      const sentAt =
        message.sentAt !== undefined && message.sentAt <= receivedAt
          ? message.sentAt
          : await this.repository.rememberFirstReceipt(message.id, receivedAt);
      const deadline = sentAt + this.limits.replyWindowMs;
      if (Date.now() >= deadline) {
        this.logProcessed(message, 'expirada');
        return;
      }

      const currentSession = this.repository.get(message.from);
      const transition = transitionAttendance(currentSession, message.content, this.config);
      let blockedByLimit = false;
      for (const outbound of combineOutboundMessages(transition.messages)) {
        const limit = await this.repository.reserveOutbound(message.from);
        blockedByLimit = limit !== 'ok';
        if (limit === 'monthly' || limit === 'short-silent') break;

        if (Date.now() >= deadline) {
          this.logProcessed(message, 'expirada');
          return;
        }
        const response =
          limit === 'short'
            ? { type: 'text' as const, body: this.limits.shortLimitMessage }
            : outbound;
        await this.sender.send(message.from, response, deadline);
        if (blockedByLimit) break;
      }
      await this.repository.commit(
        message.from,
        blockedByLimit ? (currentSession?.state ?? AttendanceState.MENU) : transition.state,
        message.id,
        blockedByLimit ? (currentSession?.updatedAt ?? Date.now()) : Date.now(),
        blockedByLimit ? (currentSession?.invalidAttempts ?? 0) : transition.invalidAttempts,
      );
      this.logProcessed(message, blockedByLimit ? 'limitada' : 'processada');
    });
  }

  private logProcessed(message: InboundMessage, result: string): void {
    this.logger?.info(
      {
        result,
        contentType: message.content.type,
        sessionState: this.repository.get(message.from)?.state ?? 'MENU',
        ...this.repository.getOperationalStats(),
      },
      'Mensagem recebida processada',
    );
  }

  processHumanReply(echo: HumanReplyEcho): Promise<void> {
    return this.queue.run(async () => {
      if (this.repository.hasProcessed(echo.id)) return;
      await this.repository.commit(echo.to, AttendanceState.HUMAN, echo.id);
      this.logger?.info(
        {
          result: 'humano_echo',
          sessionState: AttendanceState.HUMAN,
          ...this.repository.getOperationalStats(),
        },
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
