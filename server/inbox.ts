import { randomUUID } from 'node:crypto'
import { lstat, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { countPages, sniffMime } from './files.ts'
import type { Store } from './store.ts'

const CLAIMED = /^\.importing-([0-9a-f-]{36})-(.+)$/
const EXTENSIONS = /\.(pdf|jpe?g|png|tiff?)$/i
const MAX_BYTES = 300 * 1024 * 1024

/**
 * Importa nella cartella comune i file che la stampante deposita con "Scansione su cartella di
 * rete". Chi ha premuto il pulsante sul pannello non è noto, quindi restano da prendere (claim).
 */
export class InboxWatcher {
  private readonly dir: string
  private readonly store: Store
  private readonly seen = new Map<string, string>()
  private readonly rejected = new Set<string>()
  private timer: NodeJS.Timeout | null = null

  constructor(dir: string, store: Store) {
    this.dir = dir
    this.store = store
  }

  start(intervalMs = 5_000) {
    const tick = async () => {
      await this.poll().catch((error: unknown) => {
        console.error('Lettura della cartella di arrivo fallita:', error)
      })
      this.timer = setTimeout(() => void tick(), intervalMs)
      this.timer.unref()
    }
    void tick()
  }

  /** Un file viene importato solo se non è cambiato dal giro precedente (scrittura finita). */
  async poll() {
    const names = await readdir(this.dir)
    for (const known of this.seen.keys()) if (!names.includes(known)) this.seen.delete(known)
    for (const name of names) {
      try {
        await this.consider(name)
      } catch (error) {
        console.error(`Importazione di "${name}" fallita:`, error)
      }
    }
  }

  private async consider(name: string) {
    const resumed = CLAIMED.exec(name)
    if (!resumed && (name.startsWith('.') || !EXTENSIONS.test(name))) return
    const stats = await lstat(path.join(this.dir, name))
    if (!stats.isFile() || stats.size === 0) return

    const fingerprint = `${stats.size}:${stats.mtimeMs}`
    if (this.rejected.has(`${name}:${fingerprint}`)) return
    if (!resumed && this.seen.get(name) !== fingerprint) {
      this.seen.set(name, fingerprint)
      return
    }
    if (stats.size > MAX_BYTES) {
      this.reject(name, fingerprint, 'troppo grande')
      return
    }

    const source = path.join(this.dir, name)
    const data = await readFile(source)
    const mime = sniffMime(data)
    if (!mime) {
      this.reject(name, fingerprint, 'formato non riconosciuto')
      return
    }

    // L'id entra nel nome prima dell'importazione: dopo un crash si riprende senza duplicati.
    const { name: stem, ext } = path.parse(resumed?.[2] ?? name)
    const id = resumed?.[1] ?? randomUUID()
    const working = resumed
      ? source
      : path.join(this.dir, `.importing-${id}-${stem.slice(0, 100)}${ext}`)
    if (!resumed) await rename(source, working)

    if (!this.store.hasDocument(id)) {
      await this.store.addDocument({
        id,
        name: stem.slice(0, 100),
        mime,
        data,
        pages: await countPages(data, mime),
        scannedBy: null,
        ownerId: null,
      })
    }
    await rm(working)
    this.seen.delete(name)
  }

  private reject(name: string, fingerprint: string, reason: string) {
    this.rejected.add(`${name}:${fingerprint}`)
    console.warn(`File ignorato nella cartella di arrivo: "${name}" (${reason})`)
  }
}
