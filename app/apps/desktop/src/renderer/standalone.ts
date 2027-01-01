import type { StandaloneAPI, StandaloneState } from '../standalone-types'
import { ACTUAL, constrainView, fitImage, shouldCloseOnMouseBack, zoomAt, type View } from './viewer'

declare global {
  interface Window { standalone: StandaloneAPI }
}

const labels = {
  ru: {
    duplicate: 'Дубль', review: 'Файл отправлен на разбор дублей',
    close: 'Закрыть (Esc)', in: 'Увеличить (+)', out: 'Уменьшить (−)', fit: 'Вписать в окно (0)',
    image: 'Просмотр изображения', unavailable: 'Не удалось открыть изображение',
    idle: 'Сохранить в Ворону', saving: 'Сохранение…', saved: 'Сохранено', failed: 'Не удалось сохранить в Inbox',
  },
  en: {
    duplicate: 'Duplicate', review: 'Sent for duplicate review',
    close: 'Close (Esc)', in: 'Zoom in (+)', out: 'Zoom out (−)', fit: 'Fit to window (0)',
    image: 'Image preview', unavailable: 'Could not open the image',
    idle: 'Save to Photo Crow', saving: 'Saving…', saved: 'Saved', failed: 'Could not save to Inbox',
  },
  ja: {
    duplicate: '重複', review: '重複の確認リストに追加しました',
    close: '閉じる (Esc)', in: '拡大 (+)', out: '縮小 (−)', fit: 'ウィンドウに合わせる (0)',
    image: '画像プレビュー', unavailable: '画像を開けませんでした',
    idle: 'Photo Crow に保存', saving: '保存中…', saved: '保存しました', failed: '受信箱に保存できませんでした',
  },
  'zh-CN': {
    duplicate: '重复文件', review: '已加入重复文件审核列表',
    close: '关闭 (Esc)', in: '放大 (+)', out: '缩小 (−)', fit: '适应窗口 (0)',
    image: '图片预览', unavailable: '无法打开图片',
    idle: '保存到 Photo Crow', saving: '正在保存…', saved: '已保存', failed: '无法保存到收件箱',
  },
  ko: {
    duplicate: '중복', review: '중복 검토 목록에 추가했습니다',
    close: '닫기 (Esc)', in: '확대 (+)', out: '축소 (−)', fit: '창에 맞추기 (0)',
    image: '이미지 미리 보기', unavailable: '이미지를 열 수 없습니다',
    idle: 'Photo Crow에 저장', saving: '저장 중…', saved: '저장됨', failed: '받은함에 저장하지 못했습니다',
  },
}

const stage = document.querySelector<HTMLElement>('#stage')!
const image = document.querySelector<HTMLImageElement>('#image')!
const controls = document.querySelector('footer')!
const zoom = document.querySelector<HTMLOutputElement>('#zoom')!
const save = document.querySelector<HTMLButtonElement>('#save')!
const status = document.querySelector<HTMLElement>('#status')!
const close = document.querySelector<HTMLButtonElement>('#close')!
const plus = document.querySelector<HTMLButtonElement>('#zoom-in')!
const minus = document.querySelector<HTMLButtonElement>('#zoom-out')!
const fit = document.querySelector<HTMLButtonElement>('#fit')!
let state: StandaloneState
let size: { width: number; height: number } | undefined
let view = ACTUAL
let manual = false
let drag: { pointer: number; x: number; y: number } | undefined

function frame() {
  return { width: stage.clientWidth, height: stage.clientHeight, dpr: window.devicePixelRatio }
}

function render(next?: View) {
  if (!size) return
  const bounds = frame()
  manual = !!next
  view = next ? constrainView(bounds, size, next) : { ...ACTUAL, zoom: Math.min(1, fitImage(bounds, size).zoom) }
  image.style.transform = `translate(-50%, -50%) translate(${view.x}px, ${view.y}px) scale(${view.zoom / bounds.dpr})`
  zoom.value = `${Math.round(view.zoom * 100)}%`
}

function scale(factor: number, anchor = { x: 0, y: 0 }) {
  if (size) render(zoomAt(frame(), size, view, anchor, factor))
}

function updateLabels() {
  const t = labels[state.locale]
  document.documentElement.lang = state.locale
  image.alt = t.image
  for (const [button, text] of [[close, t.close], [plus, t.in], [minus, t.out], [fit, t.fit]] as const) {
    button.title = text
    button.setAttribute('aria-label', text)
  }
  save.hidden = !state.canSave || !size
  save.disabled = state.save !== 'idle' && state.save !== 'failed'
  save.textContent = state.save === 'failed' ? t.idle : t[state.save]
  status.classList.toggle('review', state.save === 'duplicate')
  status.textContent = !state.src || (!size && image.complete) ? t.unavailable :
    state.save === 'failed' ? t.failed : state.save === 'duplicate' ? t.review : ''
}

image.onload = () => {
  size = { width: image.naturalWidth, height: image.naturalHeight }
  render()
  image.hidden = controls.hidden = false
  updateLabels()
}
image.onerror = updateLabels
window.standalone.listen(next => {
  state = next
  if (state.src && !image.src) image.src = state.src
  updateLabels()
})

close.onclick = () => window.standalone.close()
plus.onclick = () => scale(1.25)
minus.onclick = () => scale(0.8)
fit.onclick = () => render()
window.onresize = () => render(manual ? view : undefined)
window.onkeydown = event => {
  if (event.key === 'Escape') window.standalone.close()
  else if (event.key === '+' || event.key === '=') scale(1.25)
  else if (event.key === '-') scale(0.8)
  else if (event.key === '0') render()
  else if (event.key === '1') render(ACTUAL)
  else return
  event.preventDefault()
}
window.onmousedown = event => {
  if (event.button === 3) event.preventDefault()
}
window.onmouseup = event => {
  if (!shouldCloseOnMouseBack(event, true)) return
  event.preventDefault()
  window.standalone.close()
}
stage.ondblclick = () => window.standalone.close()
stage.addEventListener('wheel', event => {
  event.preventDefault()
  const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? stage.clientHeight : 1
  scale(Math.exp(-event.deltaY * unit * 0.002), {
    x: event.clientX - stage.clientWidth / 2,
    y: event.clientY - stage.clientHeight / 2,
  })
}, { passive: false })
stage.onpointerdown = event => {
  if (!size || event.button !== 0 || drag) return
  stage.setPointerCapture(event.pointerId)
  drag = { pointer: event.pointerId, x: event.clientX - view.x, y: event.clientY - view.y }
}
stage.onpointermove = event => {
  if (drag?.pointer === event.pointerId) {
    render({ ...view, x: event.clientX - drag.x, y: event.clientY - drag.y })
  }
}
stage.onlostpointercapture = () => { drag = undefined }
