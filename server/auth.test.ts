import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { inflateRawSync } from 'node:zlib'
import request from 'supertest'
import { beforeEach, expect, test, vi } from 'vitest'
import { SignedXml } from 'xml-crypto'
import type { SessionInfo } from '../shared/types.ts'
import { tempDir, testApp } from './test-helpers.ts'

const ACS = 'https://scan.test/api/auth/saml/acs'

function keyPair() {
  const dir = tempDir()
  const [key, cert] = [path.join(dir, 'key.pem'), path.join(dir, 'cert.pem')]
  execFileSync(
    'openssl',
    // prettier-ignore
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '2', '-subj', '/CN=test'],
    { stdio: 'ignore' },
  )
  return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') }
}

interface AssertionOptions {
  key: string
  requestId: string
  audience?: string
  issuer?: string
  ageMs?: number
  format?: string
}

/** Risposta con la forma di quelle di authentik: asserzione firmata, risposta no. */
function samlResponse(o: AssertionOptions) {
  const now = Date.now() - (o.ageMs ?? 0)
  const at = (offset: number) => new Date(now + offset).toISOString()
  const issuer = `<saml:Issuer>${o.issuer ?? 'authentik'}</saml:Issuer>`
  const claims = 'http://schemas.xmlsoap.org/ws/2005/05/identity/claims'
  const assertion = `<saml:Assertion xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_a${o.requestId}" Version="2.0" IssueInstant="${at(0)}">${issuer}<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:2.0:nameid-format:${o.format ?? 'persistent'}">uid-anna</saml:NameID><saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData InResponseTo="${o.requestId}" NotOnOrAfter="${at(300_000)}" Recipient="${ACS}"/></saml:SubjectConfirmation></saml:Subject><saml:Conditions NotBefore="${at(-60_000)}" NotOnOrAfter="${at(300_000)}"><saml:AudienceRestriction><saml:Audience>${o.audience ?? 'hp-scan'}</saml:Audience></saml:AudienceRestriction></saml:Conditions><saml:AuthnStatement AuthnInstant="${at(0)}" SessionIndex="s1"><saml:AuthnContext><saml:AuthnContextClassRef>urn:oasis:names:tc:SAML:2.0:ac:classes:Password</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement><saml:AttributeStatement><saml:Attribute Name="${claims}/name"><saml:AttributeValue>Anna Rossi</saml:AttributeValue></saml:Attribute><saml:Attribute Name="${claims}/emailaddress"><saml:AttributeValue>anna@example.com</saml:AttributeValue></saml:Attribute></saml:AttributeStatement></saml:Assertion>`
  const signer = new SignedXml({
    privateKey: o.key,
    signatureAlgorithm: 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256',
    canonicalizationAlgorithm: 'http://www.w3.org/2001/10/xml-exc-c14n#',
  })
  signer.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    transforms: [
      'http://www.w3.org/2000/09/xmldsig#enveloped-signature',
      'http://www.w3.org/2001/10/xml-exc-c14n#',
    ],
    digestAlgorithm: 'http://www.w3.org/2001/04/xmlenc#sha256',
  })
  signer.computeSignature(assertion, {
    location: { reference: "//*[local-name(.)='Issuer']", action: 'after' },
  })
  return `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_r1" Version="2.0" IssueInstant="${at(0)}" Destination="${ACS}" InResponseTo="${o.requestId}">${issuer}<samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>${signer.getSignedXml()}</samlp:Response>`
}

