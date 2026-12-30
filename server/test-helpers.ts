import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import request from 'supertest'
import { onTestFinished } from 'vitest'
import { createApp } from './app.ts'
import type { Config } from './config.ts'
import { createMockPrinter, type MockPrinterOptions } from './mock-printer.ts'
import { Store } from './store.ts'

export function tempDir() {
  const dir = mkdtempSync(path.join(tmpdir(), 'hpscan-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

export function testStore() {
  const store = new Store(tempDir())
  onTestFinished(() => store.close())
  return store
}

export async function startPrinter(options?: MockPrinterOptions) {
  const mock = createMockPrinter(options)
  await new Promise<void>((resolve) => mock.server.listen(0, '127.0.0.1', resolve))
  onTestFinished(() => {
    mock.server.closeAllConnections()
    mock.server.close()
  })
  const { port } = mock.server.address() as AddressInfo
  return { ...mock, url: `http://127.0.0.1:${port}` }
}

export function testApp(overrides: Partial<Config> = {}) {
  const store = testStore()
  const app = createApp(
    {
      production: false,
      port: 0,
      appUrl: 'http://scan.test',
      secureCookies: false,
      trustProxy: 0,
      dataDir: '',
      inboxDir: null,
      sessionMs: 60_000,
      printerUrl: 'http://127.0.0.1:1',
      printerTlsInsecure: false,
      devLogin: true,
      saml: null,
      logoutUrl: null,
      ...overrides,
    },
    store,
  )
  const login = async (name: string) => {
    const agent = request.agent(app)
    await agent.post('/api/auth/dev').send({ name }).expect(204)
    return agent
  }
  return { app, store, login }
}
