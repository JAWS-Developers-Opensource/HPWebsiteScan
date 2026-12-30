import '@fontsource-variable/instrument-sans'
import { QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { ApiError } from './api.ts'
import { App } from './App.tsx'
import './styles.css'

const client: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error) => {
      // Sessione scaduta: rileggendola si torna alla schermata di accesso.
      if (error instanceof ApiError && error.status === 401) {
        void client.invalidateQueries({ queryKey: ['session'] })
      }
    },
  }),
  defaultOptions: { queries: { retry: 1 } },
})

const root = document.getElementById('root')
if (!root) throw new Error('#root mancante')
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <App />
    </QueryClientProvider>
  </StrictMode>,
)
