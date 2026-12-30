import http from 'node:http'
import https from 'node:https'
import { setTimeout as sleep } from 'node:timers/promises'
import { XMLParser } from 'fast-xml-parser'
import type {
  ColorMode,
  ScanFormat,
  ScannerInfo,
  ScanRequest,
  ScanSource,
  SourceCapabilities,
} from '../shared/types.ts'
import { AppError } from './errors.ts'

const MAX_DOCUMENT_BYTES = 300 * 1024 * 1024
const CAPABILITIES_TTL = 5 * 60_000
const STATUS_TTL = 3_000
const COLOR_MODES: ColorMode[] = ['RGB24', 'Grayscale8', 'BlackAndWhite1']
const COMMON_RESOLUTIONS = [75, 100, 150, 200, 300, 400, 600, 1200]
// A4 in trecentesimi di pollice, l'unità usata da eSCL.
const A4 = { width: 2480, height: 3508 }

const parser = new XMLParser({ removeNSPrefix: true, ignoreAttributes: true, parseTagValue: false })

interface PrinterResponse {
  status: number
  location: string | undefined
  body: Buffer
}

interface SourceDetails extends SourceCapabilities {
  formats: string[]
  maxWidth: number
  maxHeight: number
}

interface Capabilities {
  version: string
  model: string | null
  sources: SourceDetails[]
}

interface PrinterStatus {
  state: string
  adfState: string | null
}

/** Client per eSCL (AirScan), il protocollo di scansione di rete delle stampanti HP. */
export class EsclClient {
  private readonly baseUrl: string
  private readonly tlsInsecure: boolean
  private capabilities: { value: Capabilities; at: number } | null = null
  private info: { value: Promise<ScannerInfo>; at: number } | null = null

  constructor(baseUrl: string, tlsInsecure = false) {
    this.baseUrl = baseUrl
    this.tlsInsecure = tlsInsecure
  }

  /** Stato per l'interfaccia; in cache per non interrogare la stampante per ogni utente. */
  getInfo(): Promise<ScannerInfo> {
    if (!this.info || Date.now() - this.info.at > STATUS_TTL) {
      this.info = { value: this.readInfo(), at: Date.now() }
    }
    return this.info.value
  }

  private async readInfo(): Promise<ScannerInfo> {
    try {
      const caps = await this.getCapabilities()
      const status = await this.getStatus()
      return {
        online: true,
        state: status.state === 'Idle' ? 'idle' : 'busy',
        model: caps.model,
        feederLoaded: status.adfState === null ? null : status.adfState === 'ScannerAdfLoaded',
        sources: caps.sources.map(({ source, colorModes, resolutions }) => ({
          source,
          colorModes,
          resolutions,
        })),
      }
    } catch (error) {
      console.warn('Stampante non raggiungibile:', (error as Error).message)
      return { online: false, state: 'offline', model: null, feederLoaded: null, sources: [] }
    }
  }

  /** Esegue la scansione e restituisce i file grezzi, uno o più per lavoro. */
  async scan(
    request: ScanRequest,
    signal: AbortSignal,
    onPart: (count: number) => void,
  ): Promise<Uint8Array[]> {
    const caps = await this.getCapabilities()
    const source = caps.sources.find((s) => s.source === request.source)
    if (!source) throw new AppError(400, 'La stampante non ha questa sorgente')
    if (!source.colorModes.includes(request.colorMode)) {
      throw new AppError(400, 'Modalità colore non supportata dalla stampante')
    }
    if (!source.resolutions.includes(request.resolution)) {
      throw new AppError(400, 'Risoluzione non supportata dalla stampante')
    }
    const wireFormat = pickWireFormat(request.format, source.formats)
    if (wireFormat === 'image/jpeg' && request.colorMode === 'BlackAndWhite1') {
      throw new AppError(400, 'Il bianco e nero non è disponibile in JPEG')
    }

    const fromFeeder = request.source !== 'platen'
    const status = await this.getStatus()
    if (fromFeeder && status.adfState === 'ScannerAdfEmpty') {
      throw new AppError(409, "L'alimentatore è vuoto: inserisci i fogli e riprova")
    }
    assertFeederOk(status)
    if (status.state !== 'Idle')
      throw new AppError(409, 'La stampante è occupata, riprova fra poco')

    const created = await this.request('POST', '/eSCL/ScanJobs', {
      body: scanSettings(request, source, caps.version, wireFormat),
      signal,
    })
    if (created.status === 409 || created.status === 503) {
      throw new AppError(409, 'La stampante è occupata, riprova fra poco')
    }
    if (created.status !== 201 || !created.location) {
      throw new AppError(502, `La stampante ha rifiutato la scansione (HTTP ${created.status})`)
    }
    // Si usa solo il percorso: l'host nel Location può essere un nome interno della stampante.
    const jobPath = new URL(created.location, this.baseUrl).pathname.replace(/\/$/, '')

    try {
      return await this.download(jobPath, fromFeeder, signal, onPart)
    } catch (error) {
      // Libera la stampante anche quando il lavoro è stato annullato o è fallito.
      await this.request('DELETE', jobPath, {}).catch(() => undefined)
      throw error
    }
  }

