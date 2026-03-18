import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { simpleParser } from 'mailparser';
import { loadConfig, getAccount } from '../config.js';
import { withImap, formatAddresses } from '../imap.js';
import { sendEmail, reSubject, fwdSubject, quoteMessage } from '../smtp.js';

function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Zod schema fragment reused across tools: optional account selector. */
const accountParam = z
  .string()
  .optional()
  .describe('Account name or email address. Defaults to the first configured account.');

export function registerEmailTools(server: McpServer): void {
  // ─── List Accounts ────────────────────────────────────────────────────────
  server.registerTool(
    'imap_list_accounts',
    {
      title: 'List IMAP Accounts',
      description: 'List all email accounts configured in the IMAP MCP server.',
      inputSchema: {},
    },
    async () => {
      try {
        const config = loadConfig();
        const accounts = config.accounts.map((a) => ({ name: a.name, email: a.email }));
        return { content: [{ type: 'text' as const, text: JSON.stringify(accounts, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── List Folders ─────────────────────────────────────────────────────────
  server.registerTool(
    'imap_list_folders',
    {
      title: 'List IMAP Folders',
      description: 'List all mail folders/mailboxes for an account.',
      inputSchema: {
        account: accountParam,
      },
    },
    async ({ account: acctId }) => {
      try {
        const account = getAccount(acctId);
        const folders = await withImap(account, async (client) => {
          const list = await client.list();
          return list.map((f) => ({
            path: f.path,
            name: f.name,
            specialUse: f.specialUse ?? null,
          }));
        });
        return { content: [{ type: 'text' as const, text: JSON.stringify(folders, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── List Messages ────────────────────────────────────────────────────────
  server.registerTool(
    'imap_list_messages',
    {
      title: 'List IMAP Messages',
      description:
        'List recent messages in an IMAP folder. Returns messages newest-first with UID, subject, sender, date, and read status.',
      inputSchema: {
        account: accountParam,
        folder: z.string().optional().default('INBOX').describe('Folder path (default: INBOX)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .default(20)
          .describe('Max messages to return (default 20)'),
        unread_only: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, return only unread messages'),
      },
    },
    async ({ account: acctId, folder, limit, unread_only }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';
        const limitNum = limit ?? 20;
        const unreadOnly = unread_only ?? false;

        const result = await withImap(account, async (client) => {
          const mailbox = await client.mailboxOpen(folderPath);
          if (mailbox.exists === 0) return { messages: [], total: 0 };

          let seqRange: string;
          let totalUnread: number | undefined;
          if (unreadOnly) {
            const rawUids = await client.search({ seen: false }, { uid: true });
            const uids = Array.isArray(rawUids) ? (rawUids as number[]) : [];
            if (uids.length === 0) return { messages: [], total: 0 };
            totalUnread = uids.length;
            const recent = uids.slice(-limitNum);
            seqRange = recent.join(',');
          } else {
            const start = Math.max(1, mailbox.exists - limitNum + 1);
            seqRange = `${start}:*`;
          }

          const msgs: object[] = [];
          const fetchOptions = unreadOnly ? { uid: true } : {};
          for await (const msg of client.fetch(
            seqRange,
            { uid: true, envelope: true, flags: true, size: true, internalDate: true },
            fetchOptions
          )) {
            const env = msg.envelope;
            msgs.push({
              uid: msg.uid,
              subject: env?.subject ?? '(no subject)',
              from: formatAddresses(env?.from),
              to: formatAddresses(env?.to),
              date: (msg.internalDate instanceof Date ? msg.internalDate : env?.date instanceof Date ? env.date : null)?.toISOString() ?? '',
              size: msg.size ?? 0,
              read: msg.flags?.has('\\Seen') ?? false,
              flagged: msg.flags?.has('\\Flagged') ?? false,
            });
          }

          return { messages: msgs.reverse(), total: totalUnread };
        });

        if (result.messages.length === 0) {
          return {
            content: [{ type: 'text' as const, text: `No messages found in ${folderPath}.` }],
          };
        }
        const output = result.total !== undefined
          ? { total_unread: result.total, returned: result.messages.length, messages: result.messages }
          : result.messages;
        return { content: [{ type: 'text' as const, text: JSON.stringify(output, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Read Message ─────────────────────────────────────────────────────────
  server.registerTool(
    'imap_read_message',
    {
      title: 'Read IMAP Message',
      description: 'Fetch the full content of a message by its UID, including the body.',
      inputSchema: {
        account: accountParam,
        folder: z.string().optional().default('INBOX').describe('Folder containing the message'),
        uid: z.number().int().positive().describe('Message UID (from imap_list_messages)'),
      },
    },
    async ({ account: acctId, folder, uid }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';

        const result = await withImap(account, async (client) => {
          await client.mailboxOpen(folderPath);
          const msg = await client.fetchOne(
            String(uid),
            { uid: true, envelope: true, flags: true, size: true, source: true },
            { uid: true }
          );
          if (!msg) throw new Error(`Message UID ${uid} not found in ${folderPath}`);
          if (!msg.source) throw new Error(`No source data for message UID ${uid}`);

          const parsed = await simpleParser(msg.source, {});
          const env = msg.envelope;

          return {
            uid: msg.uid,
            subject: env?.subject ?? parsed.subject ?? '(no subject)',
            from: formatAddresses(env?.from) || (Array.isArray(parsed.from) ? '' : parsed.from?.text) || '',
            to: formatAddresses(env?.to) || (Array.isArray(parsed.to) ? '' : parsed.to?.text) || '',
            cc: formatAddresses(env?.cc) || (Array.isArray(parsed.cc) ? '' : parsed.cc?.text) || '',
            date: (env?.date instanceof Date ? env.date : parsed.date)?.toISOString() ?? '',
            messageId: env?.messageId ?? parsed.messageId ?? '',
            read: msg.flags?.has('\\Seen') ?? false,
            flagged: msg.flags?.has('\\Flagged') ?? false,
            size: msg.size ?? 0,
            body: parsed.text ?? '',
            html: parsed.html || '',
            attachments: (parsed.attachments ?? []).map((a: { filename?: string; contentType: string; size: number }) => ({
              filename: a.filename ?? '(unnamed)',
              contentType: a.contentType,
              size: a.size,
            })),
          };
        });

        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Search Messages ──────────────────────────────────────────────────────
  server.registerTool(
    'imap_search_messages',
    {
      title: 'Search IMAP Messages',
      description: 'Search for messages matching a keyword. Searches subject and body text. Use offset to paginate through results (newest first).',
      inputSchema: {
        account: accountParam,
        query: z.string().describe('Search keyword or phrase'),
        folder: z.string().optional().default('INBOX').describe('Folder to search (default: INBOX)'),
        count: z
          .number()
          .int()
          .min(1)
          .max(500)
          .optional()
          .default(20)
          .describe('Number of results to return (default 20, max 500)'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .default(0)
          .describe('Number of results to skip from the most recent (default 0). Use for pagination.'),
      },
    },
    async ({ account: acctId, query, folder, count, offset }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';
        const limitNum = count ?? 20;
        const offsetNum = offset ?? 0;

        const messages = await withImap(account, async (client) => {
          await client.mailboxOpen(folderPath);
          const rawUids = await client.search({ text: query }, { uid: true });
          const uids = Array.isArray(rawUids) ? (rawUids as number[]) : [];
          if (uids.length === 0) return { msgs: [], total: 0 };

          // Paginate: newest first, apply offset then count
          const end = uids.length - offsetNum;
          const start = Math.max(0, end - limitNum);
          const recent = uids.slice(start, end > 0 ? end : 0);
          if (recent.length === 0) return { msgs: [], total: uids.length };
          const uidRange = recent.join(',');

          const msgs: object[] = [];
          for await (const msg of client.fetch(
            uidRange,
            { uid: true, envelope: true, flags: true, size: true, internalDate: true },
            { uid: true }
          )) {
            const env = msg.envelope;
            msgs.push({
              uid: msg.uid,
              subject: env?.subject ?? '(no subject)',
              from: formatAddresses(env?.from),
              to: formatAddresses(env?.to),
              date: (msg.internalDate instanceof Date ? msg.internalDate : env?.date instanceof Date ? env.date : null)?.toISOString() ?? '',
              size: msg.size ?? 0,
              read: msg.flags?.has('\\Seen') ?? false,
              flagged: msg.flags?.has('\\Flagged') ?? false,
            });
          }

          return { msgs: msgs.reverse(), total: uids.length };
        });

        if (!messages || messages.msgs.length === 0) {
          return {
            content: [{ type: 'text' as const, text: `No messages found matching "${query}" in ${folderPath}.` }],
          };
        }
        const { msgs, total } = messages;
        const result = { total, offset: offsetNum, count: msgs.length, messages: msgs };
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Mark Read ────────────────────────────────────────────────────────────
  server.registerTool(
    'imap_mark_read',
    {
      title: 'Mark Message Read/Unread',
      description: 'Mark a message as read or unread by UID.',
      inputSchema: {
        account: accountParam,
        folder: z.string().optional().default('INBOX').describe('Folder containing the message'),
        uid: z.number().int().positive().describe('Message UID'),
        read: z.boolean().optional().default(true).describe('true = mark read, false = mark unread'),
      },
    },
    async ({ account: acctId, folder, uid, read }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';
        const markRead = read ?? true;

        await withImap(account, async (client) => {
          await client.mailboxOpen(folderPath, { readOnly: false });
          if (markRead) {
            await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
          } else {
            await client.messageFlagsRemove(String(uid), ['\\Seen'], { uid: true });
          }
        });

        return {
          content: [
            {
              type: 'text' as const,
              text: `Message UID ${uid} marked as ${markRead ? 'read' : 'unread'}.`,
            },
          ],
        };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Mark Read Bulk ───────────────────────────────────────────────────────
  server.registerTool(
    'imap_mark_read_bulk',
    {
      title: 'Mark Messages Read/Unread (Bulk)',
      description: 'Mark multiple messages as read or unread in a single operation.',
      inputSchema: {
        account: accountParam,
        folder: z.string().optional().default('INBOX').describe('Folder containing the messages'),
        uids: z.array(z.number().int().positive()).min(1).describe('Array of message UIDs'),
        read: z.boolean().optional().default(true).describe('true = mark read, false = mark unread'),
      },
    },
    async ({ account: acctId, folder, uids, read }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';
        const markRead = read ?? true;
        const uidRange = uids.join(',');

        await withImap(account, async (client) => {
          await client.mailboxOpen(folderPath, { readOnly: false });
          if (markRead) {
            await client.messageFlagsAdd(uidRange, ['\\Seen'], { uid: true });
          } else {
            await client.messageFlagsRemove(uidRange, ['\\Seen'], { uid: true });
          }
        });

        return {
          content: [
            {
              type: 'text' as const,
              text: `${uids.length} messages marked as ${markRead ? 'read' : 'unread'}.`,
            },
          ],
        };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Delete Messages Bulk ─────────────────────────────────────────────────
  server.registerTool(
    'imap_delete_messages',
    {
      title: 'Delete IMAP Messages (Bulk)',
      description: 'Delete multiple messages by UID in a single operation.',
      inputSchema: {
        account: accountParam,
        folder: z.string().optional().default('INBOX').describe('Folder containing the messages'),
        uids: z.array(z.number().int().positive()).min(1).describe('Array of message UIDs'),
        trash_folder: z
          .string()
          .optional()
          .describe('Trash folder path (e.g. "Trash" or "[Gmail]/Trash"). If omitted, expunges immediately.'),
      },
    },
    async ({ account: acctId, folder, uids, trash_folder }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';
        const uidRange = uids.join(',');

        await withImap(account, async (client) => {
          await client.mailboxOpen(folderPath, { readOnly: false });
          if (trash_folder) {
            await client.messageMove(uidRange, trash_folder, { uid: true });
          } else {
            await client.messageDelete(uidRange, { uid: true });
          }
        });

        return {
          content: [
            {
              type: 'text' as const,
              text: `${uids.length} messages deleted${trash_folder ? ` (moved to ${trash_folder})` : ''}.`,
            },
          ],
        };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Move Message ─────────────────────────────────────────────────────────
  server.registerTool(
    'imap_move_message',
    {
      title: 'Move IMAP Message',
      description: 'Move a message to another folder.',
      inputSchema: {
        account: accountParam,
        folder: z.string().describe('Source folder path'),
        uid: z.number().int().positive().describe('Message UID'),
        destination: z.string().describe('Destination folder path'),
      },
    },
    async ({ account: acctId, folder, uid, destination }) => {
      try {
        const account = getAccount(acctId);

        await withImap(account, async (client) => {
          await client.mailboxOpen(folder, { readOnly: false });
          await client.messageMove(String(uid), destination, { uid: true });
        });

        return {
          content: [
            {
              type: 'text' as const,
              text: `Message UID ${uid} moved from "${folder}" to "${destination}".`,
            },
          ],
        };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Delete Message ───────────────────────────────────────────────────────
  server.registerTool(
    'imap_delete_message',
    {
      title: 'Delete IMAP Message',
      description:
        'Delete a message by UID. Moves it to Trash if the server supports IMAP MOVE, otherwise marks it as deleted and expunges.',
      inputSchema: {
        account: accountParam,
        folder: z.string().optional().default('INBOX').describe('Folder containing the message'),
        uid: z.number().int().positive().describe('Message UID'),
        trash_folder: z
          .string()
          .optional()
          .describe('Trash folder path (e.g. "Trash" or "[Gmail]/Trash"). If omitted, expunges immediately.'),
      },
    },
    async ({ account: acctId, folder, uid, trash_folder }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';

        await withImap(account, async (client) => {
          await client.mailboxOpen(folderPath, { readOnly: false });
          if (trash_folder) {
            await client.messageMove(String(uid), trash_folder, { uid: true });
          } else {
            await client.messageDelete(String(uid), { uid: true });
          }
        });

        return {
          content: [
            {
              type: 'text' as const,
              text: `Message UID ${uid} deleted${trash_folder ? ` (moved to ${trash_folder})` : ''}.`,
            },
          ],
        };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Send Email ───────────────────────────────────────────────────────────
  server.registerTool(
    'imap_send_email',
    {
      title: 'Send Email via SMTP',
      description: 'Compose and send a new email via SMTP.',
      inputSchema: {
        account: accountParam,
        to: z.array(z.string()).min(1).describe('Recipient email addresses'),
        subject: z.string().describe('Email subject'),
        body: z.string().describe('Plain-text email body'),
        cc: z.array(z.string()).optional().describe('CC recipients'),
        bcc: z.array(z.string()).optional().describe('BCC recipients'),
      },
    },
    async ({ account: acctId, to, subject, body, cc, bcc }) => {
      try {
        const account = getAccount(acctId);
        await sendEmail(account, {
          from: account.email,
          to,
          subject,
          text: body,
          cc,
          bcc,
        });
        return {
          content: [{ type: 'text' as const, text: `Email sent to ${to.join(', ')}.` }],
        };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Reply ────────────────────────────────────────────────────────────────
  server.registerTool(
    'imap_reply',
    {
      title: 'Reply to Email',
      description: 'Reply to a message by UID. Fetches the original to set proper reply headers.',
      inputSchema: {
        account: accountParam,
        folder: z.string().optional().default('INBOX').describe('Folder containing the original message'),
        uid: z.number().int().positive().describe('UID of the message to reply to'),
        body: z.string().describe('Your reply text'),
        reply_all: z
          .boolean()
          .optional()
          .default(false)
          .describe('If true, reply to all recipients'),
      },
    },
    async ({ account: acctId, folder, uid, body, reply_all }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';
        const replyAll = reply_all ?? false;

        // Fetch original message
        const original = await withImap(account, async (client) => {
          await client.mailboxOpen(folderPath);
          const msg = await client.fetchOne(
            String(uid),
            { uid: true, envelope: true, source: true },
            { uid: true }
          );
          if (!msg) throw new Error(`Message UID ${uid} not found in ${folderPath}`);
          if (!msg.source) throw new Error(`No source data for message UID ${uid}`);
          const parsed = await simpleParser(msg.source, {});
          return { envelope: msg.envelope, parsed };
        });

        const env = original.envelope;
        const parsed = original.parsed;

        const subject = reSubject(env?.subject ?? parsed.subject ?? '');
        const messageId = env?.messageId ?? parsed.messageId ?? '';
        const references = parsed.references
          ? (Array.isArray(parsed.references)
              ? parsed.references.join(' ')
              : parsed.references) +
            ` ${messageId}`
          : messageId;

        // Reply-to: original sender
        const replyToAddr = formatAddresses(env?.replyTo) || formatAddresses(env?.from) || parsed.from?.text || '';
        const toList = [replyToAddr].filter(Boolean);

        // Reply-all: also include original To/Cc (minus our own address)
        let ccList: string[] = [];
        if (replyAll) {
          const allRecipients = [
            formatAddresses(env?.to),
            formatAddresses(env?.cc),
          ]
            .filter(Boolean)
            .join(', ');
          ccList = allRecipients
            .split(',')
            .map((a) => a.trim())
            .filter((a) => a && !a.includes(account.email));
        }

        const originalDate = (env?.date ?? parsed.date)?.toISOString() ?? '';
        const originalFrom = formatAddresses(env?.from) || parsed.from?.text || '';
        const originalBody = parsed.text ?? '';
        const quotedBody = body + quoteMessage(originalFrom, originalDate, originalBody);

        await sendEmail(account, {
          from: account.email,
          to: toList,
          cc: ccList.length > 0 ? ccList : undefined,
          subject,
          text: quotedBody,
          inReplyTo: messageId,
          references,
        });

        return {
          content: [{ type: 'text' as const, text: `Reply sent to ${toList.join(', ')}.` }],
        };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );

  // ─── Forward ──────────────────────────────────────────────────────────────
  server.registerTool(
    'imap_forward',
    {
      title: 'Forward Email',
      description: 'Forward a message to new recipients.',
      inputSchema: {
        account: accountParam,
        folder: z.string().optional().default('INBOX').describe('Folder containing the message'),
        uid: z.number().int().positive().describe('UID of the message to forward'),
        to: z.array(z.string()).min(1).describe('Recipients to forward to'),
        note: z.string().optional().describe('Optional introductory text before the forwarded message'),
      },
    },
    async ({ account: acctId, folder, uid, to, note }) => {
      try {
        const account = getAccount(acctId);
        const folderPath = folder ?? 'INBOX';

        const original = await withImap(account, async (client) => {
          await client.mailboxOpen(folderPath);
          const msg = await client.fetchOne(
            String(uid),
            { uid: true, envelope: true, source: true },
            { uid: true }
          );
          if (!msg) throw new Error(`Message UID ${uid} not found in ${folderPath}`);
          if (!msg.source) throw new Error(`No source data for message UID ${uid}`);
          const parsed = await simpleParser(msg.source, {});
          return { envelope: msg.envelope, parsed };
        });

        const env = original.envelope;
        const parsed = original.parsed;

        const subject = fwdSubject(env?.subject ?? parsed.subject ?? '');
        const originalDate = (env?.date ?? parsed.date)?.toISOString() ?? '';
        const originalFrom = formatAddresses(env?.from) || parsed.from?.text || '';
        const originalBody = parsed.text ?? '';

        const forwardedText =
          (note ? note + '\n' : '') +
          quoteMessage(originalFrom, originalDate, originalBody);

        await sendEmail(account, {
          from: account.email,
          to,
          subject,
          text: forwardedText,
        });

        return {
          content: [{ type: 'text' as const, text: `Message forwarded to ${to.join(', ')}.` }],
        };
      } catch (err) {
        return { content: [{ type: 'text' as const, text: `Error: ${formatError(err)}` }], isError: true };
      }
    }
  );
}
