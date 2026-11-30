import { DIGITS_ONLY_PATTERN } from '../constants/patterns.js';
import { MILLISECONDS_PER_SECOND } from '../constants/runtime.js';
import { WhatsAppField, WhatsAppMessageType } from '../constants/whatsapp.js';
import type { HumanReplyEcho, InboundMessage } from '../types/whatsapp.js';
import { isRecord } from '../utils/validation.js';

export function webhookFormat(body: unknown): 'growhub' | 'meta' | 'unknown' {
  if (!isRecord(body)) return 'unknown';
  if (Array.isArray(body.entry)) return 'meta';
  return typeof body.event === 'string' && 'phoneNumberId' in body ? 'growhub' : 'unknown';
}

const DELIVERY_STATUSES = new Set(['sent', 'delivered', 'read', 'failed', 'deleted']);

interface DeliveryStatus {
  id: string;
  status: string;
  reportedAt?: number;
  errorCodes: number[];
}

function* metaChangesForNumber(
  body: unknown,
  phoneNumberId: string,
  ...fields: string[]
): Generator<Record<string, unknown>> {
  if (!isRecord(body) || !Array.isArray(body.entry)) return;
  for (const entry of body.entry as unknown[]) {
    if (!isRecord(entry) || !Array.isArray(entry.changes)) continue;
    for (const change of entry.changes as unknown[]) {
      if (
        !isRecord(change) ||
        !fields.some((field) => field === change.field) ||
        !isRecord(change.value)
      )
        continue;

      const { metadata } = change.value;
      if (isRecord(metadata) && metadata.phone_number_id === phoneNumberId) {
        yield change.value;
      }
    }
  }
}

export function extractDeliveryStatuses(body: unknown, phoneNumberId: string): DeliveryStatus[] {
  const result: DeliveryStatus[] = [];
  for (const { statuses } of metaChangesForNumber(body, phoneNumberId, WhatsAppField.MESSAGES)) {
    if (!Array.isArray(statuses)) continue;
    for (const item of statuses as unknown[]) {
      const status = parseDeliveryStatus(item);
      if (status) result.push(status);
    }
  }
  return result;
}

function parseDeliveryStatus(item: unknown): DeliveryStatus | undefined {
  if (
    !isRecord(item) ||
    typeof item.id !== 'string' ||
    item.id.length === 0 ||
    typeof item.status !== 'string' ||
    !DELIVERY_STATUSES.has(item.status)
  ) {
    return undefined;
  }

  const reportedAt = parseTimestamp(item.timestamp);
  const errorCodes = Array.isArray(item.errors)
    ? item.errors.flatMap((error: unknown) =>
        isRecord(error) && typeof error.code === 'number' && Number.isSafeInteger(error.code)
          ? [error.code]
          : [],
      )
    : [];
  return {
    id: item.id,
    status: item.status,
    ...(reportedAt === undefined ? {} : { reportedAt }),
    errorCodes,
  };
}

export function extractMessages(body: unknown, phoneNumberId: string): InboundMessage[] {
  const growhubMessage = extractGrowhubMessage(body, phoneNumberId);
  if (growhubMessage) return [growhubMessage];

  const result: InboundMessage[] = [];
  for (const { messages } of metaChangesForNumber(body, phoneNumberId, WhatsAppField.MESSAGES)) {
    if (!Array.isArray(messages)) continue;
    for (const message of messages as unknown[]) {
      if (!isRecord(message) || !isValidEnvelope(message)) continue;
      if (message.type === WhatsAppMessageType.REACTION) continue;
      const sentAt = parseTimestamp(message.timestamp);
      result.push({
        from: message.from,
        id: message.id,
        ...(sentAt === undefined ? {} : { sentAt }),
        content: messageContent(message),
      });
    }
  }
  return result;
}

function isGrowhubEchoEvent(event: string): boolean {
  const normalized = event.toLowerCase();
  return (
    normalized.includes('echo') ||
    normalized.includes('outbound') ||
    normalized === 'message.sent' ||
    normalized === 'message:sent'
  );
}

function extractGrowhubMessage(body: unknown, phoneNumberId: string): InboundMessage | undefined {
  if (
    !isRecord(body) ||
    typeof body.event !== 'string' ||
    isGrowhubEchoEvent(body.event) ||
    body.phoneNumberId !== phoneNumberId ||
    typeof body.from !== 'string' ||
    !DIGITS_ONLY_PATTERN.test(body.from) ||
    typeof body.messageId !== 'string' ||
    body.messageId.length === 0 ||
    typeof body.type !== 'string' ||
    typeof body.content !== 'string' ||
    body.content.trim().length === 0
  ) {
    return undefined;
  }

  const sentAt = parseTimestamp(body.timestamp);
  return {
    from: body.from,
    id: body.messageId,
    ...(sentAt === undefined ? {} : { sentAt }),
    content: { type: 'text', text: body.content.trim() },
  };
}

