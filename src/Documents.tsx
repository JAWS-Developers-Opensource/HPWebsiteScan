import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { DocumentView, Folder } from '../shared/types.ts'
import { api } from './api.ts'

interface Props {
  folder: Folder
  onFolderChange: (folder: Folder) => void
}
type DialogState = { kind: 'rename' | 'delete'; doc: DocumentView } | null

const KINDS: Record<string, string> = {
  'application/pdf': 'PDF',
  'image/jpeg': 'JPG',
  'image/png': 'PNG',
  'image/tiff': 'TIF',
}
const dateFormat = new Intl.DateTimeFormat('it', { dateStyle: 'medium', timeStyle: 'short' })
const numberFormat = new Intl.NumberFormat('it', { maximumFractionDigits: 1 })

function formatSize(bytes: number) {
  return bytes < 1_000_000
    ? `${Math.max(1, Math.round(bytes / 1_000))} kB`
    : `${numberFormat.format(bytes / 1_000_000)} MB`
}

export function Documents({ folder, onFolderChange }: Props) {
  const client = useQueryClient()
  const documents = useQuery({
    queryKey: ['documents', folder],
    queryFn: () => api.documents(folder),
    refetchInterval: 5_000,
  })
  const [dialog, setDialog] = useState<DialogState>(null)
  const refresh = () => client.invalidateQueries({ queryKey: ['documents'] })
  const claim = useMutation({ mutationFn: api.claim, onSettled: refresh })
  const share = useMutation({ mutationFn: api.share, onSettled: refresh })
  const actionError = claim.error ?? share.error
  const pending = claim.isPending || share.isPending

  const changeFolder = (next: Folder) => {
    claim.reset()
    share.reset()
    onFolderChange(next)
  }

  return (
    <section className="documents" aria-label="Documenti">
      <nav className="folders" aria-label="Cartelle">
        <button
          aria-current={folder === 'private' ? 'page' : undefined}
          onClick={() => changeFolder('private')}
        >
          I miei documenti
        </button>
        <button
          aria-current={folder === 'shared' ? 'page' : undefined}
          onClick={() => changeFolder('shared')}
        >
          Cartella comune
        </button>
      </nav>

      {actionError && (
        <p className="notice error" role="alert">
          {actionError.message}
        </p>
      )}
      {documents.error && (
        <p className="notice error" role="alert">
          {documents.error.message}
        </p>
      )}
      {documents.isPending && <p className="empty">Caricamento…</p>}
      {documents.data?.length === 0 && (
        <p className="empty">
          {folder === 'private'
            ? 'Qui trovi le tue scansioni, visibili solo a te. Fai la prima dal pannello di scansione.'
            : 'Nessuna scansione da prendere. Quelle salvate qui sono visibili a tutti.'}
        </p>
      )}

      <ul>
        {documents.data?.map((doc) => (
          <li key={doc.id}>
            <span className="kind" aria-hidden="true">
              {KINDS[doc.mime] ?? 'FILE'}
            </span>
            <div className="info">
              <a href={api.fileUrl(doc.id)} target="_blank" rel="noreferrer">
                {doc.name}
              </a>
              <small>{describe(doc)}</small>
            </div>
            <div className="actions">
              {doc.canClaim && (
                <button
                  className="button claim"
                  disabled={pending}
                  onClick={() => claim.mutate(doc.id)}
                  aria-label={`È mia: sposta ${doc.name} nei miei documenti`}
                >
                  È mia
                </button>
              )}
              <a
                className="button quiet"
                href={api.fileUrl(doc.id, true)}
                aria-label={`Scarica ${doc.name}`}
              >
                Scarica
              </a>
              {doc.canManage && (
                <>
                  <button
                    className="button quiet"
                    onClick={() => setDialog({ kind: 'rename', doc })}
                    aria-label={`Rinomina ${doc.name}`}
                  >
                    Rinomina
                  </button>
                  {doc.folder === 'private' && (
                    <button
                      className="button quiet"
                      disabled={pending}
                      onClick={() => share.mutate(doc.id)}
                      aria-label={`Metti ${doc.name} nella cartella comune`}
                    >
                      Metti in comune
                    </button>
                  )}
                  <button
                    className="button quiet danger"
                    onClick={() => setDialog({ kind: 'delete', doc })}
                    aria-label={`Elimina ${doc.name}`}
                  >
                    Elimina
                  </button>
                </>
              )}
            </div>
          </li>
        ))}
      </ul>

      {dialog && (
        <DocumentDialog
          key={`${dialog.kind}-${dialog.doc.id}`}
          {...dialog}
          onClose={() => setDialog(null)}
          onDone={refresh}
        />
      )}
    </section>
  )
}

function describe(doc: DocumentView) {
  const parts = [dateFormat.format(new Date(doc.createdAt))]
  if (doc.folder === 'shared') {
    parts.push(doc.scannedBy ? `di ${doc.scannedBy}` : 'dal pannello della stampante')
  }
  if (doc.pages !== null) parts.push(doc.pages === 1 ? '1 pagina' : `${doc.pages} pagine`)
  parts.push(formatSize(doc.size))
  return parts.join(' · ')
}

interface DialogProps {
  kind: 'rename' | 'delete'
  doc: DocumentView
  onClose: () => void
  onDone: () => Promise<void>
}

function DocumentDialog({ kind, doc, onClose, onDone }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const [name, setName] = useState(doc.name)
  const action = useMutation({
    mutationFn: () => (kind === 'rename' ? api.rename(doc.id, name.trim()) : api.remove(doc.id)),
    onSuccess: async () => {
      await onDone()
      onClose()
    },
  })
  useEffect(() => {
    if (!ref.current?.open) ref.current?.showModal()
  }, [])

  return (
    <dialog ref={ref} onClose={onClose} aria-labelledby="dialog-title">
      <form
        onSubmit={(event) => {
          event.preventDefault()
          action.mutate()
        }}
      >
        <h2 id="dialog-title">{kind === 'rename' ? 'Rinomina' : 'Eliminare il documento?'}</h2>
        {kind === 'rename' ? (
          <label>
            Nome
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={120}
              autoFocus
            />
          </label>
        ) : (
          <p>«{doc.name}» verrà eliminato definitivamente.</p>
        )}
        {action.error && (
          <p className="notice error" role="alert">
            {action.error.message}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            Annulla
          </button>
          <button
            className={kind === 'rename' ? 'button primary' : 'button destructive'}
            disabled={action.isPending || name.trim() === ''}
          >
            {kind === 'rename' ? 'Salva' : 'Elimina'}
          </button>
        </div>
      </form>
    </dialog>
  )
}
