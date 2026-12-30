import { readFileSync } from 'node:fs'
import { z } from 'zod'

// Nei file .env e in compose una variabile lasciata vuota equivale a non impostata.
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional())
const flag = z.preprocess((v) => v === 'true' || v === '1', z.boolean())

const schema = z.object({
  NODE_ENV: z.string().default('development'),
  PORT: z.coerce.number().int().default(3000),
  APP_URL: z.url({ protocol: /^https?$/ }),
  TRUST_PROXY: z.coerce.number().int().min(0).default(0),
  DATA_DIR: z.string().default('./data'),
  INBOX_DIR: optional(z.string()),
  SESSION_HOURS: z.coerce.number().positive().default(8),
  PRINTER_URL: z.url({ protocol: /^https?$/ }),
  PRINTER_TLS_INSECURE: flag,
  DEV_LOGIN: flag,
  SAML_ENTRY_POINT: optional(z.url()),
  SAML_ISSUER: optional(z.string()),
  SAML_IDP_ISSUER: optional(z.string()),
  SAML_IDP_CERT: optional(z.string()),
  SAML_IDP_CERT_FILE: optional(z.string()),
  SAML_LOGOUT_URL: optional(z.url()),
})

export interface SamlSettings {
  entryPoint: string
  issuer: string
  idpIssuer: string
  idpCert: string
}

export interface Config {
  production: boolean
  port: number
  appUrl: string
  secureCookies: boolean
  trustProxy: number
  dataDir: string
  inboxDir: string | null
  sessionMs: number
  printerUrl: string
  printerTlsInsecure: boolean
  devLogin: boolean
  saml: SamlSettings | null
  logoutUrl: string | null
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const parsed = schema.safeParse(env)
  if (!parsed.success) {
    throw new Error(`Configurazione non valida:\n${z.prettifyError(parsed.error)}`)
  }
  const c = parsed.data
  const production = c.NODE_ENV === 'production'
  if (production && c.DEV_LOGIN) {
    throw new Error('DEV_LOGIN non è ammesso con NODE_ENV=production')
  }

  const cert =
    c.SAML_IDP_CERT?.replaceAll('\\n', '\n') ??
    (c.SAML_IDP_CERT_FILE && !c.DEV_LOGIN ? readFileSync(c.SAML_IDP_CERT_FILE, 'utf8') : undefined)
  let saml: SamlSettings | null = null
  if (!c.DEV_LOGIN) {
    if (!c.SAML_ENTRY_POINT || !c.SAML_ISSUER || !c.SAML_IDP_ISSUER || !cert) {
      throw new Error(
        'SAML non configurato: servono SAML_ENTRY_POINT, SAML_ISSUER, SAML_IDP_ISSUER e SAML_IDP_CERT (o SAML_IDP_CERT_FILE)',
      )
    }
    saml = {
      entryPoint: c.SAML_ENTRY_POINT,
      issuer: c.SAML_ISSUER,
      idpIssuer: c.SAML_IDP_ISSUER,
      idpCert: cert,
    }
  }

  const appUrl = new URL(c.APP_URL).origin
  return {
    production,
    port: c.PORT,
    appUrl,
    secureCookies: appUrl.startsWith('https:'),
    trustProxy: c.TRUST_PROXY,
    dataDir: c.DATA_DIR,
    inboxDir: c.INBOX_DIR ?? null,
    sessionMs: c.SESSION_HOURS * 3_600_000,
    printerUrl: new URL(c.PRINTER_URL).origin,
    printerTlsInsecure: c.PRINTER_TLS_INSECURE,
    devLogin: c.DEV_LOGIN,
    saml,
    logoutUrl: c.SAML_LOGOUT_URL ?? null,
  }
}
