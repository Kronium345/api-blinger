import { createTransport } from 'nodemailer';
import type { Logger } from '../logger.js';

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

/** Outgoing email. Only sign-in codes today; never marketing. */
export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

/**
 * Gmail through nodemailer, the same setup as api-oq-agile-athletes: `service: 'gmail'` with the
 * account address and a Google app password (needs 2-Step Verification on that account).
 */
export function createGmailMailer(options: {
  from: string;
  user: string;
  appPassword: string;
  logger: Logger;
}): Mailer {
  const transport = createTransport({
    service: 'gmail',
    // Google shows app passwords in groups of four ("abcd efgh ijkl mnop"); the spaces aren't part of it.
    auth: { user: options.user, pass: options.appPassword.replace(/\s+/g, '') },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 15_000,
  });
  return {
    async send(message) {
      const info = await transport.sendMail({ from: options.from, ...message });
      // The message id only: never the address or the body.
      options.logger.info({ messageId: info.messageId }, 'Email sent');
    },
  };
}

/** Development only (refused in production by config): prints the message body to the log. */
export function createLogMailer(logger: Logger): Mailer {
  return {
    send(message) {
      logger.warn({ subject: message.subject, text: message.text }, 'Email not sent (MAIL_TRANSPORT=log)');
      return Promise.resolve();
    },
  };
}

/** Tests: keeps messages in memory. */
export function createMemoryMailer() {
  const sent: MailMessage[] = [];
  const mailer: Mailer = {
    send(message) {
      sent.push(message);
      return Promise.resolve();
    },
  };
  return { mailer, sent };
}
