import { mkdir, readdir, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, test, vi } from 'vitest'
import { InboxWatcher } from './inbox.ts'
import { tempDir, testStore } from './test-helpers.ts'

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])

test('importa un file solo quando la stampante ha finito di scriverlo', async () => {
  const [dir, store] = [tempDir(), testStore()]
  const inbox = new InboxWatcher(dir, store)
  const file = path.join(dir, 'scan0001.png')

  await writeFile(file, png.subarray(0, 9))
  await inbox.poll()
  await writeFile(file, png)
  await inbox.poll()
  expect(store.listDocuments('shared', 'nessuno')).toEqual([])

  await inbox.poll()
  expect(store.listDocuments('shared', 'nessuno')).toMatchObject([
    { name: 'scan0001', mime: 'image/png', size: png.length, scannedBy: null, canClaim: true },
  ])
  expect(await readdir(dir)).toEqual([])
})

test('dopo un crash riprende senza creare duplicati', async () => {
  const [dir, store] = [tempDir(), testStore()]
  const id = '3f1c1f5e-8a55-4b0e-9c55-0d6d3f0b7a11'
  const file = path.join(dir, `.importing-${id}-foglio.png`)

  await writeFile(file, png)
  await new InboxWatcher(dir, store).poll()
  await writeFile(file, png)
  await new InboxWatcher(dir, store).poll()

  expect(store.listDocuments('shared', 'nessuno')).toMatchObject([{ id, name: 'foglio' }])
  expect(await readdir(dir)).toEqual([])
})

test('lascia al loro posto collegamenti, cartelle e file non riconosciuti', async () => {
  const warn = vi.spyOn(console, 'warn').mockReturnValue()
  const [dir, store] = [tempDir(), testStore()]
  await writeFile(path.join(dir, 'finto.pdf'), '<html>')
  await writeFile(path.join(dir, 'note.txt'), 'ciao')
  await mkdir(path.join(dir, 'cartella.pdf'))
  await symlink('/etc/hostname', path.join(dir, 'link.pdf'))

  const inbox = new InboxWatcher(dir, store)
  for (let i = 0; i < 4; i++) await inbox.poll()

  expect(store.listDocuments('shared', 'nessuno')).toEqual([])
  expect(await readdir(dir)).toHaveLength(4)
  expect(warn).toHaveBeenCalledTimes(1)
})
