import { PDFDocument } from 'pdf-lib'
import { expect, test, vi } from 'vitest'
import type { ScanRequest } from '../shared/types.ts'
import { EsclClient, parseCapabilities } from './escl.ts'
import { assemble } from './files.ts'
import type { MockPrinterOptions } from './mock-printer.ts'
import { startPrinter } from './test-helpers.ts'

const request: ScanRequest = {
  source: 'feeder',
  colorMode: 'Grayscale8',
  resolution: 200,
  format: 'pdf',
  folder: 'private',
}
const signal = new AbortController().signal

async function scanWith(options: MockPrinterOptions, overrides: Partial<ScanRequest> = {}) {
  const printer = await startPrinter(options)
  const client = new EsclClient(printer.url)
  return { printer, result: client.scan({ ...request, ...overrides }, signal, vi.fn()) }
}

test('legge stato e capacità', async () => {
  const { url } = await startPrinter()
  expect(await new EsclClient(url).getInfo()).toMatchObject({
    online: true,
    state: 'idle',
    feederLoaded: true,
    sources: [
      { source: 'platen', resolutions: [100, 200, 300, 600] },
      { source: 'feeder' },
      { source: 'feeder-duplex' },
    ],
  })
})

test("le pagine dell'alimentatore diventano un solo PDF", async () => {
  const { printer, result } = await scanWith({ feederPages: 3 }, { source: 'feeder-duplex' })
  const files = await assemble(await result, 'pdf', 200)
  expect(files).toHaveLength(1)
  expect(files[0]).toMatchObject({ mime: 'application/pdf', pages: 3 })
  expect((await PDFDocument.load(files[0]!.data)).getPageCount()).toBe(3)
  expect(printer.settings[0]).toContain('<scan:Duplex>true</scan:Duplex>')
  expect(printer.settings[0]).toContain('<pwg:InputSource>Feeder</pwg:InputSource>')
  expect(printer.settings[0]).toContain('<scan:XResolution>200</scan:XResolution>')
})

test('un inceppamento fa fallire la scansione invece di perdere pagine', async () => {
  const { result } = await scanWith({ adfStateAfterScan: 'ScannerAdfJam' })
  await expect(result).rejects.toThrow('inceppato')
})

test("con l'alimentatore vuoto non avvia il lavoro", async () => {
  const { printer, result } = await scanWith({ adfState: 'ScannerAdfEmpty' })
  await expect(result).rejects.toThrow('vuoto')
  expect(printer.settings).toEqual([])
})

test('rifiuta opzioni che la stampante non ha', async () => {
  const { result } = await scanWith({}, { resolution: 1200 })
  await expect(result).rejects.toThrow('Risoluzione')
})

test('capisce profili condivisi e risoluzioni a intervallo', () => {
  const caps = parseCapabilities(`<s:ScannerCapabilities xmlns:s="s" xmlns:p="p">
    <p:Version>2.0"/&gt;</p:Version>
    <s:SettingProfiles><s:SettingProfile name="p0">
      <s:ColorModes><s:ColorMode>RGB24</s:ColorMode></s:ColorModes>
      <s:DocumentFormats><p:DocumentFormat>image/jpeg</p:DocumentFormat></s:DocumentFormats>
      <s:SupportedResolutions><s:ResolutionRange><s:XResolutionRange>
        <s:Min>100</s:Min><s:Max>300</s:Max></s:XResolutionRange></s:ResolutionRange>
      </s:SupportedResolutions></s:SettingProfile></s:SettingProfiles>
    <s:Platen><s:PlatenInputCaps><s:MaxWidth>2550</s:MaxWidth></s:PlatenInputCaps></s:Platen>
  </s:ScannerCapabilities>`)
  expect(caps.version).toBe('2.0')
  expect(caps.sources).toMatchObject([
    { source: 'platen', colorModes: ['RGB24'], resolutions: [100, 150, 200, 300], maxWidth: 2550 },
  ])
})

test('se la stampante dà solo JPEG, il PDF viene creato qui con le misure giuste', async () => {
  // JPEG grigio 1x1.
  const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==',
    'base64',
  )
  const [file] = await assemble([jpeg, jpeg], 'pdf', 72)
  const pdf = await PDFDocument.load(file!.data)
  expect(pdf.getPageCount()).toBe(2)
  expect(pdf.getPage(0).getSize()).toEqual({ width: 1, height: 1 })
})
