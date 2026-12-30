import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DocumentView, Folder, User } from '../shared/types.ts'
import { AppError } from './errors.ts'

interface DocumentRow {
  id: string
  name: string
  mime: string
  size: number
  pages: number | null
  created_at: number
  scanned_by: string | null
  owner_id: string | null
  scanner_name: string | null
}

export interface NewDocument {
  id?: string
  name: string
  mime: string
  data: Uint8Array
  pages: number | null
  /** null = arrivato dal pannello della stampante. */
  scannedBy: string | null
  /** null = cartella comune. */
  ownerId: string | null
}

const SELECT = `SELECT d.*, u.name AS scanner_name
  FROM documents d LEFT JOIN users u ON u.id = d.scanned_by`

const hash = (token: string) => createHash('sha256').update(token).digest('hex')

/** Metadati in SQLite, contenuti in DATA_DIR/documents con l'id come nome file. */
export class Store {
  private readonly db: DatabaseSync
  private readonly filesDir: string

  constructor(dataDir: string) {
    this.filesDir = path.resolve(dataDir, 'documents')
    mkdirSync(this.filesDir, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path.join(dataDir, 'app.db'))
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        subject TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        email TEXT
      );
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        pages INTEGER,
        created_at INTEGER NOT NULL,
        scanned_by TEXT REFERENCES users(id),
        owner_id TEXT REFERENCES users(id)
      );
      CREATE INDEX IF NOT EXISTS documents_owner ON documents(owner_id, created_at);
    `)
  }

  close() {
    this.db.close()
  }

  upsertUser(subject: string, name: string, email: string | null): User {
    const row = this.db
      .prepare(
        `INSERT INTO users (id, subject, name, email) VALUES (?, ?, ?, ?)
         ON CONFLICT(subject) DO UPDATE SET name = excluded.name, email = excluded.email
         RETURNING id, name, email`,
      )
      .get(randomUUID(), subject, name, email)
    return { ...row } as unknown as User
  }

  createSession(userId: string, ttlMs: number): string {
    this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(Date.now())
    const token = randomBytes(32).toString('base64url')
    this.db
      .prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
      .run(hash(token), userId, Date.now() + ttlMs)
    return token
  }

  sessionUser(token: string): User | null {
    const row = this.db
      .prepare(
        `SELECT u.id, u.name, u.email FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.token_hash = ? AND s.expires_at > ?`,
      )
      .get(hash(token), Date.now())
    return row ? ({ ...row } as unknown as User) : null
  }

  deleteSession(token: string) {
    this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hash(token))
  }

  filePath(id: string) {
    return path.join(this.filesDir, id)
  }

  hasDocument(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM documents WHERE id = ?').get(id) !== undefined
  }

  async addDocument(doc: NewDocument): Promise<string> {
    const id = doc.id ?? randomUUID()
    const file = this.filePath(id)
    const temp = `${file}.tmp`
    try {
      await writeFile(temp, doc.data, { mode: 0o600 })
      await rename(temp, file)
      this.db
        .prepare(
          `INSERT INTO documents (id, name, mime, size, pages, created_at, scanned_by, owner_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          doc.name,
          doc.mime,
          doc.data.byteLength,
          doc.pages,
          Date.now(),
          doc.scannedBy,
          doc.ownerId,
        )
    } catch (error) {
      await rm(temp, { force: true })
      await rm(file, { force: true })
      throw error
    }
    return id
  }

  listDocuments(folder: Folder, userId: string): DocumentView[] {
    const order = 'ORDER BY d.created_at DESC, d.rowid DESC'
    const rows =
      folder === 'shared'
        ? this.db.prepare(`${SELECT} WHERE d.owner_id IS NULL ${order}`).all()
        : this.db.prepare(`${SELECT} WHERE d.owner_id = ? ${order}`).all(userId)
    return (rows as unknown as DocumentRow[]).map((row) => toView(row, userId))
  }

  /** Un documento privato altrui risponde 404, così non se ne rivela l'esistenza. */
  getDocument(id: string, userId: string): DocumentView {
    const row = this.db
      .prepare(`${SELECT} WHERE d.id = ? AND (d.owner_id IS NULL OR d.owner_id = ?)`)
      .get(id, userId) as unknown as DocumentRow | undefined
    if (!row) throw new AppError(404, 'Documento non trovato')
    return toView(row, userId)
  }

  claim(id: string, userId: string) {
    // Condizione e modifica in un'unica istruzione: di due claim simultanei ne passa uno solo.
    const { changes } = this.db
      .prepare(
        `UPDATE documents SET owner_id = ?1
         WHERE id = ?2 AND owner_id IS NULL AND (scanned_by IS NULL OR scanned_by = ?1)`,
      )
      .run(userId, id)
    if (changes === 0) {
      const doc = this.getDocument(id, userId)
      if (doc.folder === 'shared') {
        throw new AppError(403, 'Solo chi ha fatto la scansione può prenderla')
      }
    }
  }

  share(id: string, userId: string) {
    const { changes } = this.db
      .prepare('UPDATE documents SET owner_id = NULL WHERE id = ? AND owner_id = ?')
      .run(id, userId)
    if (changes === 0) throw new AppError(404, 'Documento non trovato')
  }

  rename(id: string, userId: string, name: string) {
    this.assertCanManage(id, userId)
    this.db.prepare('UPDATE documents SET name = ? WHERE id = ?').run(name, id)
  }

  async deleteDocument(id: string, userId: string) {
    this.assertCanManage(id, userId)
    this.db.prepare('DELETE FROM documents WHERE id = ?').run(id)
    await rm(this.filePath(id), { force: true })
  }

  private assertCanManage(id: string, userId: string) {
    if (!this.getDocument(id, userId).canManage) {
      throw new AppError(403, 'Solo chi ha fatto la scansione può modificarla')
    }
  }
}

function toView(row: DocumentRow, userId: string): DocumentView {
  const shared = row.owner_id === null
  return {
    id: row.id,
    name: row.name,
    mime: row.mime,
    size: row.size,
    pages: row.pages,
    createdAt: new Date(row.created_at).toISOString(),
    folder: shared ? 'shared' : 'private',
    scannedBy: row.scanner_name,
    canClaim: shared && (row.scanned_by === null || row.scanned_by === userId),
    canManage: row.owner_id === userId || (shared && row.scanned_by === userId),
  }
}