function parseTimestamp(value: unknown): number | undefined {
  let timestamp: number;
  if (typeof value === 'number' || (typeof value === 'string' && DIGITS_ONLY_PATTERN.test(value))) {
    timestamp = Number(value);
    if (timestamp < 100_000_000_000) timestamp *= MILLISECONDS_PER_SECOND;
  } else if (
    typeof value === 'string' &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)
  ) {
    timestamp = Date.parse(value);
  } else {
    return undefined;
  }
  return Number.isSafeInteger(timestamp) && timestamp > 0 ? timestamp : undefined;
}

export function extractHumanReplyEchoes(body: unknown, phoneNumberId: string): HumanReplyEcho[] {
  const growhubEcho = extractGrowhubEcho(body, phoneNumberId);
  if (growhubEcho) return [growhubEcho];
  const echoes: HumanReplyEcho[] = [];
  for (const value of metaChangesForNumber(
    body,
    phoneNumberId,
    WhatsAppField.SMB_MESSAGE_ECHOES,
    WhatsAppField.MESSAGE_ECHOES,
  )) {
    const rawMessages = Array.isArray(value.message_echoes)
      ? value.message_echoes
      : Array.isArray(value.messages)
        ? value.messages
        : [];

    for (const message of rawMessages as unknown[]) {
      if (!isRecord(message)) continue;
      const recipient = extractRecipientPhone(message, value);
      if (recipient && typeof message.id === 'string' && message.id.length > 0) {
        echoes.push({ to: recipient, id: message.id });
      }
    }
  }
  return echoes;
}

function extractRecipientPhone(
  message: Record<string, unknown>,
  value: Record<string, unknown>,
): string | undefined {
  const contact = Array.isArray(value.contacts) ? value.contacts[0] : undefined;
  return (
    normalizeRecipientPhone(message.to) ??
    normalizeRecipientPhone(message.recipient_id) ??
    normalizeRecipientPhone(isRecord(contact) ? contact.wa_id : undefined)
  );
}

function normalizeRecipientPhone(phone: unknown): string | undefined {
  if (typeof phone !== 'string') return undefined;
  const normalized = phone.replace(/^\+/, '').trim();
  return DIGITS_ONLY_PATTERN.test(normalized) ? normalized : undefined;
}

function extractGrowhubEcho(body: unknown, phoneNumberId: string): HumanReplyEcho | undefined {
  if (
    !isRecord(body) ||
    typeof body.event !== 'string' ||
    !isGrowhubEchoEvent(body.event) ||
    body.phoneNumberId !== phoneNumberId ||
    typeof body.messageId !== 'string' ||
    body.messageId.length === 0
  ) {
    return undefined;
  }
  const rawTo =
    typeof body.to === 'string'
      ? body.to
      : typeof body.recipient === 'string'
        ? body.recipient
        : body.from;
  const to = normalizeRecipientPhone(rawTo);
  return to === undefined ? undefined : { to, id: body.messageId };
}

function isValidEnvelope(
  message: Record<string, unknown>,
): message is Record<string, unknown> & { from: string; id: string; type: string } {
  return (
    typeof message.from === 'string' &&
    DIGITS_ONLY_PATTERN.test(message.from) &&
    typeof message.id === 'string' &&
    message.id.length > 0 &&
    typeof message.type === 'string'
  );
}

function messageContent(
  message: Record<string, unknown> & { type: string },
): InboundMessage['content'] {
  if (
    message.type === WhatsAppMessageType.TEXT &&
    isRecord(message.text) &&
    typeof message.text.body === 'string'
  ) {
    return { type: 'text', text: message.text.body.trim() };
  }

  if (message.type === WhatsAppMessageType.INTERACTIVE && isRecord(message.interactive)) {
    const id = selectedReply(message.interactive);
    if (id) return { type: 'selection', id };
  }

  return { type: 'unsupported', messageType: message.type };
}

function selectedReply(interactive: Record<string, unknown>): string | undefined {
  const { type } = interactive;
  if (type !== 'list_reply' && type !== 'button_reply') return undefined;
  const reply = interactive[type];
  return isRecord(reply) && typeof reply.id === 'string' ? reply.id : undefined;
}
