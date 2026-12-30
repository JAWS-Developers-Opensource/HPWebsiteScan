import { mkdirSync } from 'node:fs'
import { createApp } from './app.ts'
import { type Config, loadConfig } from './config.ts'
import { InboxWatcher } from './inbox.ts'
import { Store } from './store.ts'

function readConfig(): Config {
  try {
    return loadConfig(process.env)
  } catch (error) {
    console.error((error as Error).message)
    process.exit(1)
  }
}

const config = readConfig()
if (config.production && !config.secureCookies) {
  console.warn('APP_URL non è https: sessioni e documenti viaggiano in chiaro sulla rete.')
}

const store = new Store(config.dataDir)
if (config.inboxDir) {
  mkdirSync(config.inboxDir, { recursive: true })
  new InboxWatcher(config.inboxDir, store).start()
}

const server = createApp(config, store).listen(config.port, (error) => {
  if (error) throw error
  console.log(`Server in ascolto sulla porta ${config.port} (${config.appUrl})`)
})

const shutdown = () => {
  server.close(() => {
    store.close()
    process.exit(0)
  })
  setTimeout(() => process.exit(0), 5_000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
