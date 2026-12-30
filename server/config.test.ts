import { expect, test } from 'vitest'
import { loadConfig } from './config.ts'

const base = { APP_URL: 'https://scan.example.com/', PRINTER_URL: 'https://192.168.1.50' }
const saml = {
  SAML_ENTRY_POINT: 'https://auth.example.com/application/saml/scan/sso/binding/redirect/',
  SAML_ISSUER: 'hp-website-scan',
  SAML_IDP_ISSUER: 'authentik',
  SAML_IDP_CERT: 'riga1\\nriga2',
}

test('accetta una configurazione SAML completa', () => {
  const config = loadConfig({ ...base, ...saml, SAML_LOGOUT_URL: '' })
  expect(config).toMatchObject({
    appUrl: 'https://scan.example.com',
    secureCookies: true,
    devLogin: false,
    logoutUrl: null,
    saml: { idpCert: 'riga1\nriga2' },
  })
})

test('non parte senza SAML, né con il login di sviluppo in produzione', () => {
  expect(() => loadConfig({ ...base, ...saml, SAML_IDP_CERT: '' })).toThrow('SAML non configurato')
  expect(() => loadConfig({ ...base, NODE_ENV: 'production', DEV_LOGIN: 'true' })).toThrow(
    'DEV_LOGIN',
  )
})
