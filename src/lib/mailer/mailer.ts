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
 * Resend over SMTP through nodemailer (smtp.resend.com:465, TLS, user `resend`, password the API key).
 * Keeping SMTP rather than Resend's SDK means another provider is a config change.
 */
export function createSmtpMailer(options: { from: string; apiKey: string; logger: Logger }): Mailer {
  const transport = createTransport({
    host: 'smtp.resend.com',
    port: 465,
    secure: true,
    auth: { user: 'resend', pass: options.apiKey },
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
