import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

// Standalone test-only exe. It fails unless the proxy refuses a foreign
// destination. Its PID and partial file let the test observe actual teardown.
const fixture = String.raw`
using System;
using System.IO;
using System.Net;
using System.Diagnostics;
class Fixture {
  static int Main(string[] args) {
    if (args.Length == 1 && args[0] == "worker") {
      System.Threading.Thread.Sleep(15000);
      return 0;
    }
    if (Array.IndexOf(args, "--version") >= 0) {
      Console.WriteLine("2026.12.01");
      return 0;
    }
    foreach (var flag in new [] {"--ignore-config", "--no-playlist", "--no-plugin-dirs", "--max-filesize"})
      if (Array.IndexOf(args, flag) < 0) return 10;
    var uri = new Uri(args[args.Length-1]);
    if (args[args.Length-2] != "--" || !uri.IsLoopback || uri.Query != "") return 11;
    var proxy = new WebProxy(args[Array.IndexOf(args,"--proxy")+1],false);
    var denied = WebRequest.Create("http://blocked.invalid/test");
    denied.Proxy = proxy;
    try { denied.GetResponse(); return 12; }
    catch (WebException e) {
      var reply = e.Response as HttpWebResponse;
      if (reply == null || (int)reply.StatusCode != 403) return 13;
      reply.Close();
    }
    File.WriteAllText("pid", Process.GetCurrentProcess().Id.ToString());
    var worker = Process.Start(new ProcessStartInfo(Process.GetCurrentProcess().MainModule.FileName, "worker") {
      UseShellExecute = false, CreateNoWindow = true
    });
    File.WriteAllText("worker", worker.Id.ToString());
    var path = args[Array.IndexOf(args,"--output")+1];
    var info = File.ReadAllText(args[Array.IndexOf(args,"--load-info-json")+1]);
    if (!info.Contains(uri.AbsoluteUri) || info.Contains("twimg")) return 14;
    var req = WebRequest.Create(uri);
    req.Proxy = null;
    using(var res = req.GetResponse())
    using(var stream = res.GetResponseStream())
    using(var temp = File.Create(path + ".part")) stream.CopyTo(temp);
    File.Move(path + ".part", path);
    worker.Kill();
    worker.WaitForExit();
    return 0;
  }
}`

export function buildMediaFixture(dir: string) {
  const binary = join(dir, 'yt-dlp.exe')
  writeFileSync(join(dir, 'fixture.cs'), fixture)
  execFileSync(join(process.env.SystemRoot!, 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'),
    ['/nologo', '/out:yt-dlp.exe', 'fixture.cs'], { cwd: dir, windowsHide: true })
  const release = join(dir, 'release.json')
  const sha256 = createHash('sha256').update(readFileSync(binary)).digest('hex')
  const manifest = { version: '2026.12.01', platform: process.platform, arch: process.arch, sha256 }
  writeFileSync(release, JSON.stringify(manifest))
  return { binary, release, manifest }
}
