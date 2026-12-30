// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, test, vi } from 'vitest'
import type { DocumentView, ScanJob, ScannerInfo } from '../shared/types.ts'
import { App } from './App.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const scanner: ScannerInfo = {
  online: true,
  state: 'idle',
  model: 'HP',
  feederLoaded: false,
  sources: [
    { source: 'platen', colorModes: ['RGB24', 'BlackAndWhite1'], resolutions: [200, 300] },
    { source: 'feeder', colorModes: ['RGB24'], resolutions: [200] },
  ],
}
const doc: DocumentView = {
  id: 'd1',
  name: 'Fattura',
  mime: 'application/pdf',
  size: 1000,
  pages: 1,
  createdAt: '2026-01-01T10:00:00Z',
  folder: 'shared',
  scannedBy: 'Bruno',
  canClaim: false,
  canManage: false,
}

function renderApp(routes: Record<string, unknown>) {
  const calls: { route: string; body: unknown }[] = []
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
    const route = `${init.method} ${url}`
    calls.push({ route, body: init.body ? JSON.parse(init.body as string) : undefined })
    if (!(route in routes)) return Promise.resolve(Response.json({ error: route }, { status: 500 }))
    const value = routes[route]
    return Promise.resolve(
      value === undefined ? new Response(null, { status: 204 }) : Response.json(value),
    )
  })
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <App />
    </QueryClientProvider>,
  )
  return calls
}

const signedIn = {
  'GET /api/auth/session': { user: { id: 'u1', name: 'Anna', email: null }, devLogin: false },
  'GET /api/scanner': scanner,
  'GET /api/scans/current': null,
  'GET /api/documents?folder=private': [],
  'GET /api/documents?folder=shared': [],
}

test('senza sessione propone il login con authentik', async () => {
  renderApp({ 'GET /api/auth/session': { user: null, devLogin: false } })
  const link = await screen.findByRole('link', { name: 'Accedi con authentik' })
  expect(link.getAttribute('href')).toBe('/api/auth/login')
})

test('scansiona nella cartella comune e la apre', async () => {
  const job: ScanJob = { id: 'j1', status: 'done', folder: 'shared', pages: 1, error: null }
  const calls = renderApp({
    ...signedIn,
    'POST /api/scans': { ...job, status: 'scanning' },
    'GET /api/scans/j1': job,
  })
  await screen.findByText('HP: pronta')
  await userEvent.click(screen.getByLabelText('Cartella comune'))
  await userEvent.selectOptions(screen.getByLabelText('Colore'), 'Bianco e nero')
  await userEvent.click(screen.getByRole('button', { name: 'Scansiona' }))

  await screen.findByText('Salvata nella cartella comune.')
  expect(calls.find((c) => c.route === 'POST /api/scans')?.body).toEqual({
    source: 'platen',
    colorMode: 'BlackAndWhite1',
    resolution: 300,
    format: 'pdf',
    folder: 'shared',
  })
  const tab = screen.getByRole('button', { name: 'Cartella comune' })
  expect(tab.getAttribute('aria-current')).toBe('page')
})

test("con l'alimentatore vuoto non si può partire", async () => {
  renderApp(signedIn)
  await screen.findByText('HP: pronta')
  await userEvent.selectOptions(screen.getByLabelText('Sorgente'), 'Alimentatore')
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Scansiona' }).disabled).toBe(true)
})

test('«È mia» compare solo sui documenti che si possono prendere', async () => {
  const calls = renderApp({
    ...signedIn,
    'GET /api/documents?folder=shared': [
      doc,
      { ...doc, id: 'd2', name: 'scan0001', scannedBy: null, canClaim: true },
    ],
    'POST /api/documents/d2/claim': undefined,
  })
  await userEvent.click(await screen.findByRole('button', { name: 'Cartella comune' }))
  await screen.findByText('Fattura')
  await userEvent.click(screen.getByRole('button', { name: /^È mia/ }))
  await waitFor(() => expect(calls.map((c) => c.route)).toContain('POST /api/documents/d2/claim'))
})
