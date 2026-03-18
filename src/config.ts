import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';

export interface ImapAuth {
  user: string;
  pass: string;
}

export interface ImapServerConfig {
  host: string;
  port: number;
  /** Use TLS from the start (port 993). For STARTTLS use false + port 587/143. */
  secure: boolean;
  auth: ImapAuth;
}

export interface SmtpServerConfig {
  host: string;
  port: number;
  /** Use TLS from the start (port 465). For STARTTLS use false + port 587. */
  secure: boolean;
  auth: ImapAuth;
}

export interface AccountConfig {
  /** Human-readable label, e.g. "Work" or "Personal" */
  name: string;
  /** From address used when sending */
  email: string;
  imap: ImapServerConfig;
  smtp: SmtpServerConfig;
}

export interface Config {
  accounts: AccountConfig[];
}

let _config: Config | null = null;

export function loadConfig(): Config {
  if (_config) return _config;

  const configPath = process.env.IMAP_MCP_CONFIG ?? join(homedir(), '.imap-mcp.json');
  try {
    const raw = readFileSync(configPath, 'utf8');
    _config = JSON.parse(raw) as Config;
    if (!Array.isArray(_config.accounts) || _config.accounts.length === 0) {
      throw new Error('Config must have at least one account in the "accounts" array.');
    }
    return _config;
  } catch (err) {
    throw new Error(
      `Failed to load IMAP config from ${configPath}: ${err instanceof Error ? err.message : String(err)}\n` +
        `Create ${configPath} with your account configuration (see accounts.example.json).`
    );
  }
}

export function getAccount(nameOrEmail?: string): AccountConfig {
  const config = loadConfig();
  if (!nameOrEmail) return config.accounts[0];
  const account = config.accounts.find(
    (a) => a.name === nameOrEmail || a.email === nameOrEmail
  );
  if (!account) {
    const names = config.accounts.map((a) => `${a.name} (${a.email})`).join(', ');
    throw new Error(`Account "${nameOrEmail}" not found. Available: ${names}`);
  }
  return account;
}
