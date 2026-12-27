import { ChevronUp } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import type { SoundPreset } from '../playback/transport'

export type InstrumentChoice = SoundPreset | 'generalMidi'

const instruments = [
  { label: 'Grand Piano', preset: 'grandPiano' },
  { label: 'Music Box', preset: 'musicBox' },
  { label: 'SGM Plus', preset: 'generalMidi' },
  { label: 'Virtual Piano', url: 'https://virtualpiano.net/' },
  { label: 'Dot Piano', url: 'https://dotpiano.com/' },
  { label: 'Online Piano', url: 'https://hitjam.io/en/' },
  { label: 'Virtual Organ', url: 'https://tuneonmusic.com/music-tools/virtual-organ/' },
  { label: 'Organova', url: 'https://app.organova.music/' },
  { label: 'IndiPiano', url: 'https://indipiano.com/virtual-piano/' },
  { label: 'Chisper', url: 'https://waveform.playtronica.com/' },
] as const

export function InstrumentSelect({ value, disabled, generalMidiAvailable, onChange }: {
  value: InstrumentChoice
  disabled: boolean
  generalMidiAvailable: boolean
  onChange: (value: InstrumentChoice) => void
}) {
  const [open, setOpen] = useState(false)
  const [availableHeight, setAvailableHeight] = useState(320)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const selected = instruments.find((item) => 'preset' in item && item.preset === value)

  useEffect(() => {
    if (!open) return
    menu.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]:not(:disabled)')?.focus()
    const closeOutside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open])

  return (
    <div className="sound-select-wrap" ref={root}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false)
      }}
      onKeyDown={(event) => {
        if (!open) return
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          setOpen(false)
          trigger.current?.focus()
        } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
          event.preventDefault()
          const items = Array.from(menu.current?.querySelectorAll<HTMLButtonElement>('button:not(:disabled)') ?? [])
          const current = items.indexOf(document.activeElement as HTMLButtonElement)
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : (current + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length
          items[next]?.focus()
        }
      }}>
      <button ref={trigger} type="button" className="sound-select" disabled={disabled}
        aria-label="Sound preset" aria-haspopup="menu" aria-expanded={open && !disabled}
        onClick={() => {
          setAvailableHeight(Math.max(0, (root.current?.getBoundingClientRect().top ?? 328) - 16))
          setOpen(!open)
        }}>
        {selected?.label}
      </button>
      <ChevronUp className="sound-select-arrow" size={15} aria-hidden="true" />
      {open && !disabled && (
        <div ref={menu} className="instrument-menu" role="menu" aria-label="Instruments"
          style={{ maxHeight: Math.min(320, availableHeight) }}>
          {instruments.map((item) => (
            <button type="button" key={item.label}
              role={'preset' in item ? 'menuitemradio' : 'menuitem'}
              aria-checked={'preset' in item ? item.preset === value : undefined}
              disabled={'preset' in item && item.preset === 'generalMidi' && !generalMidiAvailable}
              onClick={() => {
                if ('url' in item) window.open(item.url, '_blank', 'noopener,noreferrer')
                else onChange(item.preset)
                setOpen(false)
                trigger.current?.focus()
              }}>
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