  private async download(
    jobPath: string,
    fromFeeder: boolean,
    signal: AbortSignal,
    onPart: (count: number) => void,
  ) {
    const parts: Uint8Array[] = []
    let unavailableSince: number | null = null
    for (;;) {
      const response = await this.request('GET', `${jobPath}/NextDocument`, {
        signal,
        timeoutMs: 180_000,
      })
      if (response.status === 503) {
        unavailableSince ??= Date.now()
        if (Date.now() - unavailableSince > 180_000) {
          throw new AppError(504, 'La stampante non ha completato la scansione in tempo')
        }
        await sleep(1_000, undefined, { signal })
        continue
      }
      unavailableSince = null
      if (response.status === 200) {
        parts.push(response.body)
        onPart(parts.length)
        if (!fromFeeder) return parts
        continue
      }
      // Un inceppamento chiude il lavoro come una fine normale: senza questo controllo
      // si salverebbe un documento a cui mancano pagine.
      if (fromFeeder) assertFeederOk(await this.getStatus())
      if (response.status === 404 && parts.length > 0) return parts
      throw new AppError(502, `Scansione interrotta dalla stampante (HTTP ${response.status})`)
    }
  }

  private async getCapabilities(): Promise<Capabilities> {
    if (this.capabilities && Date.now() - this.capabilities.at < CAPABILITIES_TTL) {
      return this.capabilities.value
    }
    const value = parseCapabilities(await this.getXml('/eSCL/ScannerCapabilities'))
    this.capabilities = { value, at: Date.now() }
    return value
  }

  private async getStatus(): Promise<PrinterStatus> {
    const xml = await this.getXml('/eSCL/ScannerStatus')
    const root = child(parser.parse(xml), 'ScannerStatus')
    return {
      state: text(child(root, 'State')) ?? 'Unknown',
      adfState: text(child(root, 'AdfState')),
    }
  }

  private async getXml(path: string) {
    const response = await this.request('GET', path, { timeoutMs: 8_000 })
    if (response.status !== 200) {
      throw new AppError(502, `La stampante ha risposto HTTP ${response.status} su ${path}`)
    }
    return response.body.toString('utf8')
  }

  // node:http invece di fetch: il certificato autofirmato va accettato solo per la stampante.
  private request(
    method: string,
    path: string,
    options: { body?: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<PrinterResponse> {
    const url = new URL(path, this.baseUrl)
    const secure = url.protocol === 'https:'
    return new Promise((resolve, reject) => {
      const fail = (error: Error) => {
        if (error instanceof AppError || options.signal?.aborted) reject(error)
        else reject(new AppError(502, `Errore di comunicazione con la stampante: ${error.message}`))
      }
      const req = (secure ? https : http).request(
        url,
        {
          method,
          signal: options.signal,
          headers: options.body
            ? { 'Content-Type': 'text/xml', 'Content-Length': Buffer.byteLength(options.body) }
            : {},
          ...(secure ? { rejectUnauthorized: !this.tlsInsecure } : {}),
        },
        (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_DOCUMENT_BYTES) {
              req.destroy(new AppError(502, 'La scansione è troppo grande'))
            } else {
              chunks.push(chunk)
            }
          })
          res.on('error', fail)
          res.on('end', () => {
            resolve({
              status: res.statusCode ?? 0,
              location: res.headers.location,
              body: Buffer.concat(chunks),
            })
          })
        },
      )
      req.setTimeout(options.timeoutMs ?? 30_000, () => {
        req.destroy(new AppError(504, 'La stampante non risponde'))
      })
      req.on('error', fail)
      req.end(options.body)
    })
  }
}

function assertFeederOk(status: PrinterStatus) {
  if (status.adfState && /Jam|Mispick|Multipick|HatchOpen/i.test(status.adfState)) {
    throw new AppError(
      409,
      "Problema nell'alimentatore (foglio inceppato o sportello aperto): sistema i fogli e riprova",
    )
  }
}

function pickWireFormat(format: ScanFormat, supported: string[]) {
  if (format === 'pdf' && supported.includes('application/pdf')) return 'application/pdf'
  if (supported.includes('image/jpeg')) return 'image/jpeg'
  throw new AppError(400, 'Formato non supportato dalla stampante')
}

