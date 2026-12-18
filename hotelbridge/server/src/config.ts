import 'node:process';

/**
 * Environment configuration. Everything environment-specific lives here; secrets are read
 * from the process environment (or a secrets manager that populates it) and never reach the browser.
 */
export type AppEnv = 'development' | 'test' | 'demo' | 'staging' | 'production';

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export interface Config {
  appEnv: AppEnv;
  isProduction: boolean;
  port: number;
  databaseUrl: string | undefined;
  pgliteDataDir: string | undefined;
  sessionTtlHours: number;
  cookieSecure: boolean;
  publicContactEmail: string | undefined;
  publicContactPhone: string | undefined;
  sandboxSupplierEnabled: boolean;
  supplierTimeoutMs: number;
  offerTtlMinutes: number;
  groupResponseSlaHours: number;
  email: {
    provider: 'disabled' | 'dev_outbox' | 'resend';
    liveSendEnabled: boolean;          // second switch: real email leaves only when this is also true
    resendApiKey: string | undefined;
    messageIdDomain: string;
    inboundWebhookSecret: string | undefined;
    resendWebhookSecret: string | undefined;
    notificationsFrom: string | undefined;   // sender for transactional email, e.g. no-reply@hotelbridge.co
  };
  publicAppUrl: string;                       // used in links inside emails
  cronSecret: string | undefined;
  databaseSsl: 'off' | 'require' | 'no-verify';
  jobsMode: 'interval' | 'external';         // external: background jobs run only via /api/cron (serverless hosts)
  intakeApiToken: string | undefined;
  company: { legalName?: string; address?: string; taxId?: string; bankDetails?: string; billingEmail?: string };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const appEnv = (env.APP_ENV ?? (env.NODE_ENV === 'production' ? 'production' : env.NODE_ENV === 'test' ? 'test' : 'development')) as AppEnv;
  const isProduction = appEnv === 'production';
  if (isProduction && !env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required in production (embedded PGlite is for development only).');
  }
  return {
    appEnv,
    isProduction,
    port: Number(env.PORT ?? 4100),
    databaseUrl: env.DATABASE_URL || undefined,
    pgliteDataDir: env.PGLITE_DATA_DIR || (appEnv === 'test' ? undefined : '.data/pglite'),
    sessionTtlHours: Number(env.SESSION_TTL_HOURS ?? 12),
    cookieSecure: bool(env.COOKIE_SECURE, isProduction),
    publicContactEmail: env.PUBLIC_CONTACT_EMAIL || undefined,
    publicContactPhone: env.PUBLIC_CONTACT_PHONE || undefined,
    // The sandbox supplier fabricates responses for testing. It can never run in production.
    sandboxSupplierEnabled: !isProduction && bool(env.SANDBOX_SUPPLIER_ENABLED, true),
    supplierTimeoutMs: Number(env.SUPPLIER_TIMEOUT_MS ?? 8000),
    offerTtlMinutes: Number(env.OFFER_TTL_MINUTES ?? 30),
    groupResponseSlaHours: Number(env.GROUP_RESPONSE_SLA_HOURS ?? 24),
    email: {
      // Default: a local development outbox outside production, nothing at all in production.
      provider: (env.EMAIL_PROVIDER as Config['email']['provider']) ?? (isProduction ? 'disabled' : 'dev_outbox'),
      liveSendEnabled: bool(env.OUTREACH_LIVE_SEND, false),
      resendApiKey: env.RESEND_API_KEY || undefined,
      messageIdDomain: env.EMAIL_MESSAGE_ID_DOMAIN || 'hotelbridge.co',
      inboundWebhookSecret: env.INBOUND_EMAIL_WEBHOOK_SECRET || undefined,
      resendWebhookSecret: env.RESEND_WEBHOOK_SECRET || undefined,
      notificationsFrom: env.NOTIFICATIONS_FROM || (isProduction ? undefined : 'no-reply@hotelbridge.test'),
    },
    publicAppUrl: (env.PUBLIC_APP_URL || `http://localhost:${env.PORT ?? 4100}`).replace(/\/$/, ''),
    cronSecret: env.CRON_SECRET || undefined,
    databaseSsl: (env.DATABASE_SSL as Config['databaseSsl']) || 'off',
    jobsMode: env.JOBS_MODE === 'external' ? 'external' : 'interval',
    intakeApiToken: env.INTAKE_API_TOKEN || undefined,
    // Legal details printed on commission invoices. Never defaulted: invoices show a warning until they are set.
    company: {
      legalName: env.COMPANY_LEGAL_NAME || undefined, address: env.COMPANY_ADDRESS || undefined, taxId: env.COMPANY_TAX_ID || undefined,
      bankDetails: env.COMPANY_BANK_DETAILS || undefined, billingEmail: env.COMPANY_BILLING_EMAIL || undefined,
    },
  };
}
