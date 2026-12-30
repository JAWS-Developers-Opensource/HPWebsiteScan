import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type {
  ColorMode,
  Folder,
  ScanFormat,
  ScanJob,
  ScannerInfo,
  ScanSource,
} from '../shared/types.ts'
import { api } from './api.ts'

const SOURCES: Record<ScanSource, string> = {
  platen: 'Vetro (un foglio)',
  feeder: 'Alimentatore',
  'feeder-duplex': 'Alimentatore, fronte e retro',
}
const COLORS: Record<ColorMode, string> = {
  RGB24: 'Colore',
  Grayscale8: 'Grigi',
  BlackAndWhite1: 'Bianco e nero',
}
const HINTS: Record<ScanSource, string> = {
  platen: 'Appoggia il foglio sul vetro, con il lato scritto verso il basso.',
  feeder: "Inserisci i fogli nell'alimentatore: diventano un unico PDF.",
  'feeder-duplex': "Inserisci i fogli nell'alimentatore: vengono letti entrambi i lati.",
}

/** Il valore scelto se la stampante lo supporta, altrimenti quello preferito o il primo. */
function pick<T>(options: T[], chosen: T, preferred: T): T | undefined {
  if (options.includes(chosen)) return chosen
  return options.includes(preferred) ? preferred : options[0]
}

