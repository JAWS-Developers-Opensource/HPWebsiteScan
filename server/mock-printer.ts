import http from 'node:http'
import { PDFDocument, StandardFonts } from 'pdf-lib'

/** Finta stampante eSCL, per lo sviluppo senza hardware e per i test. */
export interface MockPrinterOptions {
  delayMs?: number
  adfState?: string
  /** Stato dell'alimentatore dopo l'ultimo foglio, per simulare un inceppamento. */
  adfStateAfterScan?: string
  feederPages?: number
}

export function createMockPrinter(options: MockPrinterOptions = {}) {
  const { delayMs = 0, feederPages = 3 } = options
  let adfState = options.adfState ?? 'ScannerAdfLoaded'
  let nextId = 1
  const jobs = new Map<string, { left: number; page: number }>()
  const settings: string[] = []
  const deleted: string[] = []

  const server = http.createServer((req, res) => {
    void handle(req, res).catch(() => res.writeHead(500).end())
  })

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = req.url ?? ''
    const xml = (body: string) => res.writeHead(200, { 'Content-Type': 'text/xml' }).end(body)
    if (url === '/eSCL/ScannerCapabilities') return xml(CAPABILITIES)
    if (url === '/eSCL/ScannerStatus') {
      return xml(`<?xml version="1.0"?><scan:ScannerStatus xmlns:pwg="p" xmlns:scan="s">
        <pwg:Version>2.63</pwg:Version><pwg:State>${jobs.size > 0 ? 'Processing' : 'Idle'}</pwg:State>
        <scan:AdfState>${adfState}</scan:AdfState></scan:ScannerStatus>`)
    }
    if (req.method === 'POST' && url === '/eSCL/ScanJobs') {
      let body = ''
      for await (const chunk of req) body += String(chunk)
      settings.push(body)
      const id = String(nextId++)
      jobs.set(id, { left: body.includes('Feeder') ? feederPages : 1, page: 1 })
      // Host volutamente irraggiungibile, come il nome interno che danno molte HP.
      return res.writeHead(201, { Location: `http://hp-interna.invalid/eSCL/ScanJobs/${id}` }).end()
    }
    const id = /^\/eSCL\/ScanJobs\/(\d+)/.exec(url)?.[1] ?? ''
    const job = jobs.get(id)
    if (!job) return res.writeHead(404).end()
    if (req.method === 'DELETE') {
      jobs.delete(id)
      deleted.push(id)
      return res.writeHead(200).end()
    }
    if (job.left === 0) {
      jobs.delete(id)
      adfState = options.adfStateAfterScan ?? adfState
      return res.writeHead(404).end()
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs))
    const pdf = await samplePage(job.page++)
    job.left--
    if (settings.at(-1)?.includes('Platen')) jobs.delete(id)
    return res.writeHead(200, { 'Content-Type': 'application/pdf' }).end(pdf)
  }

  return { server, settings, deleted }
}

async function samplePage(number: number) {
  const pdf = await PDFDocument.create()
  const font = await pdf.embedFont(StandardFonts.Helvetica)
  pdf.addPage([595, 842]).drawText(`Pagina di prova ${number}`, { x: 60, y: 760, size: 24, font })
  return Buffer.from(await pdf.save())
}

const inputCaps = (tag: string, resolutions: number[]) => `<scan:${tag}>
  <scan:MaxWidth>2550</scan:MaxWidth><scan:MaxHeight>3508</scan:MaxHeight>
  <scan:SettingProfiles><scan:SettingProfile>
    <scan:ColorModes><scan:ColorMode>BlackAndWhite1</scan:ColorMode>
      <scan:ColorMode>Grayscale8</scan:ColorMode><scan:ColorMode>RGB24</scan:ColorMode></scan:ColorModes>
    <scan:DocumentFormats><pwg:DocumentFormat>image/jpeg</pwg:DocumentFormat>
      <pwg:DocumentFormat>application/pdf</pwg:DocumentFormat></scan:DocumentFormats>
    <scan:SupportedResolutions><scan:DiscreteResolutions>${resolutions
      .map(
        (r) =>
          `<scan:DiscreteResolution><scan:XResolution>${r}</scan:XResolution><scan:YResolution>${r}</scan:YResolution></scan:DiscreteResolution>`,
      )
      .join('')}</scan:DiscreteResolutions></scan:SupportedResolutions>
  </scan:SettingProfile></scan:SettingProfiles></scan:${tag}>`

export const CAPABILITIES = `<?xml version="1.0" encoding="UTF-8"?>
<scan:ScannerCapabilities xmlns:pwg="http://www.pwg.org/schemas/2010/12/sm" xmlns:scan="http://schemas.hp.com/imaging/escl/2011/05/03">
<pwg:Version>2.63</pwg:Version><pwg:MakeAndModel>HP LaserJet MFP (simulata)</pwg:MakeAndModel>
<scan:Platen>${inputCaps('PlatenInputCaps', [100, 200, 300, 600])}</scan:Platen>
<scan:Adf>${inputCaps('AdfSimplexInputCaps', [100, 200, 300])}${inputCaps('AdfDuplexInputCaps', [100, 200, 300])}</scan:Adf>
</scan:ScannerCapabilities>`

if (import.meta.main) {
  createMockPrinter({ delayMs: 1_500 }).server.listen(8089, '127.0.0.1', () => {
    console.log('Stampante simulata su http://127.0.0.1:8089')
  })
}
