import { existsSync } from 'node:fs'
import path from 'node:path'
import express, { type ErrorRequestHandler, type RequestHandler } from 'express'
import helmet from 'helmet'
import { z } from 'zod'
import { ACS_PATH, createAuth } from './auth.ts'
import type { Config } from './config.ts'
import { AppError } from './errors.ts'
import { EsclClient } from './escl.ts'
import { downloadName } from './files.ts'
import { ScanManager } from './scans.ts'
import type { Store } from './store.ts'

const hasControlChars = (value: string) => /\p{Cc}/u.test(value)
const documentName = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((v) => !hasControlChars(v), 'caratteri non ammessi')
const folder = z.enum(['private', 'shared'])
const scanRequest = z.object({
  source: z.enum(['platen', 'feeder', 'feeder-duplex']),
  colorMode: z.enum(['RGB24', 'Grayscale8', 'BlackAndWhite1']),
  resolution: z.number().int().positive(),
  format: z.enum(['pdf', 'jpeg']),
  folder,
  name: documentName.optional(),
})

export function createApp(config: Config, store: Store) {
  const app = express()
  const printer = new EsclClient(config.printerUrl, config.printerTlsInsecure)
  const scans = new ScanManager(printer, store)
  const auth = createAuth(config, store)

  app.set('trust proxy', config.trustProxy)
  app.use(
    helmet({
      // Su http puro queste due direttive renderebbero il sito irraggiungibile.
      strictTransportSecurity: config.secureCookies && { includeSubDomains: false },
      contentSecurityPolicy: {
        directives: { upgradeInsecureRequests: config.secureCookies ? [] : null },
      },
    }),
  )
  app.use('/api', (_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  app.use(sameOriginWrites(config.appUrl))

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true })
  })
  app.use('/api/auth', auth.router)
  app.use('/api', express.json({ limit: '16kb' }))

  app.get('/api/scanner', async (req, res) => {
    auth.requireUser(req)
    res.json(await printer.getInfo())
  })

  app.post('/api/scans', (req, res) => {
    const user = auth.requireUser(req)
    res.status(202).json(scans.start(user.id, scanRequest.parse(req.body)))
  })
  app.get('/api/scans/current', (req, res) => {
    res.json(scans.current(auth.requireUser(req).id))
  })
  app.get('/api/scans/:id', (req, res) => {
    res.json(scans.get(req.params.id, auth.requireUser(req).id))
  })
  app.delete('/api/scans/:id', (req, res) => {
    scans.cancel(req.params.id, auth.requireUser(req).id)
    res.status(204).end()
  })

  app.get('/api/documents', (req, res) => {
    const user = auth.requireUser(req)
    res.json(store.listDocuments(folder.parse(req.query.folder), user.id))
  })
  app.get('/api/documents/:id/file', (req, res, next) => {
    const user = auth.requireUser(req)
    const doc = store.getDocument(req.params.id, user.id)
    res.attachment(downloadName(doc.name, doc.mime))
    res.type(doc.mime)
    if (req.query.download === undefined && doc.mime !== 'image/tiff') {
      const header = String(res.getHeader('Content-Disposition'))
      res.set('Content-Disposition', header.replace(/^attachment/, 'inline'))
    }
    res.sendFile(store.filePath(doc.id), { cacheControl: false, dotfiles: 'allow' }, (error) => {
      if (error && !res.headersSent) next(error)
    })
  })
  app.post('/api/documents/:id/claim', (req, res) => {
    store.claim(req.params.id, auth.requireUser(req).id)
    res.status(204).end()
  })
  app.post('/api/documents/:id/share', (req, res) => {
    store.share(req.params.id, auth.requireUser(req).id)
    res.status(204).end()
  })
  app.patch('/api/documents/:id', (req, res) => {
    const user = auth.requireUser(req)
    const { name } = z.object({ name: documentName }).parse(req.body)
    store.rename(req.params.id, user.id, name)
    res.status(204).end()
  })
  app.delete('/api/documents/:id', async (req, res) => {
    await store.deleteDocument(req.params.id, auth.requireUser(req).id)
    res.status(204).end()
  })
  app.use('/api', () => {
    throw new AppError(404, 'Risorsa non trovata')
  })

  const dist = path.resolve(import.meta.dirname, '../dist')
  if (existsSync(dist)) app.use(express.static(dist))

  app.use(handleError)
  return app
}

/** Difesa CSRF aggiuntiva a SameSite: le scritture devono partire dalla nostra pagina. */
function sameOriginWrites(appUrl: string): RequestHandler {
  return (req, _res, next) => {
    const safe = req.method === 'GET' || req.method === 'HEAD' || req.path === ACS_PATH
    if (!safe && req.headers.origin !== undefined && req.headers.origin !== appUrl) {
      throw new AppError(403, 'Origine non consentita (controlla APP_URL)')
    }
    next()
  }
}

// Express riconosce il gestore di errori dai quattro parametri.
const handleError: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    next(error)
    return
  }
  if (error instanceof AppError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: 'Dati non validi' })
    return
  }
  const status = (error as { status?: unknown }).status
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({ error: 'Richiesta non valida' })
    return
  }
  console.error(error)
  res.status(500).json({ error: 'Errore interno' })
}
