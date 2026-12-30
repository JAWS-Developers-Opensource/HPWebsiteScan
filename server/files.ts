import { PDFDocument } from 'pdf-lib'
import type { ScanFormat } from '../shared/types.ts'
import { AppError } from './errors.ts'

const EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/tiff': 'tif',
}

/** Il tipo si ricava dal contenuto: estensione e Content-Type non sono affidabili. */
export function sniffMime(data: Uint8Array): string | null {
  const head = Buffer.from(data.subarray(0, 8))
  if (head.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf'
  if (head.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'image/jpeg'
  if (head.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  const magic = head.subarray(0, 4).toString('latin1')
  if (magic === 'II*\0' || magic === 'MM\0*') return 'image/tiff'
  return null
}

export function downloadName(name: string, mime: string) {
  return `${name}.${EXTENSIONS[mime] ?? 'bin'}`
}

export async function countPages(data: Uint8Array, mime: string): Promise<number | null> {
  if (mime === 'image/tiff') return null
  if (mime !== 'application/pdf') return 1
  try {
    const pdf = await PDFDocument.load(data, { ignoreEncryption: true, updateMetadata: false })
    return pdf.getPageCount()
  } catch {
    return null
  }
}

/** Converte ciò che la stampante ha inviato nei file da salvare. */
export async function assemble(
  parts: Uint8Array[],
  format: ScanFormat,
  resolution: number,
): Promise<{ data: Uint8Array; mime: string; pages: number | null }[]> {
  const mimes = parts.map(sniffMime)
  if (mimes.some((m) => m !== 'application/pdf' && m !== 'image/jpeg')) {
    throw new AppError(502, 'La stampante ha inviato un file in un formato inatteso')
  }
  if (format === 'jpeg') {
    if (mimes.some((m) => m !== 'image/jpeg')) {
      throw new AppError(502, 'La stampante non ha inviato un JPEG: riprova in PDF')
    }
    return parts.map((data) => ({ data, mime: 'image/jpeg', pages: 1 }))
  }
  const [first] = parts
  if (first && parts.length === 1 && mimes[0] === 'application/pdf') {
    return [{ data: first, mime: 'application/pdf', pages: await countPages(first, mimes[0]) }]
  }

  const merged = await PDFDocument.create()
  for (const [i, part] of parts.entries()) {
    if (mimes[i] === 'application/pdf') {
      const pdf = await PDFDocument.load(part)
      for (const page of await merged.copyPages(pdf, pdf.getPageIndices())) merged.addPage(page)
    } else {
      // Copia: pdf-lib legge dall'inizio del buffer condiviso e ignora l'offset dei Buffer di Node.
      const image = await merged.embedJpg(new Uint8Array(part))
      const width = (image.width / resolution) * 72
      const height = (image.height / resolution) * 72
      merged.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height })
    }
  }
  return [{ data: await merged.save(), mime: 'application/pdf', pages: merged.getPageCount() }]
}
