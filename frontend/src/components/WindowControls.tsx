import { useEffect, useState } from "react"
import { Minus, X } from "lucide-react"

function MaximizeIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
      <rect x="1" y="1" width="8" height="8" rx="0.75" stroke="currentColor" strokeWidth="1.2" />
    </svg>
  )
}

function RestoreIcon() {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
      <path
        d="M3 3V1.5C3 1.22386 3.22386 1 3.5 1H8.5C8.77614 1 9 1.22386 9 1.5V6.5C9 6.77614 8.77614 7 8.5 7H7"
        stroke="currentColor"
        strokeWidth="1.15"
      />
      <rect x="1" y="3" width="6" height="6" rx="0.75" stroke="currentColor" strokeWidth="1.15" />
    </svg>
  )
}

export function WindowControls() {
  const [maximized, setMaximized] = useState(false)

  useEffect(() => {
    let active = true
    let unlisten: (() => void) | null = null

    import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        if (!active) return
        const win = getCurrentWindow()
        const sync = () => {
          win.isMaximized()
            .then((m) => { if (active) setMaximized(m) })
            .catch(() => {})
        }
        sync()
        unlisten = await win.onResized(() => {
          sync()
        })
      })
      .catch(() => {})

    return () => {
      active = false
      if (unlisten) unlisten()
    }
  }, [])

  const minimize = () => {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow().minimize(),
    )
  }

  const toggleMaximize = () => {
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const win = getCurrentWindow()
      await win.toggleMaximize()
      setMaximized(await win.isMaximized())
    })
  }

  const closeWindow = () => {
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow().close(),
    )
  }

  return (
    <div className="flex items-stretch self-stretch ml-1 border-l border-border/70">
      <button
        type="button"
        onClick={minimize}
        title="Minimize"
        aria-label="Minimize window"
        className="w-11 inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent/70 transition-colors"
      >
        <Minus className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={toggleMaximize}
        title={maximized ? "Restore Down" : "Maximize"}
        aria-label={maximized ? "Restore window" : "Maximize window"}
        className="w-11 inline-flex items-center justify-center text-muted-foreground hover:text-foreground hover:bg-accent/70 transition-colors"
      >
        {maximized ? <RestoreIcon /> : <MaximizeIcon />}
      </button>
      <button
        type="button"
        onClick={closeWindow}
        title="Close"
        aria-label="Close window"
        className="w-11 inline-flex items-center justify-center text-muted-foreground hover:text-white hover:bg-red-600 transition-colors"
      >
        <X className="h-4 w-4" />
      </button>
    </div>
  )
}
