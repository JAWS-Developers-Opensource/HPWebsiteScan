export type ScanSource = 'platen' | 'feeder' | 'feeder-duplex'
export type ColorMode = 'RGB24' | 'Grayscale8' | 'BlackAndWhite1'
export type ScanFormat = 'pdf' | 'jpeg'
export type Folder = 'private' | 'shared'

export interface User {
  id: string
  name: string
  email: string | null
}

export interface SessionInfo {
  user: User | null
  devLogin: boolean
}

export interface SourceCapabilities {
  source: ScanSource
  colorModes: ColorMode[]
  resolutions: number[]
}

export interface ScannerInfo {
  online: boolean
  state: 'idle' | 'busy' | 'offline'
  model: string | null
  /** null quando la stampante non ha un alimentatore o non ne comunica lo stato. */
  feederLoaded: boolean | null
  sources: SourceCapabilities[]
}

export interface ScanRequest {
  source: ScanSource
  colorMode: ColorMode
  resolution: number
  format: ScanFormat
  folder: Folder
  name?: string
}

export interface ScanJob {
  id: string
  status: 'scanning' | 'done' | 'failed' | 'cancelled'
  folder: Folder
  pages: number
  error: string | null
}

export interface DocumentView {
  id: string
  name: string
  mime: string
  size: number
  pages: number | null
  createdAt: string
  folder: Folder
  /** null = scansione avviata dal pannello della stampante, autore sconosciuto. */
  scannedBy: string | null
  canClaim: boolean
  canManage: boolean
}
