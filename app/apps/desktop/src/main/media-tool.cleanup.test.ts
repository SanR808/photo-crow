import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it } from 'vitest'
import { createMediaTool } from './media-tool'

// Exercise the real execFile callback, including forced termination with an open file.
it.runIf(process.platform === 'win32').each(['failure', 'stop', 'success'])(
  'WEB-03 W5.3 ERR-104 · version probe removes nested TEMP files after %s', async mode => {
    const root = await mkdtemp(join(tmpdir(), 'crow-probe-'))
    try {
      const bin = join(root, 'bin')
      const tool = createMediaTool(root)
      const release = join(root, 'release.json')
      const install = async (body: string) => {
        await writeFile(join(root, 'probe.cs'), `
          using System;
          using System.IO;
          class Probe {
            static int Main() {
              var temp = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "_MEI123"));
              using (File.Create(Path.Combine(temp.FullName, "nested"))) {
                File.WriteAllText("probe.log", "test");
                ${body}
              }
            }
          }`)
        execFileSync(join(process.env.SystemRoot!, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
          ['/nologo', '/out:yt-dlp.exe', 'probe.cs'], { cwd: root, windowsHide: true })
        const sha256 = createHash('sha256').update(await readFile(join(root, 'yt-dlp.exe'))).digest('hex')
        await writeFile(release, JSON.stringify({ version: '2026.12.01', platform: process.platform, arch: process.arch, sha256 }))
        return tool.install(release)
      }
      const success = 'Console.WriteLine("2026.12.01"); return 0;'
      expect(await install(success)).toEqual({ version: '2026.12.01' })
      const previous = await tool.verified()
      const active = dirname(previous)
      const outside = join(root, 'outside')
      await mkdir(outside)
      await writeFile(join(outside, 'keep'), 'intact')
      await symlink(outside, join(active, 'junction'), 'junction')
      const result = await install(mode === 'success' ? success : mode === 'failure' ? 'return 1;' :
        'Console.Write(new string(\'x\', 70000)); Console.Out.Flush(); System.Threading.Thread.Sleep(15000); return 0;')
      const current = await tool.verified()
      if (mode === 'success') {
        expect(result).toEqual({ version: '2026.12.01' })
        expect(current).not.toBe(previous)
        expect(await readdir(dirname(current))).toEqual(['yt-dlp.exe'])
      } else {
        expect(result).toEqual({ version: '2026.12.01', error: 'TOOL_FAILED' })
        expect(current).toBe(previous)
      }
      expect(await readFile(join(outside, 'keep'), 'utf8')).toBe('intact')
      expect(await readdir(bin)).toHaveLength(2)
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
    }
  }, 10000)
