import { useEffect, useState, type RefObject } from "react"
import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  Clock,
  ExternalLink,
  Eye,
  Film,
  FolderDown,
  Info,
  Loader2,
  LocateFixed,
  Lock,
  Play,
  Radar,
  RotateCcw,
  Scissors,
  Trash2,
  X,
} from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card"
import { api, type Workspace } from "@/lib/api"
import { nextAction } from "@/lib/nextAction"
import { cn, formatDuration } from "@/lib/utils"
import type { FilterState } from "@/lib/workspaceFilter"
import { ConfirmDialog } from "./ConfirmDialog"
import { ResetStageDialog } from "./ResetStageDialog"

const STAGES = ["probe", "detect", "preview", "review", "plan", "split", "verify"] as const

const STATUS_DOT: Record<string, string> = {
  done: "bg-emerald-500",
  pending: "bg-zinc-700",
  running: "bg-blue-500 animate-pulse",
  failed: "bg-red-500",
  awaiting_user: "bg-amber-500",
  skipped: "bg-zinc-600",
}

const STATUS_CARD: Record<string, string> = {
  done: "border-emerald-500/35 bg-emerald-500/8 text-emerald-200",
  pending: "border-border bg-card/50 text-muted-foreground",
  running: "border-blue-500/50 bg-blue-500/12 text-blue-200",
  failed: "border-red-500/50 bg-red-500/12 text-red-200",
  awaiting_user: "border-amber-500/50 bg-amber-500/12 text-amber-200",
  skipped: "border-border/60 bg-muted/20 text-muted-foreground/70",
}

type Detail = {
  workspace_path?: string
  thumb_names?: string[]
  manifest?: {
    metadata?: {
      duration_seconds?: number | null
      width?: number | null
      height?: number | null
      fps?: number | null
      video_codec?: string | null
    }
  }
}

function folderBasename(p: string): string {
  const parts = p.replace(/[/\\]+$/, "").split(/[/\\]/)
  return parts[parts.length - 1] || p
}

type Props = {
  workingRoot: string
  workspaces: Workspace[]
  activeWorkspace: Workspace | null
  pendingRunnableSlugs: string[]
  anyRunning: boolean
  scanning: boolean
  followPlayback: boolean
  isResizing: boolean
  previewIframeRef: RefObject<HTMLIFrameElement | null>
  onToggleFollow: () => void
  onCloseWorkspace: () => void
  onOpenCuts: (slug: string) => void
  onOpenLog: (slug: string, stage: string) => void
  onBeforeMutateWorkspace: (slugs: string[]) => void
  onFilterStatus: (status: FilterState["status"]) => void
  onScan: () => void
  onRunPending: () => void
  onOpenRename: () => void
  onOpenCollect: () => void
  onError: (msg: string) => void
}

