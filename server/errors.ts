/** Errore il cui messaggio può essere mostrato all'utente. */
export class AppError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
