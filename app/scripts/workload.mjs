// Run with node, never with a test runner. No traces, dumps, screenshots, stdout
// from children, or error serialization. Report only fixed keys and counters.
import { fork } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cpus, totalmem, release } from 'node:os'

const scratch = resolve('.scratch')
const kind = process.argv[2]
const worker = process.argv[3] === 'child' && !!process.send
const mixed = kind === 'mixed'
let phase = 'setup'
function check(condition) { if (!condition) throw Error('guard') }
function report(key, data) {
  // Neither names nor free text from the input, UI or exception objects enter IPC.
  process.send({ key, data })
}
const eligible = new Set(['.png','.jpg','.jpeg','.jfif','.webp','.avif','.gif','.tiff','.tif','.svg','.mp4','.webm','.mov'])
const round = n => Math.round(n*100)/100
function distribution(values) {
  if (!values.length) return { n:0 }
  const v=values.slice().sort((a,b)=>a-b)
  const p=x=>round(v[Math.ceil(x*v.length)-1])
  return { n:v.length,p50:p(.5),p95:p(.95),max:p(1) }
}

async function collect(input, count, dest, real, probe) {
  check(input && realpathSync.native(input)===input && !lstatSync(input).isSymbolicLink())
  const candidates=[]
  const scan = dir => {
    for(const leaf of readdirSync(dir,{withFileTypes:true})) {
      const path=join(dir,leaf.name)
      if(leaf.isSymbolicLink() || leaf.name.toLowerCase()==='.photocrow') continue
      if(leaf.isDirectory()) scan(path)
      else if(leaf.isFile() && eligible.has(extname(path).toLowerCase())) {
        check(realpathSync.native(path)===path)
        const digest=createHash('sha256').update(readFileSync(path)).digest('hex')
        candidates.push({digest,path})
      }
    }
  }
  scan(input)
  candidates.sort((a,b)=>a.digest.localeCompare(b.digest))
  const rows=[]
  let rejected=0
  const seen=new Set()
  // Preserve the prevalence of repeated bytes. The app explicitly imports separate copies.
  for(const {path,digest} of candidates) {
    if(rows.length===count) break
    const bytes=readFileSync(path)
    check(createHash('sha256').update(bytes).digest('hex')===digest)
    const id=rows.length+(real?0:1800)
    const name='work-'+String(id%20).padStart(2,'0')+'-art'+String(id).padStart(5,'0')
    const ext=extname(path).toLowerCase()
    const target=join(dest,name+ext)
    writeFileSync(target,bytes,{flag:'wx'})
    let info
    try { info=await probe(target) }
    catch {
      const { unlinkSync }=await import('node:fs')
      unlinkSync(target)
      rejected++
      continue
    }
    seen.add(digest)
    rows.push({target,digest,bytes:bytes.length,ext:info.ext,pixels:info.width*info.height,kind:info.mediaKind})
  }
  report(real?'realInput':'syntheticInput',{eligible:candidates.length,selected:rows.length,unique:seen.size,rejected})
  check(rows.length===count)
  return rows
}

async function application(dir, run) {
  const { _electron }=await import('playwright')
  const profile=mkdtempSync(join(dir,'profile-'))
  const env={...process.env,TEMP:profile,TMP:profile}
  for(const key of Object.keys(env)) if(/^(DEBUG|PW_|ELECTRON_|PHOTO_CROW_|NODE_OPTIONS)/i.test(key)) delete env[key]
  const app=await _electron.launch({
    executablePath:process.env.PHOTO_CROW_EXE,
    args:['--user-data-dir='+profile,'--disable-breakpad','--disable-crash-reporter','--disable-background-networking',
      '--disable-logging','--disable-sync','--no-first-run','--disable-backgrounding-occluded-windows'],
    env,timeout:45000
  })
  try {
    const page=await app.firstWindow()
    await page.waitForURL('app://ui/index.html')
    const ok=await app.evaluate(({app,BrowserWindow},dir)=>{
      const w=BrowserWindow.getAllWindows()[0]
      w.setContentProtection(true)
      w.setSkipTaskbar(true)
      w.setOpacity(0)
      w.webContents.setBackgroundThrottling(false)
      return app.isPackaged && app.getVersion()==='1.0.0' && app.getPath('userData')===dir &&
        !w.webContents.isDevToolsOpened() && w.getOpacity()===0
    },profile)
    check(ok)
    await page.waitForSelector('[data-testid=btn-capture]:enabled')
    check(await page.evaluate(async()=>!(await window.photoCrow.bridge('state')).enabled && !(await window.photoCrow.status()).assetCount))
    return await run(app,page)
  } finally { await app.close() }
}

