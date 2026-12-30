import request from 'supertest'
import { expect, test, vi } from 'vitest'
import type { DocumentView, ScanJob, ScanRequest } from '../shared/types.ts'
import { startPrinter, testApp } from './test-helpers.ts'

type Agent = Awaited<ReturnType<ReturnType<typeof testApp>['login']>>

const settings: ScanRequest = {
  source: 'platen',
  colorMode: 'RGB24',
  resolution: 300,
  format: 'pdf',
  folder: 'private',
}

async function scan(agent: Agent, overrides: Partial<ScanRequest> = {}) {
  const started = await agent.post('/api/scans').send({ ...settings, ...overrides })
  expect(started.status).toBe(202)
  const { id } = started.body as ScanJob
  return vi.waitFor(async () => {
    const job = (await agent.get(`/api/scans/${id}`)).body as ScanJob
    expect(job.status).not.toBe('scanning')
    return job
  })
}

async function list(agent: Agent, folder: string) {
  return (await agent.get(`/api/documents?folder=${folder}`).expect(200)).body as DocumentView[]
}

test('senza sessione le API rispondono 401', async () => {
  const { app } = testApp()
  for (const path of ['/scanner', '/documents?folder=shared', '/documents/x/file', '/scans/x']) {
    await request(app).get(`/api${path}`).expect(401)
  }
  await request(app).post('/api/scans').send(settings).expect(401)
})

test('una scansione privata è visibile solo al proprietario', async () => {
  const { login } = testApp({ printerUrl: (await startPrinter()).url })
  const [anna, bruno] = [await login('Anna'), await login('Bruno')]

  expect(await scan(anna, { name: 'Contratto' })).toMatchObject({ status: 'done', pages: 1 })

  const [doc] = await list(anna, 'private')
  expect(doc).toMatchObject({ name: 'Contratto', pages: 1, folder: 'private', canManage: true })
  const file = await anna.get(`/api/documents/${doc!.id}/file`).expect(200)
  expect(file.headers['content-type']).toBe('application/pdf')
  expect(file.headers['content-disposition']).toBe('inline; filename=Contratto.pdf')

  expect(await list(bruno, 'private')).toEqual([])
  expect(await list(bruno, 'shared')).toEqual([])
  await bruno.get(`/api/documents/${doc!.id}/file`).expect(404)
  await bruno.post(`/api/documents/${doc!.id}/claim`).expect(404)
  await bruno.post(`/api/documents/${doc!.id}/share`).expect(404)
  await bruno.patch(`/api/documents/${doc!.id}`).send({ name: 'x' }).expect(404)
  await bruno.delete(`/api/documents/${doc!.id}`).expect(404)
})

test('nella cartella comune tutti vedono, ma solo chi ha scansionato prende', async () => {
  const { login } = testApp({ printerUrl: (await startPrinter()).url })
  const [anna, bruno] = [await login('Anna'), await login('Bruno')]
  await scan(anna, { folder: 'shared' })

  const [doc] = await list(bruno, 'shared')
  expect(doc).toMatchObject({ scannedBy: 'Anna', canClaim: false, canManage: false })
  await bruno.get(`/api/documents/${doc!.id}/file`).expect(200)
  await bruno.post(`/api/documents/${doc!.id}/claim`).expect(403)
  await bruno.delete(`/api/documents/${doc!.id}`).expect(403)

  await anna.post(`/api/documents/${doc!.id}/claim`).expect(204)
  expect(await list(bruno, 'shared')).toEqual([])
  expect(await list(anna, 'private')).toHaveLength(1)
  await bruno.get(`/api/documents/${doc!.id}/file`).expect(404)
})

test('un documento dal pannello lo prende il primo, che può rimetterlo in comune', async () => {
  const { login, store } = testApp()
  const [anna, bruno] = [await login('Anna'), await login('Bruno')]
  const id = await store.addDocument({
    name: 'scan0001',
    mime: 'image/jpeg',
    data: Buffer.from('x'),
    pages: 1,
    scannedBy: null,
    ownerId: null,
  })

  expect(await list(bruno, 'shared')).toMatchObject([{ scannedBy: null, canClaim: true }])
  await bruno.delete(`/api/documents/${id}`).expect(403)
  await bruno.post(`/api/documents/${id}/claim`).expect(204)
  await anna.post(`/api/documents/${id}/claim`).expect(404)
  await bruno.post(`/api/documents/${id}/share`).expect(204)
  await anna.post(`/api/documents/${id}/claim`).expect(204)
  await anna.patch(`/api/documents/${id}`).send({ name: 'Fattura' }).expect(204)
  expect(await list(anna, 'private')).toMatchObject([{ name: 'Fattura' }])
  await anna.delete(`/api/documents/${id}`).expect(204)
  expect(await list(anna, 'private')).toEqual([])
})

test('una sola scansione alla volta, e annullarla libera la stampante', async () => {
  const printer = await startPrinter({ delayMs: 60_000 })
  const { login } = testApp({ printerUrl: printer.url })
  const [anna, bruno] = [await login('Anna'), await login('Bruno')]
  const { id } = (await anna.post('/api/scans').send(settings).expect(202)).body as ScanJob
  await vi.waitFor(() => expect(printer.settings).toHaveLength(1))

  await bruno.post('/api/scans').send(settings).expect(409)
  await bruno.delete(`/api/scans/${id}`).expect(404)
  expect((await anna.get('/api/scans/current')).body).toMatchObject({ id })

  await anna.delete(`/api/scans/${id}`).expect(204)
  await vi.waitFor(async () => {
    expect((await anna.get(`/api/scans/${id}`)).body).toMatchObject({ status: 'cancelled' })
  })
  expect(printer.deleted).toEqual(['1'])
  expect(await list(anna, 'private')).toEqual([])
})

test('stampante spenta: stato offline e scansione fallita con un messaggio', async () => {
  vi.spyOn(console, 'warn').mockReturnValue()
  vi.spyOn(console, 'error').mockReturnValue()
  const { login } = testApp()
  const anna = await login('Anna')
  expect((await anna.get('/api/scanner')).body).toMatchObject({ online: false })
  const job = await scan(anna)
  expect(job.status).toBe('failed')
  expect(job.error).toContain('Errore di comunicazione')
})

test('richieste non valide o da un altro sito vengono rifiutate', async () => {
  const { login } = testApp()
  const anna = await login('Anna')
  await anna
    .post('/api/scans')
    .send({ ...settings, colorMode: '<x/>' })
    .expect(400)
  await anna
    .post('/api/scans')
    .send({ ...settings, name: 'a\nb' })
    .expect(400)
  await anna.get('/api/documents?folder=altro').expect(400)
  await anna.post('/api/scans').set('Origin', 'http://evil.test').send(settings).expect(403)
})

test('il logout invalida la sessione anche se il cookie è stato copiato', async () => {
  const { app } = testApp()
  const login = await request(app).post('/api/auth/dev').send({ name: 'Anna' })
  const cookie = login.headers['set-cookie']![0]!.split(';')[0]!
  await request(app).get('/api/documents?folder=private').set('Cookie', cookie).expect(200)
  await request(app).post('/api/auth/logout').set('Cookie', cookie).expect(200)
  await request(app).get('/api/documents?folder=private').set('Cookie', cookie).expect(401)
})
