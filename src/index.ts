import { spawn } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startServer } from './server.js'

function openBrowser(url: string): void {
  try {
    if (process.platform === 'win32') {
      const child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      })
      child.unref()
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref()
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref()
    }
  } catch {
    // print URL in console as fallback
  }
}

async function main(): Promise<void> {
  const projectDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const port = Number(process.env.PORT || 17931)
  const running = await startServer({ projectDir, port })
  console.log('====================================================')
  console.log('  ASR Harness 语音助手已启动')
  console.log(`  浏览器访问（含本次令牌）: ${running.url}`)
  console.log(`  监听地址: 127.0.0.1:${running.port}（仅本机回环）`)
  console.log('  按 Ctrl+C 停止服务')
  console.log('====================================================')

  if (process.env.OPEN_BROWSER !== '0' && !process.argv.includes('--no-open')) {
    openBrowser(running.url)
  }

  let closing = false
  const shutdown = async (): Promise<void> => {
    if (closing) return
    closing = true
    try {
      await running.close()
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
}

main().catch(err => {
  console.error('启动失败：', err instanceof Error ? err.message : String(err))
  process.exit(1)
})
