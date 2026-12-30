import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { api } from './api.ts'

export function Login({ devLogin }: { devLogin: boolean }) {
  const failed = new URLSearchParams(window.location.search).get('login') === 'failed'
  return (
    <main className="login">
      <img src="/icon.svg" alt="" width="56" height="56" />
      <h1>Scansioni</h1>
      <p>Metti il foglio nella stampante, scansiona da qui e ritrova il file nella tua cartella.</p>
      {failed && (
        <p className="notice error" role="alert">
          Accesso non riuscito. Riprova; se succede ancora, avvisa chi gestisce authentik.
        </p>
      )}
      {devLogin ? (
        <DevLogin />
      ) : (
        <a className="button primary" href="/api/auth/login">
          Accedi con authentik
        </a>
      )}
    </main>
  )
}

function DevLogin() {
  const [name, setName] = useState('')
  const client = useQueryClient()
  const login = useMutation({
    mutationFn: () => api.devLogin(name),
    onSuccess: () => client.invalidateQueries({ queryKey: ['session'] }),
  })
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        login.mutate()
      }}
    >
      <label>
        Nome (accesso di sviluppo)
        <input value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} />
      </label>
      <button className="button primary" disabled={login.isPending}>
        Entra
      </button>
      {login.error && (
        <p className="notice error" role="alert">
          {login.error.message}
        </p>
      )}
    </form>
  )
}