function scanSettings(
  request: ScanRequest,
  source: SourceDetails,
  version: string,
  mime: string,
): string {
  // I valori interpolati sono già validati contro le capacità; la versione è solo cifre e punti.
  return `<?xml version="1.0" encoding="UTF-8"?>
<scan:ScanSettings xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm" xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03">
  <pwg:Version>${version}</pwg:Version>
  <pwg:ScanRegions>
    <pwg:ScanRegion>
      <pwg:Height>${Math.min(A4.height, source.maxHeight)}</pwg:Height>
      <pwg:ContentRegionUnits>escl:ThreeHundredthsOfInches</pwg:ContentRegionUnits>
      <pwg:Width>${Math.min(A4.width, source.maxWidth)}</pwg:Width>
      <pwg:XOffset>0</pwg:XOffset>
      <pwg:YOffset>0</pwg:YOffset>
    </pwg:ScanRegion>
  </pwg:ScanRegions>
  <pwg:InputSource>${request.source === 'platen' ? 'Platen' : 'Feeder'}</pwg:InputSource>
  <scan:ColorMode>${request.colorMode}</scan:ColorMode>
  <scan:XResolution>${request.resolution}</scan:XResolution>
  <scan:YResolution>${request.resolution}</scan:YResolution>
  <pwg:DocumentFormat>${mime}</pwg:DocumentFormat>
  <scan:DocumentFormatExt>${mime}</scan:DocumentFormatExt>${
    request.source === 'platen'
      ? ''
      : `\n  <scan:Duplex>${request.source === 'feeder-duplex'}</scan:Duplex>`
  }
</scan:ScanSettings>`
}

export function parseCapabilities(xml: string): Capabilities {
  const root = child(parser.parse(xml), 'ScannerCapabilities')
  if (root === undefined) throw new AppError(502, 'La stampante non supporta eSCL')
  const adf = child(root, 'Adf')
  const inputs: [ScanSource, unknown][] = [
    ['platen', child(child(root, 'Platen'), 'PlatenInputCaps')],
    ['feeder', child(adf, 'AdfSimplexInputCaps')],
    ['feeder-duplex', child(adf, 'AdfDuplexInputCaps')],
  ]
  const version = text(child(root, 'Version')) ?? ''
  return {
    version: /^\d+(\.\d+)*$/.test(version) ? version : '2.0',
    model: text(child(root, 'MakeAndModel')),
    sources: inputs
      .filter(([, caps]) => caps !== undefined)
      .map(([source, caps]) => parseSource(source, caps, root)),
  }
}

function parseSource(source: ScanSource, caps: unknown, root: unknown): SourceDetails {
  // Alcuni modelli definiscono i profili una volta sola, in cima, e li richiamano per nome.
  const find = (key: string) => {
    const own = collect(caps, key)
    return own.length > 0 ? own : collect(root, key)
  }
  const strings = (key: string) => find(key).flatMap((v) => text(v) ?? [])

  let resolutions = find('DiscreteResolution').map((r) => Number(text(child(r, 'XResolution'))))
  if (resolutions.length === 0) {
    const range = child(find('ResolutionRange')[0], 'XResolutionRange')
    const min = Number(text(child(range, 'Min')))
    const max = Number(text(child(range, 'Max')))
    resolutions = COMMON_RESOLUTIONS.filter((r) => r >= min && r <= max)
  }
  const modes = strings('ColorMode')
  return {
    source,
    colorModes: COLOR_MODES.filter((mode) => modes.includes(mode)),
    resolutions: [...new Set(resolutions.filter((r) => r > 0))].sort((a, b) => a - b),
    formats: [...strings('DocumentFormat'), ...strings('DocumentFormatExt')],
    maxWidth: Number(text(child(caps, 'MaxWidth'))) || A4.width,
    maxHeight: Number(text(child(caps, 'MaxHeight'))) || A4.height,
  }
}

function child(node: unknown, key: string): unknown {
  if (typeof node !== 'object' || node === null) return undefined
  return (node as Record<string, unknown>)[key]
}

function text(node: unknown): string | null {
  return typeof node === 'string' && node.trim() !== '' ? node.trim() : null
}

/** Tutti i valori di `key` a qualunque profondità, con le liste appiattite. */
function collect(node: unknown, key: string): unknown[] {
  if (typeof node !== 'object' || node === null) return []
  return Object.entries(node).flatMap(([k, value]) => {
    if (k !== key) return collect(value, key)
    const values: unknown[] = Array.isArray(value) ? value : [value]
    return values
  })
}
