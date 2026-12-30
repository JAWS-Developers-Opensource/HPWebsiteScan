import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { type Profile, SAML, ValidateInResponseTo } from '@node-saml/node-saml'
import express, { type CookieOptions, type Request, type Response, Router } from 'express'
import { rateLimit } from 'express-rate-limit'
import { z } from 'zod'
import type { SessionInfo, User } from '../shared/types.ts'
import type { Config } from './config.ts'
import { AppError } from './errors.ts'
import type { Store } from './store.ts'

const PERSISTENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent'
const TRANSIENT = 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient'
const LOGIN_TTL = 10 * 60_000
export const ACS_PATH = '/api/auth/saml/acs'

const NAME_ATTRIBUTES = [
  'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name',
  'http://schemas.goauthentik.io/2021/02/saml/username',
]
const EMAIL_ATTRIBUTE = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress'

export function createAuth(config: Config, store: Store) {
  // Il prefisso __Host- impedisce a un altro sottodominio di sovrascrivere i cookie.
  const prefix = config.secureCookies ? '__Host-' : ''
  const sessionCookie = `${prefix}scan_session`
  const loginCookie = `${prefix}scan_login`
  const cookieBase: CookieOptions = { httpOnly: true, secure: config.secureCookies, path: '/' }

  const readCookie = (req: Request, name: string) => {
    for (const pair of (req.headers.cookie ?? '').split(';')) {
      const at = pair.indexOf('=')
      if (at > 0 && pair.slice(0, at).trim() === name) return pair.slice(at + 1).trim()
    }
    return null
  }
  const currentUser = (req: Request) => {
    const token = readCookie(req, sessionCookie)
    return token ? store.sessionUser(token) : null
  }
  const signIn = (res: Response, user: User) => {
    res.cookie(sessionCookie, store.createSession(user.id, config.sessionMs), {
      ...cookieBase,
      sameSite: 'lax',
      maxAge: config.sessionMs,
    })
  }

  const router = Router()
  router.use(rateLimit({ windowMs: 60_000, limit: 120, legacyHeaders: false }))

  router.get('/session', (req, res) => {
    const info: SessionInfo = { user: currentUser(req), devLogin: config.devLogin }
    res.json(info)
  })

  router.post('/logout', (req, res) => {
    const token = readCookie(req, sessionCookie)
    if (token) store.deleteSession(token)
    res.clearCookie(sessionCookie, { ...cookieBase, sameSite: 'lax' })
    res.json({ redirect: config.logoutUrl ?? '/' })
  })

  if (config.devLogin) {
    router.post('/dev', express.json(), (req, res) => {
      const { name } = z.object({ name: z.string().trim().min(1).max(60) }).parse(req.body)
      signIn(res, store.upsertUser(`dev:${name.toLowerCase()}`, name, null))
      res.status(204).end()
    })
  }

  if (config.saml) {
    const saml = new SAML({
      entryPoint: config.saml.entryPoint,
      issuer: config.saml.issuer,
      audience: config.saml.issuer,
      idpIssuer: config.saml.idpIssuer,
      idpCert: config.saml.idpCert,
      callbackUrl: `${config.appUrl}${ACS_PATH}`,
      identifierFormat: PERSISTENT,
      wantAssertionsSigned: true,
      // authentik firma l'asserzione; la firma dell'intera risposta è facoltativa.
      wantAuthnResponseSigned: false,
      disableRequestedAuthnContext: true,
      validateInResponseTo: ValidateInResponseTo.always,
      requestIdExpirationPeriodMs: LOGIN_TTL,
      rejectReplayedAssertions: true,
      acceptedClockSkewMs: 5_000,
    })
    // SameSite=None serve perché la risposta SAML arriva con un POST da un altro sito.
    // I browser lo accettano solo con Secure, quindi su http il controllo non è possibile.
    const loginCookieOptions: CookieOptions = {
      ...cookieBase,
      sameSite: config.secureCookies ? 'none' : 'lax',
    }

    router.get('/login', async (_req, res) => {
      const nonce = randomBytes(32).toString('base64url')
      res.cookie(loginCookie, nonce, { ...loginCookieOptions, maxAge: LOGIN_TTL })
      res.redirect(await saml.getAuthorizeUrlAsync(sha256(nonce).toString('hex'), {}))
    })

    router.get('/saml/metadata', (_req, res) => {
      res.type('application/xml').send(saml.generateServiceProviderMetadata(null, null))
    })

    router.post(
      '/saml/acs',
      express.urlencoded({ extended: false, limit: '1mb' }),
      async (req, res) => {
        try {
          const body = z
            .object({ SAMLResponse: z.string().min(1), RelayState: z.string().optional() })
            .parse(req.body)
          // Lega la risposta al browser che ha iniziato il login (contro il login CSRF).
          if (
            config.secureCookies &&
            !matches(readCookie(req, loginCookie), body.RelayState ?? '')
          ) {
            throw new Error('RelayState non corrisponde al browser che ha iniziato il login')
          }
          const { profile } = await saml.validatePostResponseAsync(body)
          if (!profile) throw new Error('Risposta SAML senza profilo')
          const { subject, name, email } = identity(profile)
          signIn(res, store.upsertUser(subject, name, email))
          res.clearCookie(loginCookie, loginCookieOptions)
          res.redirect(303, '/')
        } catch (error) {
          console.warn('Login SAML rifiutato:', (error as Error).message)
          res.redirect(303, '/?login=failed')
        }
      },
    )
  }

  const requireUser = (req: Request): User => {
    const user = currentUser(req)
    if (!user) throw new AppError(401, 'Sessione scaduta: accedi di nuovo')
    return user
  }

  return { router, requireUser }
}

const sha256 = (value: string) => createHash('sha256').update(value).digest()

function matches(nonce: string | null, relayState: string) {
  if (!nonce) return false
  const given = Buffer.from(relayState, 'hex')
  const expected = sha256(nonce)
  return given.length === expected.length && timingSafeEqual(given, expected)
}

export function identity(profile: Profile) {
  if (!profile.nameID || profile.nameIDFormat === TRANSIENT) {
    throw new Error('Serve un NameID stabile: imposta il formato "persistent" nel provider')
  }
  const attributes = (profile.attributes ?? {}) as Record<string, unknown>
  const attribute = (key: string) => {
    const value = attributes[key]
    const first: unknown = Array.isArray(value) ? value[0] : value
    return typeof first === 'string' && first.trim() !== '' ? first.trim() : null
  }
  const email = attribute(EMAIL_ATTRIBUTE)
  const name = NAME_ATTRIBUTES.map(attribute).find((v) => v !== null) ?? email ?? profile.nameID
  return { subject: `saml:${profile.nameID}`, name, email }
}
