import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { api, type RenameReport, type Workspace } from "@/lib/api"
import { getBootstrap, initBootstrap, isTauriRuntime, pickFolderNative } from "@/lib/bootstrap"
import {
  cutsToSyncScenes,
  type ParentToPreviewMessage,
  type PreviewSyncScene,
  type PreviewToParentMessage,
} from "@/lib/previewSync"
import { useSSE, type DashboardEvent } from "@/lib/sse"
import {
  CalendarClock,
  Settings,
  X,
  FolderDown,
  FolderOpen,
  Play,
  Radar,
  Square,
  Stethoscope,
  Download,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { WorkspaceRow } from "./views/WorkspaceRow"
import { WorkspaceInspector } from "./views/WorkspaceInspector"
import { FilterBar } from "./views/FilterBar"
import { matchesFilter, sortWorkspaces, type FilterState } from "./lib/workspaceFilter"
import { BatchActionBar } from "./views/BatchActionBar"
import { LogDrawer } from "./views/LogDrawer"
import { ConfigDrawer } from "./views/ConfigDrawer"
import { CutsDrawer } from "./views/CutsDrawer"
import { CollectDialog } from "./views/CollectDialog"
import { RenameDialog } from "./views/RenameDialog"
import { DoctorDialog } from "./views/DoctorDialog"
import { Logo } from "./components/Logo"
import { WindowControls } from "./components/WindowControls"

const VIDEO_EXT_RE = /\.(mp4|mkv|mov|avi|m4v|webm)$/i
const FOLLOW_PLAYBACK_STORAGE_KEY = "vsplit:follow-playback"
const SPLIT_WIDTH_STORAGE_KEY = "vsplit:split-width"

function readInitialFollowPlayback(): boolean {
  try {
    return window.localStorage.getItem(FOLLOW_PLAYBACK_STORAGE_KEY) !== "0"
  } catch {
    return true
  }
}

function readInitialSplitWidth(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_WIDTH_STORAGE_KEY)
    const parsed = raw ? parseFloat(raw) : NaN
    if (Number.isFinite(parsed)) return Math.min(60, Math.max(26, parsed))
  } catch {
    // ignore storage errors
  }
  return 42
}

function folderBasename(p: string): string {
  const parts = p.replace(/[/\\]+$/, "").split(/[/\\]/)
  return parts[parts.length - 1] || p
}

