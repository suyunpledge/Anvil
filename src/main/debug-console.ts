import { createServer, type Socket } from 'node:net'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { OutputBuffer } from './output-buffer'

// A separate duplex channel keeps arbitrary program text out of GDB's command stream.
export async function openDebugConsole(directory: string, emit: (text: string) => void) {
  const name = process.platform === 'win32' ? '\\\\.\\pipe\\anvil-debug-' + randomUUID() : path.join(directory, 'stdio.sock')
  const output = new OutputBuffer((_stream, text) => emit(text))
  let peer: Socket | undefined
  let connected = false
  const server = createServer(socket => {
    if (connected) { socket.destroy(); return }
    connected = true
    peer = socket
    server.close()
    socket.setEncoding('utf8').on('data', text => output.write('stdout', String(text)))
    socket.on('error', () => socket.destroy())
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(name, resolve)
  })
  return {
    name,
    get connected() { return connected },
    input(line: string): Promise<boolean> {
      const socket = peer
      if (!socket?.writable || socket.destroyed || socket.writableLength > 65536) return Promise.resolve(false)
      return new Promise(resolve => {
        socket.write(line + '\n', error => resolve(!error))
        output.write('stdout', line + '\n')
      })
    },
    async close() {
      if (server.listening) server.close()
      const socket = peer
      if (socket && !socket.closed) {
        // Let the last bytes arrive before publishing the final debug state.
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => socket.destroy(), 750)
          socket.once('close', () => { clearTimeout(timer); resolve() })
        })
      }
      output.flush()
    }
  }
}
