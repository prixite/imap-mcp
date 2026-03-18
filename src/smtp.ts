import nodemailer from 'nodemailer';
import type { AccountConfig } from './config.js';

export interface SendOptions {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string;
  /** Extra headers to merge in */
  headers?: Record<string, string>;
}

export async function sendEmail(account: AccountConfig, opts: SendOptions): Promise<void> {
  const transporter = nodemailer.createTransport({
    host: account.smtp.host,
    port: account.smtp.port,
    secure: account.smtp.secure,
    auth: account.smtp.auth,
  });

  await transporter.sendMail({
    from: opts.from,
    to: opts.to.join(', '),
    cc: opts.cc?.join(', '),
    bcc: opts.bcc?.join(', '),
    subject: opts.subject,
    text: opts.text,
    inReplyTo: opts.inReplyTo,
    references: opts.references,
    headers: opts.headers,
  });
}

/** Prefix subject with "Re: " if not already present. */
export function reSubject(subject: string): string {
  return /^re:/i.test(subject.trim()) ? subject : `Re: ${subject}`;
}

/** Prefix subject with "Fwd: " if not already present. */
export function fwdSubject(subject: string): string {
  return /^(fwd?:|forward:)/i.test(subject.trim()) ? subject : `Fwd: ${subject}`;
}

/** Build a plain-text quote of the original message for reply/forward. */
export function quoteMessage(from: string, date: string, body: string): string {
  const lines = body.split('\n').map((l) => `> ${l}`);
  return `\n\nOn ${date}, ${from} wrote:\n${lines.join('\n')}`;
}