export function WorkspaceInspector({
  workingRoot,
  workspaces,
  activeWorkspace,
  pendingRunnableSlugs,
  anyRunning,
  scanning,
  followPlayback,
  isResizing,
  previewIframeRef,
  onToggleFollow,
  onCloseWorkspace,
  onOpenCuts,
  onOpenLog,
  onBeforeMutateWorkspace,
  onFilterStatus,
  onScan,
  onRunPending,
  onOpenRename,
  onOpenCollect,
  onError,
}: Props) {
  const [detail, setDetail] = useState<{ slug: string; data: Detail } | null>(null)
  const [showDetailsStrip, setShowDetailsStrip] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [cleanOpen, setCleanOpen] = useState(false)

  const activeSlug = activeWorkspace?.slug ?? null
  const previewReady = activeWorkspace?.stages.preview === "done"
  const activeDetail = activeSlug && detail?.slug === activeSlug ? detail.data : null

  useEffect(() => {
    if (!activeSlug) return
    let cancelled = false
    api.workspaces
      .detail(activeSlug)
      .then((d) => {
        if (!cancelled) setDetail({ slug: activeSlug, data: d as unknown as Detail })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [activeSlug, activeWorkspace?.stages.probe, activeWorkspace?.stages.preview, activeWorkspace?.stages.split])

  // --- Empty state: Folder Overview ---
  if (!activeWorkspace) {
    const counts = {
      total: workspaces.length,
      pending: 0,
      review: 0,
      done: 0,
      failed: 0,
      running: 0,
      ignored: 0,
    }
    for (const ws of workspaces) {
      if (ws.ignored) {
        counts.ignored++
        continue
      }
      if (ws.any_failed) counts.failed++
      else if (ws.all_done) counts.done++
      else if (ws.any_awaiting) counts.review++
      else if (Object.values(ws.stages).includes("running")) counts.running++
      else counts.pending++
    }

    return (
      <div className="flex-1 min-w-0 flex flex-col bg-background overflow-y-auto">
        <div className="px-6 py-4 border-b border-border flex items-center justify-between gap-3 bg-muted/10 flex-shrink-0">
          <div className="min-w-0">
            <h2 className="text-sm font-semibold truncate">
              Folder Overview · {folderBasename(workingRoot)}
            </h2>
            <p className="text-xs text-muted-foreground font-mono truncate mt-0.5" title={workingRoot}>
              {workingRoot}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {pendingRunnableSlugs.length > 0 && (
              <Button size="sm" disabled={anyRunning} onClick={onRunPending}>
                <Play className="h-3.5 w-3.5 mr-1.5" />
                Run pending ({pendingRunnableSlugs.length})
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={scanning} onClick={onScan}>
              <Radar className={cn("h-3.5 w-3.5 mr-1.5", scanning && "animate-spin")} />
              {scanning ? "Scanning…" : "Scan"}
            </Button>
          </div>
        </div>

        <div className="p-6 space-y-6 max-w-4xl">
          {workspaces.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-10 text-center space-y-3">
              <div className="text-sm font-medium">No videos tracked in this folder yet</div>
              <p className="text-xs text-muted-foreground max-w-md mx-auto">
                Click <strong>Scan</strong> to discover video clips in this folder, or drag and drop clips directly onto the window.
              </p>
              <Button size="sm" disabled={scanning} onClick={onScan}>
                <Radar className={cn("h-3.5 w-3.5 mr-1.5", scanning && "animate-spin")} />
                {scanning ? "Scanning…" : "Scan folder for videos"}
              </Button>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                <button
                  type="button"
                  onClick={() => onFilterStatus("any")}
                  className="rounded-lg border border-border bg-card/70 hover:bg-accent/40 p-4 text-left transition-colors"
                >
                  <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    Total Clips
                  </div>
                  <div className="text-2xl font-bold tabular-nums mt-1">{counts.total}</div>
                </button>
                <button
                  type="button"
                  onClick={() => onFilterStatus("pending")}
                  className="rounded-lg border border-border bg-card/70 hover:bg-accent/40 p-4 text-left transition-colors"
                >
                  <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    Pending
                  </div>
                  <div className="text-2xl font-bold tabular-nums text-blue-400 mt-1">
                    {counts.pending}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onFilterStatus("awaiting")}
                  className="rounded-lg border border-border bg-card/70 hover:bg-accent/40 p-4 text-left transition-colors"
                >
                  <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    Needs Review
                  </div>
                  <div className="text-2xl font-bold tabular-nums text-amber-400 mt-1">
                    {counts.review}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => onFilterStatus("done")}
                  className="rounded-lg border border-border bg-card/70 hover:bg-accent/40 p-4 text-left transition-colors"
                >
                  <div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
                    Done
                  </div>
                  <div className="text-2xl font-bold tabular-nums text-emerald-400 mt-1">
                    {counts.done}
                  </div>
                </button>
              </div>

              {(counts.failed > 0 || counts.running > 0 || counts.ignored > 0) && (
                <div className="flex items-center gap-2 flex-wrap text-xs">
                  {counts.running > 0 && (
                    <button
                      type="button"
                      onClick={() => onFilterStatus("running")}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-blue-500/15 text-blue-300 border border-blue-500/30 hover:bg-blue-500/25"
                    >
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {counts.running} running
                    </button>
                  )}
                  {counts.failed > 0 && (
                    <button
                      type="button"
                      onClick={() => onFilterStatus("failed")}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-red-500/15 text-red-300 border border-red-500/30 hover:bg-red-500/25"
                    >
                      <AlertCircle className="h-3 w-3" />
                      {counts.failed} failed
                    </button>
                  )}
                  {counts.ignored > 0 && (
                    <button
                      type="button"
                      onClick={() => onFilterStatus("ignored")}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-zinc-500/20 text-zinc-300 border border-zinc-500/30 hover:bg-zinc-500/30"
                    >
                      {counts.ignored} ignored
                    </button>
                  )}
                </div>
              )}

              <div className="rounded-xl border border-border bg-card/40 p-5 space-y-3">
                <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
                  Quick Actions
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {pendingRunnableSlugs.length > 0 && (
                    <Button size="sm" variant="secondary" disabled={anyRunning} onClick={onRunPending}>
                      <Play className="h-3.5 w-3.5 mr-1.5" />
                      Run all pending ({pendingRunnableSlugs.length})
                    </Button>
                  )}
                  <Button size="sm" variant="outline" onClick={onOpenRename}>
                    <CalendarClock className="h-3.5 w-3.5 mr-1.5" />
                    Rename by creation date…
                  </Button>
                  <Button size="sm" variant="outline" onClick={onOpenCollect}>
                    <FolderDown className="h-3.5 w-3.5 mr-1.5" />
                    Collect finished clips…
                  </Button>
                </div>
                <p className="text-xs text-muted-foreground leading-relaxed pt-1">
                  Click any video on the left to inspect its pipeline stages, view logs, or preview scenes and timeline side-by-side. Shift-click checkboxes to run batch actions.
                </p>
              </div>
            </>
          )}
        </div>
      </div>
    )
  }

  // --- Selected Workspace Inspector ---
  const ws = activeWorkspace
  const isLocked = ws.locked_by !== null
  const next = nextAction(ws)
  const md = activeDetail?.manifest?.metadata
  const thumbNames = activeDetail?.thumb_names ?? []
  const metaBits = [
    formatDuration(md?.duration_seconds ?? ws.duration_seconds),
    md?.width && md?.height ? `${md.width}×${md.height}` : null,
    md?.fps ? `${Math.round(md.fps)} fps` : null,
    md?.video_codec ?? null,
    ws.scenes_found !== null ? `${ws.scenes_found} scene${ws.scenes_found === 1 ? "" : "s"}` : null,
  ].filter(Boolean) as string[]

  const openExternal = () => {
    api.workspaces
      .openPreview(ws.slug)
      .catch((e: unknown) =>
        onError(`Failed to open external player: ${e instanceof Error ? e.message : e}`),
      )
  }

  const runPrimaryNext = () => {
    if (next.kind === "retry") {
      void api.workspaces.run(ws.slug, { only: next.stage })
    } else if (next.kind === "review" || next.kind === "empty") {
      onOpenCuts(ws.slug)
    } else {
      void api.workspaces.run(ws.slug, {})
    }
  }

  const showCutsButton =
    ws.stages.preview === "done" || ws.stages.review === "awaiting_user" || ws.stages.review === "done"

  return (
    <div className="flex-1 min-w-0 flex flex-col bg-background pointer-events-auto">
      {/* Inspector Header */}
      <div className="px-4 py-2.5 border-b border-border flex items-center gap-2 bg-muted/10 flex-shrink-0">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-semibold truncate">{ws.slug}</span>
            {ws.stages.split === "done" && ws.output_count > 0 && (
              <span
                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-emerald-500/15 text-emerald-300 shrink-0"
                title={`${ws.output_count} output clip${ws.output_count === 1 ? "" : "s"} in output/`}
              >
                <Film className="h-3 w-3" />
                {ws.output_count}
              </span>
            )}
            {ws.locked_by?.actor === "cli" && (
              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] bg-violet-500/15 text-violet-300 shrink-0">
                <Lock className="h-3 w-3 animate-pulse" />
                CLI {ws.locked_by.stage}
              </span>
            )}
          </div>
          {metaBits.length > 0 && (
            <div className="text-[11px] text-muted-foreground font-mono truncate">
              {metaBits.join(" · ")}
            </div>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {showCutsButton && (
            <Button
              size="sm"
              variant={ws.stages.review === "awaiting_user" ? "default" : "secondary"}
              className="h-7 px-2.5 text-xs"
              disabled={isLocked}
              onClick={() => onOpenCuts(ws.slug)}
              title="Open cuts.json editor on the left side-by-side with the preview video"
            >
              <Scissors className="h-3.5 w-3.5 mr-1.5" />
              Edit cuts
            </Button>
          )}
          {previewReady && (
            <>
              <Button
                variant={followPlayback ? "secondary" : "ghost"}
                size="sm"
                className="h-7 px-2.5 text-xs"
                onClick={onToggleFollow}
                aria-pressed={followPlayback}
                title="Automatically scroll the active scene into view as the video plays"
              >
                <LocateFixed className="h-3.5 w-3.5 mr-1.5" />
                Follow
              </Button>
              <Button
                variant={showDetailsStrip ? "secondary" : "ghost"}
                size="sm"
                className="h-7 px-2 text-xs"
                onClick={() => setShowDetailsStrip((v) => !v)}
                aria-pressed={showDetailsStrip}
                title="Show pipeline stages, logs, and workspace actions"
              >
                <Info className="h-3.5 w-3.5 mr-1" />
                Manage
              </Button>
            </>
          )}
          <Button
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs"
            onClick={openExternal}
            title="Open video in external video player (configure in Settings → Desktop & Tools)"
          >
            <ExternalLink className="h-3.5 w-3.5 mr-1" />
            External
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            onClick={onCloseWorkspace}
            title="Back to folder overview"
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      {/* Collapsible Manage strip when preview is open */}
      {previewReady && showDetailsStrip && (
        <div className="px-4 py-2.5 border-b border-border bg-card/50 flex flex-wrap items-center justify-between gap-3 flex-shrink-0">
          <div className="flex items-center gap-1.5 flex-wrap">
            {STAGES.map((s) => {
              const status = ws.stages[s] ?? "pending"
              const hasLog = status !== "pending" && status !== "skipped"
              return (
                <button
                  key={s}
                  type="button"
                  disabled={!hasLog}
                  onClick={hasLog ? () => onOpenLog(ws.slug, s) : undefined}
                  title={hasLog ? `View ${s} log (${status})` : `${s}: ${status}`}
                  className={cn(
                    "inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md text-[11px] font-mono border transition-colors",
                    hasLog
                      ? "border-border bg-muted/40 text-foreground/90 hover:bg-accent cursor-pointer"
                      : "border-border/50 bg-transparent text-muted-foreground/60 cursor-default",
                  )}
                >
                  <span className={cn("w-1.5 h-1.5 rounded-full shrink-0", STATUS_DOT[status])} />
                  <span>{s}</span>
                </button>
              )
            })}
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <Button size="sm" variant="secondary" className="h-7 px-2.5 text-xs" disabled={isLocked} onClick={() => void api.workspaces.run(ws.slug, {})}>
              <Play className="h-3 w-3 mr-1" />
              Run
            </Button>
            <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={isLocked} onClick={() => setResetOpen(true)}>
              <RotateCcw className="h-3 w-3 mr-1" />
              Reset…
            </Button>
            {ws.ignored ? (
              <Button size="sm" variant="ghost" className="h-7 px-2.5 text-xs" disabled={isLocked} onClick={() => void api.workspaces.unignore(ws.slug)}>
                Unignore
              </Button>
            ) : (
              <Button size="sm" variant="outline" className="h-7 px-2.5 text-xs" disabled={isLocked} onClick={() => void api.workspaces.ignore(ws.slug)}>
                Ignore
              </Button>
            )}
            <Button size="sm" variant="destructive" className="h-7 px-2.5 text-xs" disabled={isLocked} onClick={() => setCleanOpen(true)}>
              <Trash2 className="h-3 w-3 mr-1" />
              Clean
            </Button>
          </div>
        </div>
      )}

      {/* Main Inspector Body: Live Preview iframe OR Stage/Pending Inspector */}
      {previewReady ? (
        <iframe
          ref={previewIframeRef}
          key={ws.slug}
          src={api.workspaces.previewUrl(ws.slug)}
          title={`${ws.slug} preview`}
          className={cn("flex-1 w-full border-0 bg-background", isResizing && "pointer-events-none")}
        />
      ) : (
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          {/* Action bar */}
          <div className="flex items-center gap-2 flex-wrap">
            {!ws.ignored && next.kind !== "running" && next.kind !== "done" && (
              <Button size="sm" disabled={isLocked} onClick={runPrimaryNext}>
                <Play className="h-3.5 w-3.5 mr-1.5" />
                {next.kind === "retry" ? next.label : "Run up to review"}
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={isLocked} onClick={() => setResetOpen(true)}>
              <RotateCcw className="h-3.5 w-3.5 mr-1.5" />
              Reset…
            </Button>
            {ws.ignored ? (
              <Button size="sm" variant="secondary" disabled={isLocked} onClick={() => void api.workspaces.unignore(ws.slug)}>
                Unignore
              </Button>
            ) : (
              <Button size="sm" variant="outline" disabled={isLocked} onClick={() => void api.workspaces.ignore(ws.slug)}>
                Ignore
              </Button>
            )}
            <Button size="sm" variant="destructive" disabled={isLocked} onClick={() => setCleanOpen(true)}>
              <Trash2 className="h-3.5 w-3.5 mr-1.5" />
              Clean
            </Button>
          </div>

          {/* 7-Stage Pipeline Grid */}
          <div className="space-y-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              Pipeline Stages
            </div>
            <div className="grid grid-cols-2 sm:grid-cols-4 xl:grid-cols-7 gap-2">
              {STAGES.map((s) => {
                const status = ws.stages[s] ?? "pending"
                const hasLog = status !== "pending" && status !== "skipped"
                return (
                  <button
                    key={s}
                    type="button"
                    disabled={!hasLog}
                    onClick={hasLog ? () => onOpenLog(ws.slug, s) : undefined}
                    title={hasLog ? `Click to view ${s} log` : `${s}: ${status}`}
                    className={cn(
                      "rounded-lg border p-3 text-left transition-colors",
                      STATUS_CARD[status] ?? STATUS_CARD.pending,
                      hasLog ? "cursor-pointer hover:brightness-110" : "cursor-default",
                    )}
                  >
                    <div className="flex items-center gap-1.5">
                      <span className={cn("w-2 h-2 rounded-full shrink-0", STATUS_DOT[status])} />
                      <span className="text-xs font-mono font-semibold capitalize">{s}</span>
                    </div>
                    <div className="text-[11px] opacity-75 mt-1 truncate">
                      {status.replace("_", " ")}
                    </div>
                  </button>
                )
              })}
            </div>
          </div>

          {/* Status Banner / Next Step Guidance */}
          {next.kind === "running" ? (
            <div className="rounded-xl border border-blue-500/40 bg-blue-500/10 p-5 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <Loader2 className="h-5 w-5 text-blue-400 animate-spin shrink-0" />
                <div>
                  <div className="text-sm font-medium text-blue-200">{next.label}</div>
                  <p className="text-xs text-blue-200/70 mt-0.5">
                    Preview video and scene timeline will appear here automatically once preview finishes.
                  </p>
                </div>
              </div>
              {Object.entries(ws.stages).find(([, st]) => st === "running")?.[0] && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => {
                    const st = Object.entries(ws.stages).find(([, v]) => v === "running")?.[0]
                    if (st) onOpenLog(ws.slug, st)
                  }}
                >
                  View log
                </Button>
              )}
            </div>
          ) : next.kind === "retry" ? (
            <div className="rounded-xl border border-red-500/40 bg-red-500/10 p-5 flex items-center justify-between gap-4">
              <div className="flex items-center gap-3">
                <AlertCircle className="h-5 w-5 text-red-400 shrink-0" />
                <div>
                  <div className="text-sm font-medium text-red-200">
                    Stage <code className="font-mono">{next.stage}</code> failed
                  </div>
                  <p className="text-xs text-red-200/75 mt-0.5">
                    Inspect the stage log for details or retry the failed stage.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <Button size="sm" variant="outline" onClick={() => onOpenLog(ws.slug, next.stage)}>
                  View log
                </Button>
                <Button size="sm" disabled={isLocked} onClick={runPrimaryNext}>
                  Retry {next.stage}
                </Button>
              </div>
            </div>
          ) : ws.ignored ? (
            <div className="rounded-xl border border-zinc-600/50 bg-zinc-800/40 p-5 flex items-center justify-between gap-4">
              <div>
                <div className="text-sm font-medium">This video is ignored</div>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Ignored videos are skipped during batch runs and collection.
                </p>
              </div>
              <Button size="sm" variant="secondary" disabled={isLocked} onClick={() => void api.workspaces.unignore(ws.slug)}>
                Unignore
              </Button>
            </div>
          ) : next.kind === "done" ? (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-5 flex items-center gap-3">
              <CheckCircle2 className="h-5 w-5 text-emerald-400 shrink-0" />
              <div>
                <div className="text-sm font-medium text-emerald-200">All pipeline stages completed</div>
                <p className="text-xs text-emerald-200/75 mt-0.5">
                  {ws.output_count} clip{ws.output_count === 1 ? "" : "s"} generated in output/.
                </p>
              </div>
            </div>
          ) : (
            <div className="rounded-xl border border-border bg-card/50 p-5 space-y-2">
              <div className="flex items-center gap-2 text-sm font-medium">
                <Clock className="h-4 w-4 text-primary" />
                <span>No preview generated yet</span>
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">
                Click <strong>Run up to review</strong> above (or <strong>Run pending</strong> on the left) to probe video metadata, detect scenes, and build the proxy video + thumbnails. Once ready, the pinned video player and interactive mini timeline will load right here.
              </p>
            </div>
          )}

          {/* Thumbnails strip if any exist without preview HTML */}
          {thumbNames.length > 0 && (
            <div className="space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wider text-muted-foreground flex items-center gap-1.5">
                <Eye className="h-3.5 w-3.5" />
                Extracted Thumbnails ({thumbNames.length})
              </div>
              <div className="flex gap-2 overflow-x-auto pb-1">
                {thumbNames.map((name) => (
                  <HoverCard key={name} openDelay={100} closeDelay={0}>
                    <HoverCardTrigger asChild>
                      <img
                        src={api.workspaces.thumbUrl(ws.slug, name)}
                        alt={name}
                        className="h-20 rounded-md object-contain bg-black/70 ring-1 ring-border flex-shrink-0 cursor-zoom-in"
                        loading="lazy"
                      />
                    </HoverCardTrigger>
                    <HoverCardContent side="top" align="center" className="w-auto p-1.5 shadow-2xl">
                      <img
                        src={api.workspaces.thumbUrl(ws.slug, name)}
                        alt={name}
                        className="max-w-[480px] max-h-[360px] rounded"
                      />
                      <div className="px-2 py-1 text-xs text-muted-foreground font-mono">
                        {name}
                      </div>
                    </HoverCardContent>
                  </HoverCard>
                ))}
              </div>
            </div>
          )}

          {/* Source Path */}
          <div className="text-xs text-muted-foreground font-mono">
            Source: <span className="text-foreground/80">{ws.source}</span>
          </div>
        </div>
      )}

      <ResetStageDialog
        open={resetOpen}
        onOpenChange={setResetOpen}
        target={ws.slug}
        onConfirm={(stage) => {
          onBeforeMutateWorkspace([ws.slug])
          void api.workspaces.reset(ws.slug, { from: stage })
        }}
      />
      <ConfirmDialog
        open={cleanOpen}
        onOpenChange={setCleanOpen}
        title={`Clean ${ws.slug}?`}
        description="Remove all generated vsplit data (previews, cuts, outputs) for this video. The source video file is never deleted."
        confirmLabel="Clean"
        destructive
        onConfirm={() => {
          onBeforeMutateWorkspace([ws.slug])
          void api.workspaces.clean(ws.slug)
        }}
      />
    </div>
  )
}