function setup() {
  const { key, cert } = keyPair()
  const { app } = testApp({
    appUrl: 'https://scan.test',
    secureCookies: true,
    devLogin: false,
    saml: {
      entryPoint: 'https://auth.test/application/saml/scan/sso/binding/redirect/',
      issuer: 'hp-scan',
      idpIssuer: 'authentik',
      idpCert: cert,
    },
  })
  const begin = async () => {
    const res = await request(app).get('/api/auth/login').expect(302)
    const url = new URL(res.headers.location!)
    const xml = inflateRawSync(
      Buffer.from(url.searchParams.get('SAMLRequest')!, 'base64'),
    ).toString()
    return {
      url,
      xml,
      relayState: url.searchParams.get('RelayState')!,
      requestId: / ID="([^"]+)"/.exec(xml)![1]!,
      setCookie: res.headers['set-cookie']![0]!,
      cookie: res.headers['set-cookie']![0]!.split(';')[0]!,
    }
  }
  const finish = (xml: string, relayState: string, cookie: string) =>
    request(app)
      .post('/api/auth/saml/acs')
      .set('Origin', 'https://auth.test')
      .set('Cookie', cookie)
      .type('form')
      .send({ SAMLResponse: Buffer.from(xml).toString('base64'), RelayState: relayState })
      .expect(303)
  return { app, key, begin, finish }
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockReturnValue()
})

test('login SAML completo, con risposta usabile una volta sola', async () => {
  const { app, key, begin, finish } = setup()
  const login = await begin()
  expect(login.url.origin).toBe('https://auth.test')
  expect(login.xml).toContain(ACS)
  expect(login.setCookie).toMatch(/^__Host-scan_login=.*HttpOnly; Secure; SameSite=None/)

  const xml = samlResponse({ key, requestId: login.requestId })
  const res = await finish(xml, login.relayState, login.cookie)
  expect(res.headers.location).toBe('/')
  const cookies = res.headers['set-cookie'] as unknown as string[]
  const session = cookies.find((c) => c.startsWith('__Host-scan_session='))!
  expect(session).toMatch(/HttpOnly; Secure; SameSite=Lax/)

  const me = await request(app).get('/api/auth/session').set('Cookie', session.split(';')[0]!)
  expect((me.body as SessionInfo).user).toMatchObject({
    name: 'Anna Rossi',
    email: 'anna@example.com',
  })

  const replay = await finish(xml, login.relayState, login.cookie)
  expect(replay.headers.location).toBe('/?login=failed')
})

test('rifiuta le risposte SAML non valide, ognuna per il suo motivo', async () => {
  const { key, begin, finish } = setup()
  const other = keyPair()
  const reason = async (build: (requestId: string) => string, cookie?: string) => {
    const login = await begin()
    const warn = vi.mocked(console.warn).mockClear()
    const res = await finish(build(login.requestId), login.relayState, cookie ?? login.cookie)
    expect(res.headers.location).toBe('/?login=failed')
    expect(res.headers['set-cookie']).toBeUndefined()
    return String(warn.mock.lastCall?.[1])
  }
  const valid = (id: string) => samlResponse({ key, requestId: id })
  const signature = /<(ds:)?Signature.*Signature>/s

  expect(await reason((id) => samlResponse({ key: other.key, requestId: id }))).toMatch(
    /signature/i,
  )
  expect(await reason((id) => valid(id).replace('uid-anna', 'uid-capo'))).toMatch(/signature/i)
  expect(await reason((id) => valid(id).replace(signature, ''))).toMatch(/signature/i)
  expect(await reason((id) => samlResponse({ key, requestId: id, audience: 'altra' }))).toMatch(
    /audience/i,
  )
  expect(await reason((id) => samlResponse({ key, requestId: id, issuer: 'altro' }))).toMatch(
    /issuer/i,
  )
  expect(await reason((id) => samlResponse({ key, requestId: id, ageMs: 3_600_000 }))).toMatch(
    /subject confirmation/i,
  )
  expect(await reason((id) => samlResponse({ key, requestId: id, format: 'transient' }))).toMatch(
    /persistent/,
  )
  expect(await reason(() => valid('_mai-inviato'))).toMatch(/InResponseTo/)
  // Login CSRF: risposta valida, ma iniziata in un altro browser.
  expect(await reason(valid, 'a=b')).toMatch(/RelayState/)
})
