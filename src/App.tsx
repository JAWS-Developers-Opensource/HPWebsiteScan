import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { Folder, User } from '../shared/types.ts'
import { api } from './api.ts'
import { Documents } from './Documents.tsx'
import { Login } from './Login.tsx'
import { ScanPanel } from './ScanPanel.tsx'

export function App() {
  const session = useQuery({ queryKey: ['session'], queryFn: api.session })

  if (session.isPending) return <p className="splash">Caricamento…</p>
  if (!session.data) {
    return (
      <div className="splash">
        <p role="alert">{session.error?.message}</p>
        <button className="button" onClick={() => void session.refetch()}>
          Riprova
        </button>
      </div>
    )
  }
  if (!session.data.user) return <Login devLogin={session.data.devLogin} />
  return <Workspace user={session.data.user} />
}

function Workspace({ user }: { user: User }) {
  const [folder, setFolder] = useState<Folder>('private')
  const [logoutError, setLogoutError] = useState<string | null>(null)

  const logout = async () => {
    try {
      const { redirect } = await api.logout()
      window.location.assign(redirect)
    } catch (error) {
      setLogoutError((error as Error).message)
    }
  }

  return (
    <>
      <header className="topbar">
        <h1>
          <img src="/icon.svg" alt="" width="28" height="28" />
          Scansioni
        </h1>
        <div className="account">
          <span title={user.email ?? undefined}>{user.name}</span>
          <button className="button quiet" onClick={() => void logout()}>
            Esci
          </button>
        </div>
      </header>
      {logoutError && (
        <p className="notice error" role="alert">
          {logoutError}
        </p>
      )}
      <main className="workspace">
        <ScanPanel onSaved={setFolder} />
        <Documents folder={folder} onFolderChange={setFolder} />
      </main>
    </>
  )
}