export default function App() {
  const [ready, setReady] = useState(false)
  const [workingRoot, setWorkingRoot] = useState<string | null>(null)
  const [recentFolders, setRecentFolders] = useState<string[]>([])
  const [workspaces, setWorkspaces] = useState<Workspace[]>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [lastSelectedSlug, setLastSelectedSlug] = useState<string | null>(null)
  const [filter, setFilter] = useState<FilterState>({ status: "any", stage: "any", slug: "", sort: "name" })
  const [logOpen, setLogOpen] = useState<{ slug: string; stage: string } | null>(null)
  const [configOpen, setConfigOpen] = useState(false)
  const [configRevision, setConfigRevision] = useState(0)
  const [cutsSlug, setCutsSlug] = useState<string | null>(null)
  const [externalCutsEvent, setExternalCutsEvent] = useState<{ slug: string; hash: string } | null>(null)
  const [activeSlug, setActiveSlug] = useState<string | null>(null)
  const [leftPanePct, setLeftPanePct] = useState<number>(readInitialSplitWidth)
  const [isResizing, setIsResizing] = useState(false)
  const splitContainerRef = useRef<HTMLDivElement | null>(null)
  const [followPlayback, setFollowPlayback] = useState<boolean>(readInitialFollowPlayback)
  const [previewPlayback, setPreviewPlayback] = useState<{
    slug: string
    currentTime: number
    activeSceneId: number | null
    paused: boolean
    reason: string
  } | null>(null)
  const [draftScenesBySlug, setDraftScenesBySlug] = useState<{
    slug: string
    scenes: PreviewSyncScene[]
  } | null>(null)
  const [fetchedCutsScenes, setFetchedCutsScenes] = useState<{
    slug: string
    scenes: PreviewSyncScene[]
  } | null>(null)
  const previewIframeRef = useRef<HTMLIFrameElement | null>(null)
  const pendingSeekRef = useRef<{ slug: string; time: number; play: boolean } | null>(null)
  const [collectOpen, setCollectOpen] = useState(false)
  const [renameOpen, setRenameOpen] = useState(false)
  const [doctorOpen, setDoctorOpen] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [dragActive, setDragActive] = useState(false)
  const [updateAvailable, setUpdateAvailable] = useState<string | null>(null)
  const [updating, setUpdating] = useState(false)
  const [banner, setBanner] = useState<string | null>(null)
  const [listCol, setListCol] = useState<HTMLDivElement | null>(null)

  const refetch = useCallback(() => {
    api.workspaces.list()
      .then((d) => setWorkspaces(d.workspaces))
      .catch(() => { /* wait for project open */ })
  }, [])

  const loadProjectState = useCallback(async () => {
    const info = await api.project.recent()
    setWorkingRoot(info.working_root)
    setRecentFolders(info.recent)
    if (info.working_root) {
      const list = await api.workspaces.list()
      setWorkspaces(list.workspaces)
    } else {
      setWorkspaces([])
    }
  }, [])

  // Bootstrap server URL + session token once via Tauri IPC (or Vite dev env).
  useEffect(() => {
    let active = true
    initBootstrap()
      .then(async () => {
        if (!active) return
        setReady(true)
        await loadProjectState()
        if (isTauriRuntime()) {
          try {
            const { invoke } = await import("@tauri-apps/api/core")
            const ver = await invoke<string | null>("check_update_available")
            if (active && ver) setUpdateAvailable(ver)
          } catch {
            // Updater check is best-effort and stays silent offline.
          }
        }
      })
      .catch((e: unknown) => {
        if (!active) return
        setBanner(e instanceof Error ? e.message : String(e))
        setReady(true)
      })
    return () => { active = false }
  }, [loadProjectState])

  // Tauri native drag-and-drop for folders and single video files.
  useEffect(() => {
    if (!ready || !isTauriRuntime()) return
    let unlisten: (() => void) | undefined
    void (async () => {
      try {
        const { getCurrentWebview } = await import("@tauri-apps/api/webview")
        unlisten = await getCurrentWebview().onDragDropEvent(async (ev) => {
          if (ev.payload.type === "over") {
            setDragActive(true)
          } else if (ev.payload.type === "leave") {
            setDragActive(false)
          } else if (ev.payload.type === "drop") {
            setDragActive(false)
            const dropped = ev.payload.paths?.[0]
            if (!dropped) return
            setActiveSlug(null)
            setRenameOpen(false)
            try {
              if (VIDEO_EXT_RE.test(dropped)) {
                const res = await api.project.adoptFile(dropped)
                setWorkingRoot(res.working_root)
                setRecentFolders(res.recent)
                setActiveSlug(res.slug)
                refetch()
                setBanner(`Adopted ${res.slug}`)
              } else {
                const res = await api.project.open(dropped)
                setWorkingRoot(res.working_root)
                setRecentFolders(res.recent)
                const scan = await api.scan({})
                refetch()
                setBanner(`Opened folder (${scan.adopted.length} newly adopted)`)
              }
            } catch (e: unknown) {
              setBanner(e instanceof Error ? e.message : String(e))
            }
          }
        })
      } catch {
        // Non-Tauri browser environment
      }
    })()
    return () => { if (unlisten) unlisten() }
  }, [ready, refetch])

  const handleSse = useCallback((ev: DashboardEvent) => {
    if (
      ev.type === "workspace_updated"
      || ev.type === "workspaces_added"
      || ev.type === "workspaces_removed"
      || ev.type === "run_started"
      || ev.type === "run_finished"
      || ev.type === "lock_changed"
      || ev.type === "sync_lagged"
    ) {
      refetch()
    } else if (ev.type === "project_changed") {
      setWorkingRoot(ev.working_root)
      setActiveSlug(null)
      setCutsSlug(null)
      setRenameOpen(false)
      refetch()
    } else if (ev.type === "cuts_changed") {
      setExternalCutsEvent({ slug: ev.slug, hash: ev.hash })
    } else if (ev.type === "config_changed") {
      setConfigRevision((n) => n + 1)
    }
  }, [refetch])

  useSSE(handleSse, ready)

  const handleOpenFolder = async (folderPath?: string) => {
    let target: string | null = folderPath ?? null
    if (!target) {
      target = await pickFolderNative()
      if (!target && !isTauriRuntime()) {
        target = window.prompt("Enter working folder path:", workingRoot ?? "")
      }
    }
    if (!target) return
    setActiveSlug(null)
    setCutsSlug(null)
    setRenameOpen(false)
    setSelected(new Set())
    setLastSelectedSlug(null)
    try {
      setBanner(null)
      const res = await api.project.open(target)
      setWorkingRoot(res.working_root)
      setRecentFolders(res.recent)
      refetch()
    } catch (e: unknown) {
      setBanner(e instanceof Error ? e.message : String(e))
    }
  }

  const handleScan = async () => {
    if (!workingRoot) return
    setScanning(true)
    setBanner(null)
    try {
      const res = await api.scan({})
      refetch()
      setBanner(
        res.adopted.length > 0
          ? `Adopted ${res.adopted.length} new clip${res.adopted.length === 1 ? "" : "s"} (${res.total_workspaces} total)`
          : `Scan complete — no new clips (${res.total_workspaces} total)`,
      )
    } catch (e: unknown) {
      setBanner(e instanceof Error ? e.message : String(e))
    } finally {
      setScanning(false)
    }
  }

  const handleCancelJobs = async () => {
    try {
      const res = await api.jobs.cancel()
      setBanner(`Cancelled ${res.cancelled} active job${res.cancelled === 1 ? "" : "s"}`)
      refetch()
    } catch (e: unknown) {
      setBanner(e instanceof Error ? e.message : String(e))
    }
  }

  const handleInstallUpdate = async () => {
    if (!isTauriRuntime()) return
    setUpdating(true)
    try {
      const { invoke } = await import("@tauri-apps/api/core")
      await invoke("check_and_install_update")
    } catch (e: unknown) {
      setBanner(e instanceof Error ? e.message : String(e))
      setUpdating(false)
    }
  }

  const activeWorkspace = useMemo(
    () => (activeSlug ? workspaces.find((w) => w.slug === activeSlug) ?? null : null),
    [workspaces, activeSlug],
  )
  const previewSlug = activeWorkspace?.stages.preview === "done" ? activeWorkspace.slug : null

  // Release Windows file handles on preview/<slug>/source-proxy.mp4 before clean/reset/rename.
  const handleBeforeMutateWorkspace = useCallback((slugs: string[]) => {
    if (activeSlug && slugs.includes(activeSlug)) {
      setActiveSlug(null)
    }
    if (cutsSlug && slugs.includes(cutsSlug)) {
      setCutsSlug(null)
    }
    if (logOpen && slugs.includes(logOpen.slug)) {
      setLogOpen(null)
    }
  }, [activeSlug, cutsSlug, logOpen])

  // Resizable split divider drag handling
  useEffect(() => {
    if (!isResizing) return
    const onMove = (ev: MouseEvent) => {
      const container = splitContainerRef.current
      if (!container) return
      const rect = container.getBoundingClientRect()
      if (rect.width <= 0) return
      const pct = Math.min(60, Math.max(26, ((ev.clientX - rect.left) / rect.width) * 100))
      setLeftPanePct(pct)
    }
    const onUp = () => {
      setIsResizing(false)
    }
    window.addEventListener("mousemove", onMove)
    window.addEventListener("mouseup", onUp)
    return () => {
      window.removeEventListener("mousemove", onMove)
      window.removeEventListener("mouseup", onUp)
    }
  }, [isResizing])

  useEffect(() => {
    try {
      window.localStorage.setItem(SPLIT_WIDTH_STORAGE_KEY, leftPanePct.toFixed(1))
    } catch {
      // ignore storage errors
    }
  }, [leftPanePct])

  const activePreviewScenes = useMemo<PreviewSyncScene[] | null>(() => {
    if (!previewSlug) return null
    if (draftScenesBySlug && draftScenesBySlug.slug === previewSlug) {
      return draftScenesBySlug.scenes
    }
    if (fetchedCutsScenes && fetchedCutsScenes.slug === previewSlug) {
      return fetchedCutsScenes.scenes
    }
    return null
  }, [previewSlug, draftScenesBySlug, fetchedCutsScenes])

  const postToPreview = useCallback((slug: string, msg: ParentToPreviewMessage) => {
    const win = previewIframeRef.current?.contentWindow
    if (!win) return
    let targetOrigin: string
    try {
      targetOrigin = new URL(api.workspaces.previewUrl(slug)).origin
    } catch {
      targetOrigin = "*"
    }
    win.postMessage(msg, targetOrigin)
  }, [])

  // Keep preview timeline synced with cuts.json even when CutsDrawer is closed.
  useEffect(() => {
    if (!previewSlug) return
    let cancelled = false
    api.workspaces.cuts.get(previewSlug)
      .then((res) => {
        if (cancelled) return
        setFetchedCutsScenes({ slug: previewSlug, scenes: cutsToSyncScenes(res.cuts) })
      })
      .catch(() => { /* preview can still display detected scenes without cuts.json */ })
    return () => { cancelled = true }
  }, [previewSlug, externalCutsEvent])

  // Push follow-playback setting into the active preview iframe.
  useEffect(() => {
    try {
      window.localStorage.setItem(FOLLOW_PLAYBACK_STORAGE_KEY, followPlayback ? "1" : "0")
    } catch {
      // ignore storage errors
    }
    if (previewSlug) {
      postToPreview(previewSlug, { type: "vsplit:autoScroll", enabled: followPlayback })
    }
  }, [followPlayback, previewSlug, postToPreview])

  // Push live kept/dropped scene states into the preview iframe's mini timeline.
  useEffect(() => {
    if (!previewSlug || !activePreviewScenes) return
    postToPreview(previewSlug, { type: "vsplit:cuts", scenes: activePreviewScenes })
  }, [previewSlug, activePreviewScenes, postToPreview])

  // Listen to playback & ready events from the preview iframe.
  useEffect(() => {
    if (!previewSlug) return
    const onMessage = (ev: MessageEvent) => {
      const iframeWin = previewIframeRef.current?.contentWindow
      if (!iframeWin || ev.source !== iframeWin) return
      const data = ev.data as PreviewToParentMessage | null
      if (!data || typeof data !== "object") return

      if (data.type === "vsplit:ready") {
        postToPreview(previewSlug, { type: "vsplit:autoScroll", enabled: followPlayback })
        if (activePreviewScenes) {
          postToPreview(previewSlug, { type: "vsplit:cuts", scenes: activePreviewScenes })
        }
        if (pendingSeekRef.current && pendingSeekRef.current.slug === previewSlug) {
          const pending = pendingSeekRef.current
          pendingSeekRef.current = null
          postToPreview(previewSlug, { type: "vsplit:seek", time: pending.time, play: pending.play })
        }
      } else if (data.type === "vsplit:time") {
        setPreviewPlayback({
          slug: previewSlug,
          currentTime: data.currentTime,
          activeSceneId: data.activeSceneId,
          paused: data.paused,
          reason: data.reason,
        })
      }
    }
    window.addEventListener("message", onMessage)
    return () => window.removeEventListener("message", onMessage)
  }, [previewSlug, followPlayback, activePreviewScenes, postToPreview])

  const handleSeekPreview = useCallback((slug: string, timeSeconds: number) => {
    if (previewSlug === slug) {
      postToPreview(slug, { type: "vsplit:seek", time: timeSeconds, play: true })
    } else {
      pendingSeekRef.current = { slug, time: timeSeconds, play: true }
      setActiveSlug(slug)
    }
  }, [previewSlug, postToPreview])

  const handleDraftScenesChange = useCallback((slug: string, scenes: PreviewSyncScene[] | null) => {
    if (scenes === null) {
      setDraftScenesBySlug((prev) => (prev?.slug === slug ? null : prev))
    } else {
      setDraftScenesBySlug({ slug, scenes })
    }
  }, [])

  const handleRenamed = useCallback((report: RenameReport) => {
    const oldSlugs = new Set(
      report.renamed
        .map((item) => item.old_slug)
        .filter((slug): slug is string => slug !== null),
    )
    if (oldSlugs.size > 0) {
      setSelected((prev) => {
        const next = new Set(prev)
        for (const slug of oldSlugs) next.delete(slug)
        return next
      })
      setActiveSlug((prev) => (prev && oldSlugs.has(prev) ? null : prev))
      setLastSelectedSlug((prev) => (prev && oldSlugs.has(prev) ? null : prev))
    }
    const parts = [
      `Renamed ${report.counts.renamed} file${report.counts.renamed === 1 ? "" : "s"}`,
    ]
    if (report.counts.workspaces_synced > 0) {
      parts.push(
        `${report.counts.workspaces_synced} workspace${report.counts.workspaces_synced === 1 ? "" : "s"} synced`,
      )
    }
    let message = parts.join(" · ")
    if (report.warnings.length > 0) {
      message += ` — Warning: ${report.warnings.join("; ")}`
    }
    setBanner(message)
    refetch()
  }, [refetch])

  const visible = sortWorkspaces(
    workspaces.filter((w) => matchesFilter(w, filter)),
    filter.sort,
  )

  const pendingRunnableSlugs = workspaces
    .filter(
      (w) =>
        !w.ignored
        && w.locked_by === null
        && !w.all_done
        && !Object.values(w.stages).includes("running")
        && !Object.values(w.stages).includes("awaiting_user"),
    )
    .map((w) => w.slug)

  const handleOpenCuts = useCallback((slug: string) => {
    setCutsSlug(slug)
    setActiveSlug(slug)
  }, [])

  const handleRunPending = useCallback(() => {
    if (pendingRunnableSlugs.length === 0) return
    void api.batch
      .run({ slugs: pendingRunnableSlugs })
      .then(refetch)
      .catch((e: unknown) => setBanner(e instanceof Error ? e.message : String(e)))
  }, [pendingRunnableSlugs, refetch])

  const toggleSelect = (slug: string, on: boolean, shiftKey = false) => {
    if (shiftKey && lastSelectedSlug) {
      const anchorIdx = visible.findIndex((w) => w.slug === lastSelectedSlug)
      const targetIdx = visible.findIndex((w) => w.slug === slug)
      if (anchorIdx !== -1 && targetIdx !== -1) {
        const [start, end] = anchorIdx < targetIdx ? [anchorIdx, targetIdx] : [targetIdx, anchorIdx]
        setSelected((s) => {
          const next = new Set(s)
          for (let i = start; i <= end; i++) {
            if (on) next.add(visible[i].slug); else next.delete(visible[i].slug)
          }
          return next
        })
        setLastSelectedSlug(slug)
        return
      }
    }
    setSelected((s) => {
      const next = new Set(s)
      if (on) next.add(slug); else next.delete(slug)
      return next
    })
    setLastSelectedSlug(slug)
  }

  const anyRunning = useMemo(
    () => workspaces.some((w) => Object.values(w.stages).includes("running") || w.locked_by?.actor === "desktop"),
    [workspaces],
  )

  const lockedSlugs = useMemo(
    () => new Set(workspaces.filter((w) => w.locked_by !== null).map((w) => w.slug)),
    [workspaces],
  )

  const visibleSelectedCount = visible.reduce((n, w) => n + (selected.has(w.slug) ? 1 : 0), 0)
  const selectAllState: boolean | "indeterminate" =
    visible.length > 0 && visibleSelectedCount === visible.length ? true
    : visibleSelectedCount === 0 ? false
    : "indeterminate"
  const toggleSelectAll = () => setSelected((s) => {
    const next = new Set(s)
    if (visibleSelectedCount === visible.length) {
      for (const w of visible) next.delete(w.slug)
    } else {
      for (const w of visible) next.add(w.slug)
    }
    return next
  })

  if (!ready) {
    return (
      <div className="h-screen flex items-center justify-center text-sm text-muted-foreground">
        Starting vsplit…
      </div>
    )
  }

  const showCustomWindowControls = isTauriRuntime() && getBootstrap().os === "windows"

  return (
    <div className="h-screen flex flex-col relative">
      {dragActive && (
        <div className="fixed inset-0 z-50 bg-background/85 backdrop-blur-sm flex items-center justify-center border-2 border-dashed border-primary m-4 rounded-xl pointer-events-none">
          <div className="text-center space-y-1">
            <div className="text-lg font-semibold">Drop folder or video clip</div>
            <div className="text-xs text-muted-foreground">
              Folders open &amp; scan · Video files adopt directly
            </div>
          </div>
        </div>
      )}

      <header
        data-tauri-drag-region={showCustomWindowControls ? "" : undefined}
        className={
          "sticky top-0 z-30 backdrop-blur-md bg-background/80 border-b border-border flex items-center gap-2.5 flex-shrink-0 select-none " +
          (showCustomWindowControls ? "pl-4 pr-0 h-12" : "px-4 py-3 flex-wrap")
        }
      >
        <div
          data-tauri-drag-region={showCustomWindowControls ? "" : undefined}
          className="flex items-center gap-2.5 shrink-0"
        >
          <Logo className="size-7 rounded-md shadow-lg shadow-primary/20 shrink-0 pointer-events-none" />
          <h1 className="text-base font-semibold tracking-tight mr-1 pointer-events-none">vsplit</h1>
        </div>

        {recentFolders.length > 1 ? (
          <div className="flex items-center gap-1.5">
            <Select value={workingRoot ?? ""} onValueChange={(v) => void handleOpenFolder(v)}>
              <SelectTrigger
                className="h-8 w-44 text-xs"
                title={workingRoot ?? "Switch recent video folder"}
              >
                <div className="flex items-center gap-1.5 truncate">
                  <FolderOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  <SelectValue placeholder="Recent folder…" />
                </div>
              </SelectTrigger>
              <SelectContent>
                {recentFolders.map((rf) => (
                  <SelectItem key={rf} value={rf} title={rf} className="text-xs">
                    {folderBasename(rf)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Button
              variant="outline"
              size="sm"
              className="h-8 px-2.5 text-xs"
              onClick={() => void handleOpenFolder()}
              title="Browse for another video folder"
            >
              Open…
            </Button>
          </div>
        ) : (
          <Button
            variant="outline"
            size="sm"
            onClick={() => void handleOpenFolder()}
            title={workingRoot ?? "Open a folder containing video clips"}
          >
            <FolderOpen className="h-3.5 w-3.5 mr-1.5" />
            {workingRoot ? folderBasename(workingRoot) : "Open folder…"}
          </Button>
        )}

        {workingRoot && (
          <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium">
            {visible.length === workspaces.length ? (
              <>
                <span className="tabular-nums text-emerald-300">{workspaces.length}</span>
                <span className="text-emerald-500/80">
                  video{workspaces.length === 1 ? "" : "s"}
                </span>
              </>
            ) : (
              <>
                <span className="tabular-nums text-emerald-300">{visible.length}</span>
                <span className="text-emerald-500/80">of</span>
                <span className="tabular-nums text-emerald-300">{workspaces.length}</span>
                <span className="text-emerald-500/80">shown</span>
              </>
            )}
          </div>
        )}

        <div
          data-tauri-drag-region={showCustomWindowControls ? "" : undefined}
          className="flex-1 min-w-4 self-stretch"
        />

        <div className="flex items-center gap-1.5 shrink-0">
          {updateAvailable && (
            <Button
              size="sm"
              className="bg-emerald-600 hover:bg-emerald-500 text-white"
              disabled={updating || anyRunning}
              onClick={() => void handleInstallUpdate()}
              title={anyRunning ? "Wait for active jobs to finish before updating" : `Install v${updateAvailable}`}
            >
              <Download className="h-3.5 w-3.5 mr-1.5" />
              {updating ? "Updating…" : `Update v${updateAvailable}`}
            </Button>
          )}
          {anyRunning && (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => void handleCancelJobs()}
              title="Cancel active jobs and terminate child ffmpeg processes"
            >
              <Square className="h-3.5 w-3.5 mr-1.5" />
              Cancel
            </Button>
          )}
          {workingRoot && (
            <>
              <Button
                variant="secondary"
                size="sm"
                disabled={scanning}
                onClick={() => void handleScan()}
                title="Scan working folder for new or renamed video clips"
              >
                <Radar className={`h-3.5 w-3.5 mr-1.5 ${scanning ? "animate-spin" : ""}`} />
                {scanning ? "Scanning…" : "Scan"}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setRenameOpen(true)}
                title="Rename source videos on disk using embedded creation-date metadata"
              >
                <CalendarClock className="h-4 w-4 mr-1.5" />
                Rename…
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setCollectOpen(true)}
                title="Preview and confirm before collecting outputs"
              >
                <FolderDown className="h-4 w-4 mr-1.5" />
                Collect…
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setDoctorOpen(true)}
            title="System diagnostics (Doctor)"
          >
            <Stethoscope className="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setConfigOpen(true)}
            title="Configuration"
          >
            <Settings className="h-4 w-4" />
          </Button>
        </div>
        {showCustomWindowControls && <WindowControls />}
      </header>

      <BatchActionBar
        selected={selected}
        lockedSlugs={lockedSlugs}
        onBeforeMutateWorkspaces={handleBeforeMutateWorkspace}
        onCleared={() => { setSelected(new Set()); refetch() }}
      />

      {banner && (
        <div className="px-6 py-2 bg-muted/60 border-b border-border text-xs flex items-center justify-between">
          <span>{banner}</span>
          <button onClick={() => setBanner(null)} className="text-muted-foreground hover:text-foreground">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {!workingRoot ? (
        <div className="flex-1 min-h-0 overflow-y-auto">
          <main className="max-w-2xl mx-auto p-6">
            <div className="py-20 text-center space-y-4">
              <div className="text-base font-medium">Choose a video folder to get started</div>
              <p className="text-sm text-muted-foreground">
                Pick a folder, drop a folder or video clip onto this window, or select a recent folder.
              </p>
              <div className="flex justify-center gap-2">
                <Button onClick={() => void handleOpenFolder()}>
                  <FolderOpen className="h-4 w-4 mr-2" />
                  Open folder…
                </Button>
                <Button variant="outline" onClick={() => setDoctorOpen(true)}>
                  <Stethoscope className="h-4 w-4 mr-2" />
                  Run Doctor
                </Button>
              </div>
            </div>
          </main>
        </div>
      ) : (
        <div ref={splitContainerRef} className="flex-1 min-h-0 flex">
          {/* Left pane: Full-height scannable workspace list */}
          <div
            ref={setListCol}
            style={{ width: `${leftPanePct}%` }}
            className="relative overflow-hidden min-w-[340px] max-w-[65%] border-r border-border bg-muted/5 shrink-0"
          >
            <div className="absolute inset-0 overflow-y-auto">
              <main className="p-4 space-y-2">
                <FilterBar value={filter} onChange={setFilter} workspaces={workspaces} />
                {workspaces.length === 0 ? (
                  <div className="text-muted-foreground text-sm py-12 text-center space-y-3">
                    <div>No videos scanned in this folder yet.</div>
                    <Button size="sm" disabled={scanning} onClick={() => void handleScan()}>
                      <Radar className="h-3.5 w-3.5 mr-1.5" />
                      {scanning ? "Scanning…" : "Scan folder for videos"}
                    </Button>
                  </div>
                ) : visible.length === 0 ? (
                  <div className="text-muted-foreground text-sm py-12 text-center">
                    No videos match the current filter.
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 px-2 py-1">
                      <label className="flex items-center gap-2 text-xs text-muted-foreground cursor-pointer select-none w-fit">
                        <Checkbox
                          checked={selectAllState}
                          onCheckedChange={toggleSelectAll}
                          aria-label="Select all visible videos"
                        />
                        <span>
                          {visibleSelectedCount === 0
                            ? `Select all (${visible.length})`
                            : visibleSelectedCount === visible.length
                            ? `Deselect all (${visible.length})`
                            : `${visibleSelectedCount} of ${visible.length} selected`}
                        </span>
                      </label>
                      <div className="flex items-center gap-2">
                        {activeWorkspace && (
                          <button
                            type="button"
                            onClick={() => setActiveSlug(null)}
                            className="text-xs text-primary hover:underline cursor-pointer"
                          >
                            Overview
                          </button>
                        )}
                        {pendingRunnableSlugs.length > 0 && (
                          <Button
                            size="sm"
                            variant="secondary"
                            className="h-7 px-2.5 text-xs"
                            disabled={anyRunning}
                            onClick={handleRunPending}
                            title="Run all pending or failed videos up to review/completion"
                          >
                            <Play className="h-3 w-3 mr-1.5" />
                            Run pending ({pendingRunnableSlugs.length})
                          </Button>
                        )}
                      </div>
                    </div>
                    {visible.map((ws) => (
                      <WorkspaceRow
                        key={ws.slug}
                        ws={ws}
                        selected={selected.has(ws.slug)}
                        active={activeSlug === ws.slug}
                        onSelectChange={toggleSelect}
                        onActivate={(slug) => setActiveSlug(slug)}
                        onOpenLog={(slug, stage) => setLogOpen({ slug, stage })}
                        onOpenCuts={handleOpenCuts}
                      />
                    ))}
                  </div>
                )}
              </main>
            </div>
            {cutsSlug && (
              <div className="absolute inset-0 z-40 bg-black/70" aria-hidden />
            )}
          </div>

          {/* Draggable vertical resize handle */}
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize workspace list and inspector panes"
            onMouseDown={(e) => {
              e.preventDefault()
              setIsResizing(true)
            }}
            onDoubleClick={() => setLeftPanePct(42)}
            title="Drag to resize panes (double-click to reset)"
            className={
              "w-1.5 -ml-0.5 z-20 cursor-col-resize shrink-0 transition-colors " +
              (isResizing ? "bg-primary/60" : "bg-transparent hover:bg-primary/40")
            }
          />

          {/* Right pane: Always-on Workspace Inspector / Live Preview */}
          <WorkspaceInspector
            workingRoot={workingRoot}
            workspaces={workspaces}
            activeWorkspace={activeWorkspace}
            pendingRunnableSlugs={pendingRunnableSlugs}
            anyRunning={anyRunning}
            scanning={scanning}
            followPlayback={followPlayback}
            isResizing={isResizing}
            previewIframeRef={previewIframeRef}
            onToggleFollow={() => setFollowPlayback((v) => !v)}
            onCloseWorkspace={() => setActiveSlug(null)}
            onOpenCuts={handleOpenCuts}
            onOpenLog={(slug, stage) => setLogOpen({ slug, stage })}
            onBeforeMutateWorkspace={handleBeforeMutateWorkspace}
            onFilterStatus={(status) => setFilter((f) => ({ ...f, status }))}
            onScan={() => void handleScan()}
            onRunPending={handleRunPending}
            onOpenRename={() => setRenameOpen(true)}
            onOpenCollect={() => setCollectOpen(true)}
            onError={(msg) => setBanner(msg)}
          />
        </div>
      )}

      <LogDrawer
        slug={logOpen?.slug ?? null}
        stage={logOpen?.stage ?? null}
        onClose={() => setLogOpen(null)}
      />
      <CutsDrawer
        slug={cutsSlug}
        externalCutsEvent={externalCutsEvent}
        onClose={() => { setCutsSlug(null); refetch() }}
        container={listCol}
        activeSceneId={
          previewSlug && cutsSlug === previewSlug && previewPlayback?.slug === previewSlug
            ? previewPlayback.activeSceneId
            : null
        }
        playbackPaused={
          previewSlug && cutsSlug === previewSlug && previewPlayback?.slug === previewSlug
            ? previewPlayback.paused
            : true
        }
        playbackReason={
          previewSlug && cutsSlug === previewSlug && previewPlayback?.slug === previewSlug
            ? previewPlayback.reason
            : null
        }
        followPlayback={followPlayback}
        onSeekPreview={handleSeekPreview}
        onDraftScenesChange={handleDraftScenesChange}
      />
      <ConfigDrawer
        open={configOpen}
        onOpenChange={setConfigOpen}
        workingRoot={workingRoot}
        configRevision={configRevision}
        recentFolders={recentFolders}
        onRecentFoldersChange={setRecentFolders}
      />
      <CollectDialog open={collectOpen} onOpenChange={setCollectOpen} />
      <RenameDialog
        open={renameOpen}
        workingRoot={workingRoot}
        onOpenChange={setRenameOpen}
        onBeforeMutateWorkspaces={handleBeforeMutateWorkspace}
        onRenamed={handleRenamed}
      />
      <DoctorDialog open={doctorOpen} onOpenChange={setDoctorOpen} />
    </div>
  )
}