async function batch(app,page,rows) {
  await app.evaluate(({dialog},filePaths)=>{
    dialog.showOpenDialog=async()=>({canceled:false,filePaths})
  },rows.map(r=>r.target))
  return page.evaluate(async()=>{
    const api=window.photoCrow
    const start=performance.now()
    let first=0,committed=0
    const off=api.onEvent(event=>{
      if(event.type!=='import:progress') return
      if(event.progress.done && !first) first=performance.now()-start
      if(event.progress.phase==='done') committed=performance.now()-start
    })
    try {
      const result=await api.importFiles(true)
      return {first,committed,reply:performance.now()-start,count:result.imported,
        failed:result.failed,attention:result.attention,skipped:result.skipped}
    } finally {off()}
  })
}

async function previewTime(page) {
  return page.evaluate(async()=>{
    const start=performance.now()
    do {
      await new Promise(r=>requestAnimationFrame(r))
      const imgs=[...document.querySelectorAll('.grid-scroll img')].filter(img=>{
        const rect=img.getBoundingClientRect()
        return rect.top<innerHeight && rect.bottom>0
      })
      if(imgs.length && imgs.every(i=>i.complete && i.naturalWidth)) return performance.now()-start
    } while(performance.now()-start<20000)
    return null
  })
}

async function searches(page,load) {
  const timings=await page.evaluate(async load=>{
    const field=document.querySelector('.search-input')
    const root=document.querySelector('main')
    const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set
    const next=()=>new Promise(r=>requestAnimationFrame(r))
    const metrics=[]
    const api=window.photoCrow
    for(let i=0;i<100;i++){
      const term=['work','art'+String(i).padStart(5,'0'),'absent'+i,
        String(Math.floor(i/5)).padStart(2,'0'),'art00'+String(i).padStart(2,'0')][i%5]
      const start=performance.now()
      set.call(field,term)
      field.dispatchEvent(new Event('input',{bubbles:true}))
      do {
        await next()
        if(performance.now()-start>15000) throw Error('timeout')
      }while(root.dataset.search!==term || root.getAttribute('aria-busy')!=='false')
      await next()
      const shown=performance.now()-start
      const t=performance.now()
      const result=await api.queryAssets({scope:'all',search:term,sort:'relevance'},null,100)
      metrics.push({shown,ipc:performance.now()-t,engine:result.engineMs,hit:result.total>0,
        active:!!(load && globalThis.benchActive)})
    }
    set.call(field,'')
    field.dispatchEvent(new Event('input',{bubbles:true}))
    return metrics
  },load)
  const rows=timings.filter(t=>!load || t.active)
  return {attempts:timings.length,hit:rows.filter(r=>r.hit).length,engine:distribution(rows.map(r=>r.engine)),
    ipc:distribution(rows.map(r=>r.ipc)),toPaint:distribution(rows.map(r=>r.shown))}
}

async function scroll(page) {
  const samples=await page.evaluate(async()=>{
    const el=document.querySelector('.grid-scroll')
    el.scrollTop=0
    const dates=[]
    for(;;){
      const t=await new Promise(r=>requestAnimationFrame(r))
      dates.push(t)
      const elapsed=t-dates[0]
      el.scrollTop=1.2*Math.min(elapsed,30000-elapsed)
      if(elapsed>=30000) break
    }
    return dates.slice(1).map((v,i)=>v-dates[i])
  })
  return {...distribution(samples),over100:samples.filter(n=>n>100).length}
}

