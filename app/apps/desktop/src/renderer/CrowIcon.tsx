import { useId } from 'react'
import { sanitizeAccentHex } from '@photo-crow/shared-types'
import artwork from '../../../../../design/icons/crow-template.svg?raw'

type CrowIconProps = {
  size?: number
  accentHex?: string
  className?: string
  title?: string
}

// Share the traced paths with Main. Keep SVG markup out of the DOM and
// scope paint servers to each icon so simultaneous previews stay independent.
const paths = Object.fromEntries(
  Array.from(artwork.matchAll(/<path id="(\w+)" d="([^"]+)"/g), ([, name, d]) => [name, d]),
)

export function CrowIcon({ size = 20, accentHex, className, title }: CrowIconProps) {
  const uid = useId().replace(/:/g, '')
  const accent = accentHex ? sanitizeAccentHex(accentHex) : 'var(--accent)'
  const small = size <= 32
  const paint = (id: string) => `url(#${uid}-${id})`
  const gradient = (id: string, from: string, to: string) => (
    <linearGradient id={`${uid}-${id}`} x2="0" y2="1">
      <stop stopColor={from} />
      <stop offset="1" stopColor={to} />
    </linearGradient>
  )
  return (
    <svg width={size} height={size} viewBox="0 0 1024 1024" className={className}
      data-icon-variant={small ? 'small' : 'full'}
      role={title ? 'img' : undefined} aria-label={title} aria-hidden={title ? undefined : true}>
      {!small && (
        <defs>
          {gradient('bg', '#2F3037', '#09090C')}
          {gradient('light', '#FFFFFF', '#CED0D9')}
          {gradient('grey', '#636772', '#B3B6BF')}
          {gradient('shade', '#1B1C22', '#383941')}
          {gradient('jaw', '#828591', '#42444E')}
          <linearGradient id={`${uid}-bill`} x1=".9" y1=".4" x2=".1" y2="1">
            <stop stopColor="#F7F7FA" />
            <stop offset="1" stopColor="#C4C8D5" />
          </linearGradient>
        </defs>
      )}
      <path d={paths.shell} fill={small ? '#15161A' : paint('bg')}
        stroke={accent} strokeOpacity={small ? 1 : 0.45} strokeWidth={small ? 30 : 7} />
      {!small && <path d={paths.throat} fill={paint('shade')} />}
      <path d={paths.neck} fill={small ? '#989DAA' : paint('grey')} />
      <path d={paths.head} fill={small ? '#F7F8FF' : paint('light')} />
      <path d={paths.upper} fill={small ? '#FFFFFF' : paint('bill')}
        transform={small ? 'translate(16 -6)' : undefined} />
      {!small && <path d={paths.gloss} fill="#FFFFFF" />}
      <path d={paths.lower} fill={small ? '#A4A8B3' : paint('jaw')}
        transform={small ? 'translate(16 8)' : undefined} />
    </svg>
  )
}
