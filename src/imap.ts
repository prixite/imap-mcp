import { ImapFlow } from 'imapflow';
import type { AccountConfig } from './config.js';

/** Run `fn` with a connected ImapFlow client, then log out. */
export async function withImap<T>(
  account: AccountConfig,
  fn: (client: ImapFlow) => Promise<T>
): Promise<T> {
  const client = new ImapFlow({
    host: account.imap.host,
    port: account.imap.port,
    secure: account.imap.secure,
    auth: account.imap.auth,
    logger: false,
  });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.logout().catch(() => {});
  }
}

/** Escape a string for safe use as an IMAP search term. */
export function escapeSearchTerm(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export interface MessageSummary {
  uid: number;
  subject: string;
  from: string;
  to: string;
  date: string;
  size: number;
  read: boolean;
  flagged: boolean;
  hasAttachment: boolean;
}

export interface MessageDetail extends MessageSummary {
  cc: string;
  messageId: string;
  body: string;
  html: string;
}

/** Format an address list from imapflow envelope (array of {name, address}). */
export function formatAddresses(
  addrs: Array<{ name?: string; address?: string }> | null | undefined
): string {
  if (!addrs || addrs.length === 0) return '';
  return addrs
    .map((a) => (a.name ? `${a.name} <${a.address}>` : (a.address ?? '')))
    .filter(Boolean)
    .join(', ');
}
