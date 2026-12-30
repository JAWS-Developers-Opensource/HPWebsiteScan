import type {
  DocumentView,
  Folder,
  ScanJob,
  ScannerInfo,
  ScanRequest,
  SessionInfo,
} from '../shared/types.ts'

export class ApiError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response
  try {
    response = await fetch(`/api${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
    })
  } catch {
    throw new ApiError(0, 'Server non raggiungibile: controlla la connessione')
  }
  if (!response.ok) {
    const data = (await response.json().catch(() => null)) as { error?: string } | null
    throw new ApiError(response.status, data?.error ?? `Errore del server (${response.status})`)
  }
  return (response.status === 204 ? undefined : await response.json()) as T
}

export const api = {
  session: () => call<SessionInfo>('GET', '/auth/session'),
  devLogin: (name: string) => call<void>('POST', '/auth/dev', { name }),
  logout: () => call<{ redirect: string }>('POST', '/auth/logout'),
  scanner: () => call<ScannerInfo>('GET', '/scanner'),
  startScan: (request: ScanRequest) => call<ScanJob>('POST', '/scans', request),
  currentScan: () => call<ScanJob | null>('GET', '/scans/current'),
  scan: (id: string) => call<ScanJob>('GET', `/scans/${id}`),
  cancelScan: (id: string) => call<void>('DELETE', `/scans/${id}`),
  documents: (folder: Folder) => call<DocumentView[]>('GET', `/documents?folder=${folder}`),
  claim: (id: string) => call<void>('POST', `/documents/${id}/claim`),
  share: (id: string) => call<void>('POST', `/documents/${id}/share`),
  rename: (id: string, name: string) => call<void>('PATCH', `/documents/${id}`, { name }),
  remove: (id: string) => call<void>('DELETE', `/documents/${id}`),
  fileUrl: (id: string, download = false) =>
    `/api/documents/${id}/file${download ? '?download' : ''}`,
}