export function ScanPanel({ onSaved }: { onSaved: (folder: Folder) => void }) {
  const client = useQueryClient()
  const scanner = useQuery({
    queryKey: ['scanner'],
    queryFn: api.scanner,
    refetchInterval: 10_000,
  })
  const current = useQuery({
    queryKey: ['scan', 'current'],
    queryFn: api.currentScan,
    staleTime: Infinity,
  })
  const [startedId, setStartedId] = useState<string | null>(null)
  const jobId = startedId ?? current.data?.id ?? null
  const poll = useQuery({
    queryKey: ['scan', jobId],
    queryFn: () => api.scan(jobId ?? ''),
    enabled: jobId !== null,
    refetchInterval: (query) => (query.state.data?.status === 'scanning' ? 1_000 : false),
  })
  const job = jobId ? (poll.data ?? null) : null

  const [folder, setFolder] = useState<Folder>('private')
  const [name, setName] = useState('')
  const [chosenSource, setSource] = useState<ScanSource>('platen')
  const [chosenColor, setColor] = useState<ColorMode>('RGB24')
  const [chosenResolution, setResolution] = useState(300)
  const [chosenFormat, setFormat] = useState<ScanFormat>('pdf')

  const sources = scanner.data?.sources ?? []
  const source = pick(
    sources.map((s) => s.source),
    chosenSource,
    'platen',
  )
  const caps = sources.find((s) => s.source === source)
  const colorMode = pick(caps?.colorModes ?? [], chosenColor, 'RGB24')
  const resolution = pick(caps?.resolutions ?? [], chosenResolution, 300)
  // Il JPEG non esiste a un bit per pixel.
  const format = colorMode === 'BlackAndWhite1' ? 'pdf' : chosenFormat

  const start = useMutation({
    mutationFn: api.startScan,
    onSuccess: (started) => {
      client.setQueryData(['scan', started.id], started)
      setStartedId(started.id)
    },
  })
  const cancel = useMutation({ mutationFn: api.cancelScan })

  const handled = useRef<string | null>(null)
  useEffect(() => {
    if (job?.status !== 'done' || handled.current === job.id) return
    handled.current = job.id
    setName('')
    onSaved(job.folder)
    void client.invalidateQueries({ queryKey: ['documents'] })
  }, [job, client, onSaved])

  const scanning = start.isPending || job?.status === 'scanning'
  const ready = scanner.data?.state === 'idle' && source && colorMode && resolution
  const emptyFeeder = source !== 'platen' && scanner.data?.feederLoaded === false

  return (
    <section className="scan" aria-labelledby="scan-title">
      <div className="scan-head">
        <h2 id="scan-title">Nuova scansione</h2>
        <PrinterStatus info={scanner.data} scanning={scanning} />
      </div>

      <div className={scanning ? 'bed scanning' : 'bed'} aria-hidden="true">
        <div className="sheet">
          <i />
          <i />
          <i />
          <i />
        </div>
        <div className="beam" />
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault()
          if (!ready) return
          start.mutate({
            source,
            colorMode,
            resolution,
            format,
            folder,
            ...(name.trim() ? { name: name.trim() } : {}),
          })
        }}
      >
        <fieldset disabled={scanning}>
          <legend>Salva in</legend>
          <div className="segments">
            <label>
              <input
                type="radio"
                name="folder"
                checked={folder === 'private'}
                onChange={() => setFolder('private')}
              />
              <span>I miei documenti</span>
            </label>
            <label>
              <input
                type="radio"
                name="folder"
                checked={folder === 'shared'}
                onChange={() => setFolder('shared')}
              />
              <span>Cartella comune</span>
            </label>
          </div>
          {folder === 'shared' && (
            <p className="hint">Tutti la vedranno. Solo tu potrai prenderla.</p>
          )}
        </fieldset>

        <fieldset disabled={scanning || !caps}>
          <label>
            Nome (facoltativo)
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={120}
              placeholder="Data e ora"
            />
          </label>
          <label>
            Sorgente
            <select value={source ?? ''} onChange={(e) => setSource(e.target.value as ScanSource)}>
              {sources.map((s) => (
                <option key={s.source} value={s.source}>
                  {SOURCES[s.source]}
                </option>
              ))}
            </select>
          </label>
          <div className="triple">
            <label>
              Colore
              <select
                value={colorMode ?? ''}
                onChange={(e) => setColor(e.target.value as ColorMode)}
              >
                {caps?.colorModes.map((mode) => (
                  <option key={mode} value={mode}>
                    {COLORS[mode]}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Qualità
              <select
                value={resolution ?? ''}
                onChange={(e) => setResolution(Number(e.target.value))}
              >
                {caps?.resolutions.map((dpi) => (
                  <option key={dpi} value={dpi}>
                    {dpi} dpi
                  </option>
                ))}
              </select>
            </label>
            <label>
              Formato
              <select
                value={format}
                onChange={(e) => setFormat(e.target.value as ScanFormat)}
                disabled={colorMode === 'BlackAndWhite1'}
              >
                <option value="pdf">PDF</option>
                <option value="jpeg">JPEG</option>
              </select>
            </label>
          </div>
        </fieldset>

        {source && !scanning && (
          <p className="hint">
            {emptyFeeder ? "L'alimentatore è vuoto: inserisci i fogli." : HINTS[source]}
          </p>
        )}

        {scanning ? (
          <button
            type="button"
            className="button wide"
            disabled={!job || cancel.isPending}
            onClick={() => job && cancel.mutate(job.id)}
          >
            Annulla scansione
          </button>
        ) : (
          <button className="button primary wide" disabled={!ready || emptyFeeder}>
            Scansiona
          </button>
        )}
      </form>

      <div aria-live="polite">
        <Outcome
          job={scanning ? null : job}
          error={start.error ?? cancel.error ?? poll.error ?? scanner.error}
        />
        {scanning && (
          <p className="notice">
            Scansione in corso{job && job.pages > 0 ? `, ricevuti: ${job.pages}` : ''}…
          </p>
        )}
      </div>
    </section>
  )
}

function PrinterStatus({ info, scanning }: { info: ScannerInfo | undefined; scanning: boolean }) {
  if (!info) return <span className="status">Cerco la stampante…</span>
  const label = !info.online
    ? 'Non raggiungibile'
    : scanning
      ? 'In scansione'
      : info.state === 'idle'
        ? 'Pronta'
        : 'Occupata'
  return (
    <span className={`status ${info.online ? (scanning ? 'busy' : info.state) : 'offline'}`}>
      {info.model ? `${info.model}: ${label.toLowerCase()}` : `Stampante: ${label.toLowerCase()}`}
    </span>
  )
}

function Outcome({ job, error }: { job: ScanJob | null; error: Error | null }) {
  if (error) return <p className="notice error">{error.message}</p>
  if (!job) return null
  if (job.status === 'failed') return <p className="notice error">{job.error}</p>
  if (job.status === 'cancelled') return <p className="notice">Scansione annullata.</p>
  if (job.status !== 'done') return null
  return (
    <p className="notice success">
      Salvata {job.folder === 'shared' ? 'nella cartella comune' : 'nei tuoi documenti'}.
    </p>
  )
}