async function run(dir) {
  phase='prepare'
  const {probeImage}=await import('../packages/storage/src/media-probe.ts')
  const sources=join(dir,'input')
  mkdirSync(sources)
  const rows=await collect(process.env.PHOTO_CROW_INPUT,1800,sources,true,probeImage)
  if(mixed) rows.push(...await collect(process.env.PHOTO_CROW_SYNTH,3200,sources,false,probeImage))
  rows.sort((a,b)=>a.digest.localeCompare(b.digest))
  const formats={}
  for(const r of rows) formats[r.ext]=(formats[r.ext]??0)+1
  const bytes=rows.reduce((s,r)=>s+r.bytes,0)
  const unique=new Set(rows.map(r=>r.digest)).size
  report('corpus',{files:rows.length,unique,bytes,formats,sizes:distribution(rows.map(r=>r.bytes)),
    megapixels:distribution(rows.filter(r=>r.pixels).map(r=>r.pixels/1e6)),videos:rows.filter(r=>r.kind==='video').length,
    animations:rows.filter(r=>r.kind==='animation').length})
  const images=rows.filter(r=>r.kind==='image' && ['jpg','png','webp'].includes(r.ext)).slice(0,300)
  check(images.length===300)
  const mb=images.reduce((s,r)=>s+r.bytes,0)/1048576
  for(let i=1;i<=3;i++){
    phase='P02-'+i
    await application(dir,async(app,page)=>{
      const r=await batch(app,page,images)
      const preview=await previewTime(page)
      check(r.committed>0)
      const seconds=r.committed/1000
      report('p02',{series:i,...r,mb:round(mb),fps:round(r.count/seconds),mibps:round(mb/seconds),
        visibleMs:preview===null?null:round(preview+r.reply),duplicates:images.length-new Set(images.map(r=>r.digest)).size})
      check(r.count===images.length)
    })
  }
  phase='P01'
  await application(dir,async(app,page)=>{
    report('environment',await app.evaluate(({screen,app})=>{
      const d=screen.getPrimaryDisplay()
      const w=app.getAppMetrics()
      return {width:d.size.width,height:d.size.height,dpr:d.scaleFactor,hz:d.displayFrequency,processes:w.length}
    }))
    const seed=await batch(app,page,rows.slice(0,120))
    check(seed.count===120)
    await page.waitForSelector('.grid-scroll')
    phase='load'
    const result=[]
    await page.evaluate(()=>{globalThis.benchActive=true})
    const importing=(async()=>{
      try{
        for(let i=120;i<rows.length;i+=500){
          const part=await batch(app,page,rows.slice(i,i+500))
          result.push(part)
          report('part',part)
        }
      } finally {await page.evaluate(()=>{globalThis.benchActive=false})}
    })()
    const [search,loaded]=await Promise.allSettled([searches(page,true),importing])
    check(loaded.status==='fulfilled')
    const all=[seed,...result]
    const ms=all.reduce((s,x)=>s+x.committed,0)
    const count=all.reduce((s,x)=>s+x.count,0)
    const total=await page.evaluate(async()=> (await window.photoCrow.listAssets()).total)
    report('fullImport',{count,total,ms:round(ms),fps:round(count*1000/ms),mibps:round(bytes/1048576*1000/ms)})
    check(count===rows.length && count===total && search.status==='fulfilled')
    report('loadedSearch',search.value)
    phase='search'
    report('search',await searches(page,false))
    await page.waitForSelector('main[data-search=""][aria-busy=false] .grid-scroll')
    phase='snapshot'
    report('snapshot',await page.evaluate(async()=>{
      const start=performance.now()
      const api=window.photoCrow
      let pending=true
      const saved=api.createSnapshot('manual').then(()=>{pending=false;return performance.now()-start})
      const t=performance.now()
      const result=await api.queryAssets({scope:'all',search:'art00001'},null,100)
      const delay=performance.now()-t
      return {queryMs:delay,engineMs:result.engineMs,found:result.total>0,queryFirst:pending,snapshotMs:await saved}
    }))
    phase='scroll'
    for(let i=1;i<=3;i++) report('scroll',{pass:i,...await scroll(page)})
    report('state',await page.evaluate(async()=>{
      const d=await window.photoCrow.getDiagnostics()
      return {thumbError:!!d.thumbDiagnostics.lastError,iccFallbacks:d.thumbDiagnostics.iccFallbacks,
        conflicts:d.conflicts.length,attention:d.attentionOps.length}
    }))
  })
}

async function main() {
  check(kind==='real'||mixed)
  if(worker) {
    try {await run(process.env.PHOTO_CROW_RUN)}
    catch { report('failed',{phase});process.exitCode=1 }
    return
  }
  mkdirSync(scratch,{recursive:true})
  check(realpathSync.native(scratch)===scratch)
  const dir=mkdtempSync(join(scratch,'workload-'))
  const st=lstatSync(dir,{bigint:true})
  try {
    console.log(JSON.stringify({kind,cores:cpus().length,memory:totalmem(),os:release()}))
    const child=fork(fileURLToPath(import.meta.url),[kind,'child'],{
      stdio:['ignore','ignore','ignore','ipc'], execArgv:[],windowsHide:true,
      env:{...process.env,PHOTO_CROW_RUN:dir,TMP:dir,TEMP:dir,DEBUG:'',NODE_OPTIONS:'',PWDEBUG:''}
    })
    child.on('message', msg=>console.log(JSON.stringify(msg)))
    const result=await new Promise(resolve=>child.on('exit',resolve))
    if(result!==0) process.exitCode=1
  } finally {
    const current=lstatSync(dir,{bigint:true})
    check(dirname(realpathSync.native(dir))===scratch && realpathSync.native(dir)===dir &&
      relative(scratch,dir).split(sep).length===1 && current.dev===st.dev && current.ino===st.ino && current.isDirectory())
    rmSync(dir,{recursive:true,maxRetries:20,retryDelay:250})
    console.log('CLEANUP_OK')
  }
}
main().catch(()=>{console.log('GUARD_OR_CLEANUP_FAILURE');process.exitCode=1})
