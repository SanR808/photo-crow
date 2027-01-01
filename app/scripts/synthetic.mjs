// Local, deterministic encoder workload. Only ever creates a new directory.
import { mkdir, realpath, writeFile, copyFile, readFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import sharp from 'sharp'
import { probeImage } from '../packages/storage/src/media-probe.ts'

const dest = resolve(process.argv[2] || '.')
if (await realpath(dirname(dest)) !== dirname(dest)) throw Error('Expected local parent')
await mkdir(dest)
const ffmpeg = resolve('node_modules/@ffmpeg-installer/win32-x64/ffmpeg.exe')
const run = promisify(execFile)
sharp.cache(false)
sharp.concurrency(2)
const kinds = ['jpg','png','webp','tiff','avif','svg','gif','webp','mp4','webm','mov']
const counts = [1000,900,500,140,100,80,80,80,60,40,20]
const sizes = [[64,64],[192,128],[384,256],[256,448],[640,360],[720,480],[512,512],
  [960,540],[1366,768],[768,1024],[2048,320],[320,1800],[1600,1000],[1920,1080],[2560,1440],[3840,2160]]
const work = counts.flatMap((n,k) => Array.from({length:n},(_,i)=>[k,i]))
const outputs = []
const hashes = new Set()
const name = (n,ext) => join(dest,'sample-'+String(n).padStart(4,'0')+'.'+ext)
async function make(n) {
  const [k,i] = work[n]
  const ext = kinds[k], output = name(n,ext)
  const [width,height] = k === 0 && i===0 ? [7680,4320] : sizes[(i*11+Math.floor(i/24)) % (k===4 ? 8 : 24) % sizes.length]
  const quality = 32+(i*23)%68
  if (k>=8) {
    const codec = k===8?'libx264':k===9?(i%2?'libvpx':'libvpx-vp9'):'prores_ks'
    const size = ['320x180','640x360','360x640','960x540','1280x720','1920x1080'][i%(k===10?3:6)]
    const rate = [12,24,30,48,60][i%5]
    const duration = (k===10?0.5:1)+(i%7)*0.23
    const input = 'testsrc2=size='+size+':rate='+rate+':duration='+duration
    await run(ffmpeg,['-v','error','-n','-f','lavfi','-i',input,'-f','lavfi','-i',
      'sine=frequency='+(260+n)+':sample_rate=48000:duration='+duration,
      '-threads','2','-c:v',codec,'-pix_fmt',k===10?'yuv422p10le':'yuv420p',
      '-c:a',k===9?'libopus':'aac','-af','volume=0.02',
      ...(k===8?['-preset','ultrafast','-crf',String(16+i%24)]:k===9?['-deadline','realtime','-cpu-used','5','-b:v',String(300+i*35)+'k']:['-profile:v','0']),
      output],{windowsHide:true})
  } else if (k===5) {
    const shapes = Array.from({length:8+i*4}, (_,j) =>
      '<circle cx="'+(j*17%width)+'" cy="'+(j*23%height)+'" r="'+(2+j%32)+'" fill="rgb('+(i+32)+','+(j%255)+',150)"/>')
    await writeFile(output,'<svg width="'+width+'" height="'+height+'">'+shapes.join('')+'</svg>',{flag:'wx'})
  } else {
    const frames = k>=6 ? 3+i%15 : 1
    const w = frames===1 ? width : 96+(i%5)*64
    const h = frames===1 ? height : 80+(i%7)*32
    const channels = (k===1||k===2||k===7) && i%3===0 ? 4 : 3
    const pixels = Buffer.allocUnsafe(w*h*channels*frames)
    let state = (n+1)*997, p=0
    for(let y=0;y<h*frames;y++) for(let x=0;x<w;x++){
      state = (Math.imul(state,1664525)+1013904223)>>>0
      const grain = (state>>>24) >> (i%6===0?0:i%6===1?3:8)
      pixels[p++]=(x*255/w + n*37 + grain + (y%h >> (i%6))) & 255
      pixels[p++]=(y*255/h + (n>>2) + (i%3===0 ? (x^y) : grain)) & 255
      pixels[p++]=((x*y >> (i%9)) + n*11 + grain) & 255
      if(channels===4) pixels[p++]=60+(x+y)%196
    }
    let enc=sharp(pixels,{raw:{width:w,height:h*frames,channels,...(frames>1?{pageHeight:h}:{})}})
    if(k===0) enc=enc.withMetadata({orientation:1+i%8}).jpeg({quality,progressive:i%2===1,chromaSubsampling:i%3?'4:2:0':'4:4:4'})
    if(k===1) enc=enc.png({compressionLevel:i%10,progressive:i%7===1})
    if(k===2) enc=enc.webp({quality,effort:1,lossless:i%23===0})
    if(k===3) enc=enc.tiff({quality,compression:['lzw','jpeg','deflate','none'][i%4]})
    if(k===4) enc=enc.avif({quality,effort:0})
    const animation={loop:0,delay:Array.from({length:frames},(_,f)=>40+(i+f)%13*10),effort:1}
    if(k===6) enc=enc.gif({...animation,colours:[16,64,128,256][i%4]})
    if(k===7) enc=enc.webp({...animation,quality})
    await writeFile(output,await enc.toBuffer(),{flag:'wx'})
  }
  const probed=await probeImage(output)
  if(k>=6 && k<=7 && probed.mediaKind!=='animation') throw Error('Not animated')
  const bytes=await readFile(output)
  const hash=createHash('sha256').update(bytes).digest('hex')
  if(hashes.has(hash)) throw Error('Unexpected duplicate')
  hashes.add(hash)
  outputs[n]={output,ext,size:bytes.length}
}
let cursor=0
await Promise.all(Array.from({length:4},async()=>{
  while(cursor<work.length){
    const n=cursor++
    await make(n)
    if(hashes.size%250===0) console.log('Validated',hashes.size)
  }
}))
let total=outputs.reduce((sum,r)=>sum+r.size,0)
for(let j=0;j<200;j++){
  const item=outputs[(j*197+111)%outputs.length]
  await copyFile(item.output,name(j+3000,item.ext),constants.COPYFILE_EXCL)
  total+=item.size
}
console.log(JSON.stringify({unique:hashes.size,duplicates:200,totalBytes:total,formats:kinds,uniqueCounts:counts}))
