import { randomUUID } from 'node:crypto'
import type { ScanJob, ScanRequest } from '../shared/types.ts'
import { AppError } from './errors.ts'
import type { EsclClient } from './escl.ts'
import { assemble } from './files.ts'
import type { Store } from './store.ts'

const KEEP_FINISHED_MS = 10 * 60_000

interface Entry {
  job: ScanJob
  userId: string
  abort: AbortController
}

/** Lavori di scansione in memoria. La stampante ne esegue uno alla volta. */
export class ScanManager {
  private readonly entries = new Map<string, Entry>()
  private readonly printer: EsclClient
  private readonly store: Store

  constructor(printer: EsclClient, store: Store) {
    this.printer = printer
    this.store = store
  }

  start(userId: string, request: ScanRequest): ScanJob {
    for (const { job } of this.entries.values()) {
      if (job.status === 'scanning') {
        throw new AppError(409, "È già in corso un'altra scansione, riprova fra poco")
      }
    }
    const job: ScanJob = {
      id: randomUUID(),
      status: 'scanning',
      folder: request.folder,
      pages: 0,
      error: null,
    }
    const entry = { job, userId, abort: new AbortController() }
    this.entries.set(job.id, entry)
    void this.run(entry, request)
    return job
  }

  get(id: string, userId: string): ScanJob {
    return this.find(id, userId).job
  }

  /** La scansione in corso dell'utente, per riprenderla dopo un ricaricamento della pagina. */
  current(userId: string): ScanJob | null {
    for (const entry of this.entries.values()) {
      if (entry.userId === userId && entry.job.status === 'scanning') return entry.job
    }
    return null
  }

  cancel(id: string, userId: string) {
    this.find(id, userId).abort.abort()
  }

  private find(id: string, userId: string): Entry {
    const entry = this.entries.get(id)
    if (!entry || entry.userId !== userId) throw new AppError(404, 'Scansione non trovata')
    return entry
  }

  private async run({ job, userId, abort }: Entry, request: ScanRequest) {
    try {
      const parts = await this.printer.scan(request, abort.signal, (count) => {
        job.pages = count
      })
      const files = await assemble(parts, request.format, request.resolution)
      abort.signal.throwIfAborted()
      const name = request.name ?? defaultName(new Date())
      for (const [i, file] of files.entries()) {
        await this.store.addDocument({
          ...file,
          name: files.length > 1 ? `${name} (${i + 1})` : name,
          scannedBy: userId,
          ownerId: request.folder === 'private' ? userId : null,
        })
      }
      job.pages = files.reduce((sum, file) => sum + (file.pages ?? 0), 0)
      job.status = 'done'
    } catch (error) {
      if (abort.signal.aborted) {
        job.status = 'cancelled'
      } else {
        job.status = 'failed'
        job.error = error instanceof AppError ? error.message : 'Errore durante la scansione'
        console.error('Scansione fallita:', error)
      }
    }
    setTimeout(() => this.entries.delete(job.id), KEEP_FINISHED_MS).unref()
  }
}

export function defaultName(date: Date) {
  const pad = (n: number) => String(n).padStart(2, '0')
  const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
  return `Scansione ${day} ${pad(date.getHours())}.${pad(date.getMinutes())}`
}
