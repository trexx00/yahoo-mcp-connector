// Reads your Yahoo settings from environment variables.
// Locally they come from the .env file; later, on AWS, they come from
// SSM Parameter Store. The code never contains the values themselves.
import "dotenv/config";

/** Settings shared by every account. */
export interface MailSettings {
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  /** Most emails the server will send in one day, across all accounts (server-enforced). */
  maxSendsPerDay: number;
  /** Save a copy of each sent email in the Sent folder. */
  saveSentCopy: boolean;
  /** How long a preview code stays valid. */
  confirmTtlMinutes: number;
}

/** One Yahoo login. */
export interface YahooAccount {
  /** Short name used in the tools, e.g. "personal" or "work". */
  name: string;
  email: string;
  appPassword: string;
}

/** Everything the server knows: shared settings plus every account. The first account is the default. */
export interface ServerConfig extends MailSettings {
  accounts: YahooAccount[];
}

/** The settings for one account, which is what the mail code (IMAP, SMTP) works with. */
export interface YahooConfig extends MailSettings {
  account: string;
  email: string;
  appPassword: string;
}

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a whole number`);
  return n;
}

const NAME_RULE = /^[a-z][a-z0-9-]{0,19}$/;

/**
 * The account names and addresses, without passwords.
 *
 * YAHOO_ACCOUNTS lists them as name=address pairs separated by commas, e.g.
 *   YAHOO_ACCOUNTS=personal=me@yahoo.com,work=me.work@yahoo.com
 * The first one is the default. Without YAHOO_ACCOUNTS there is one account,
 * named "main", with the address in YAHOO_EMAIL (how Steps 2 to 5 worked).
 */
export function accountList(): { name: string; email: string }[] {
  const list = process.env.YAHOO_ACCOUNTS?.trim();
  if (!list) {
    const email = process.env.YAHOO_EMAIL?.trim();
    if (!email) {
      throw new Error("Missing YAHOO_ACCOUNTS (or YAHOO_EMAIL). Copy .env.example to .env and fill it in.");
    }
    return [{ name: "main", email }];
  }
  const accounts = list.split(",").map((pair) => {
    const [name, email, ...rest] = pair.split("=").map((x) => x.trim());
    if (!name || !email || rest.length || !email.includes("@")) {
      throw new Error(`YAHOO_ACCOUNTS: "${pair.trim()}" should look like name=address@yahoo.com`);
    }
    if (!NAME_RULE.test(name)) {
      throw new Error(`YAHOO_ACCOUNTS: the name "${name}" must be lowercase letters, digits or -, starting with a letter (20 at most)`);
    }
    return { name, email };
  });
  const names = accounts.map((a) => a.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) throw new Error(`YAHOO_ACCOUNTS: the name "${dup}" is used twice`);
  return accounts;
}

/** The environment variable holding an account's app password, e.g. YAHOO_APP_PASSWORD_WORK. */
export function passwordVar(name: string): string {
  return `YAHOO_APP_PASSWORD_${name.toUpperCase().replace(/-/g, "_")}`;
}

export function loadConfig(): ServerConfig {
  const accounts = accountList().map(({ name, email }, i) => {
    // The default (first) account may also use the plain YAHOO_APP_PASSWORD,
    // so a .env from before multiple accounts keeps working.
    const raw = process.env[passwordVar(name)] ?? (i === 0 ? process.env.YAHOO_APP_PASSWORD : undefined);
    // Yahoo shows app passwords with spaces for readability; IMAP wants them without.
    const appPassword = raw?.replace(/\s+/g, "");
    if (!appPassword) {
      throw new Error(`Missing the app password for the "${name}" account (${passwordVar(name)}).`);
    }
    return { name, email, appPassword };
  });

  return {
    accounts,
    imapHost: "imap.mail.yahoo.com",
    imapPort: 993, // IMAP over TLS (encrypted from the first byte)
    smtpHost: "smtp.mail.yahoo.com",
    smtpPort: 465, // SMTP over TLS (encrypted from the first byte)
    maxSendsPerDay: intFromEnv("MAX_SENDS_PER_DAY", 20),
    saveSentCopy: (process.env.SAVE_SENT_COPY ?? "true").trim().toLowerCase() !== "false",
    confirmTtlMinutes: intFromEnv("CONFIRM_TTL_MINUTES", 10),
  };
}

/** The settings for one account by name; no name means the default (first) account. */
export function forAccount(config: ServerConfig, name?: string): YahooConfig {
  const account = name ? config.accounts.find((a) => a.name === name) : config.accounts[0];
  if (!account) {
    const known = config.accounts.map((a) => a.name).join(", ");
    throw new Error(`No account named "${name}". The accounts are: ${known}.`);
  }
  const { accounts: _all, ...shared } = config;
  return { ...shared, account: account.name, email: account.email, appPassword: account.appPassword };
}
