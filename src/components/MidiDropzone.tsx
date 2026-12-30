import { FileText, Music2, RefreshCw, RotateCcw, Upload } from 'lucide-react'
import { useRef, type ReactNode } from 'react'

export type FilePickerHandle = {
  getFile: () => Promise<File>
}

type FilePickerOptions = {
  multiple: boolean
  types: Array<{
    description: string
    accept: Record<string, string[]>
  }>
}

type FilePickerWindow = Window & {
  showOpenFilePicker?: (options: FilePickerOptions) => Promise<FilePickerHandle[]>
}

interface MidiDropzoneProps {
  accept: string
  defaultFileName?: string
  emptyHint: ReactNode
  emptyLabel: string
  fileName: string | null
  isActive: boolean
  isSupportedFile: (file: File) => boolean
  kind: 'midi' | 'csv'
  noteCount: number
  onFile: (file: File, handle?: FilePickerHandle) => void
  onRefresh?: (file?: File) => void
  reselectOnRefresh?: boolean
  onLoadDefault?: () => void
}

export function MidiDropzone({
  accept,
  defaultFileName,
  emptyHint,
  emptyLabel,
  fileName,
  isActive,
  isSupportedFile,
  kind,
  noteCount,
  onFile,
  onRefresh,
  reselectOnRefresh,
  onLoadDefault,
}: MidiDropzoneProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const reselecting = useRef(false)

  const handleFile = (file: File | undefined, handle?: FilePickerHandle) => {
    if (file && isSupportedFile(file)) {
      onFile(file, handle)
    }
  }

  const handleDrop = async (data: DataTransfer) => {
    const file = data.files[0]
    const item = data.items[0] as DataTransferItem & {
      getAsFileSystemHandle?: () => Promise<FileSystemHandle | null>
    }
    const handle = kind === 'midi' && item?.kind === 'file'
      ? await item.getAsFileSystemHandle?.().catch(() => null)
      : null
    handleFile(file, handle?.kind === 'file' ? handle as FileSystemFileHandle : undefined)
  }

  const openFilePicker = async () => {
    reselecting.current = false
    const showOpenFilePicker = (window as FilePickerWindow).showOpenFilePicker

    if (!showOpenFilePicker) {
      fileInputRef.current?.click()
      return
    }

    try {
      const pickerType: FilePickerOptions['types'][number] =
        kind === 'csv'
          ? {
              description: 'csv',
              accept: { 'text/csv': ['.csv'] },
            }
          : {
              description: 'midi',
              accept: { 'audio/midi': ['.mid', '.midi'] },
            }
      const [handle] = await showOpenFilePicker({
        multiple: false,
        types: [pickerType],
      })
      handleFile(await handle.getFile(), handle)
    } catch (error) {
      if (!(error instanceof DOMException && error.name === 'AbortError')) {
        fileInputRef.current?.click()
      }
    }
  }

  const LoadedIcon = kind === 'csv' ? FileText : Music2
  const displayName = fileName ?? defaultFileName ?? emptyLabel
  const showLoadedIcon = Boolean(fileName ?? defaultFileName)
  const refreshLabel = reselectOnRefresh ? 'Reselect MIDI file to refresh' : 'Refresh MIDI file'

  return (
    <div className="dropzone-wrap">
      {kind === 'midi' && (
        <button
          className="icon-button compact-button dropzone-reset"
          type="button"
          title={refreshLabel}
          aria-label={refreshLabel}
          disabled={!onRefresh}
          onClick={() => {
            if (reselectOnRefresh) {
              reselecting.current = true
              fileInputRef.current?.click()
            } else {
              onRefresh?.()
            }
          }}
        >
          <RefreshCw size={13} />
        </button>
      )}
      <label
        className={isActive ? 'dropzone is-active' : 'dropzone'}
        onClick={(event) => {
          event.preventDefault()
          void openFilePicker()
        }}
        onDragOver={(event) => {
          event.preventDefault()
        }}
        onDrop={(event) => {
          event.preventDefault()
          void handleDrop(event.dataTransfer)
        }}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept={accept}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (reselecting.current && file) onRefresh?.(file)
            else handleFile(file)
          }}
        />
        <span className="dropzone__icon" aria-hidden="true">
          {showLoadedIcon ? <LoadedIcon size={18} /> : <Upload size={18} />}
        </span>
        <span className="dropzone__text">
          <strong>{displayName}</strong>
          <small>{fileName ? `${noteCount} notes` : emptyHint}</small>
        </span>
      </label>
      {defaultFileName && onLoadDefault ? (
        <button
          className="icon-button compact-button dropzone-reset"
          type="button"
          title={`Load ${defaultFileName}`}
          aria-label={`Load ${defaultFileName}`}
          onClick={onLoadDefault}
        >
          <RotateCcw size={13} />
        </button>
      ) : null}
    </div>
  )
}
