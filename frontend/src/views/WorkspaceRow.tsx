import { useRef } from "react"
import { Loader2, Film, Lock } from "lucide-react"
import { cn, formatDuration } from "@/lib/utils"
import { Checkbox } from "@/components/ui/checkbox"
import { api, type Workspace } from "@/lib/api"
import { nextAction } from "@/lib/nextAction"

const STAGES = ["probe", "detect", "preview", "review", "plan", "split", "verify"] as const

const STATUS_COLOR: Record<string, string> = {
  done: "bg-emerald-500",
  pending: "bg-zinc-700",
  running: "bg-blue-500 animate-pulse",
  failed: "bg-red-500",
  awaiting_user: "bg-amber-500",
  skipped: "bg-zinc-600",
}

type Props = {
  ws: Workspace
  selected: boolean
  active: boolean
  onSelectChange: (slug: string, selected: boolean, shiftKey: boolean) => void
  onActivate: (slug: string) => void
  onOpenLog: (slug: string, stage: string) => void
  onOpenCuts: (slug: string) => void
}

function NextPill({
  ws,
  onOpenCuts,
}: {
  ws: Workspace
  onOpenCuts: (s: string) => void
}) {
  if (ws.locked_by && ws.locked_by.actor === "cli") {
    return (
      <span
        className="px-2 py-1 rounded-md text-[11px] font-medium flex items-center gap-1 bg-violet-500/15 text-violet-300 ring-1 ring-inset ring-violet-500/30 shrink-0"
        title={`Locked by CLI pid ${ws.locked_by.pid}`}
      >
        <Lock className="h-3 w-3 animate-pulse" />
        CLI {ws.locked_by.stage}
      </span>
    )
  }

  const a = nextAction(ws)
  const base = "px-2 py-1 rounded-md text-[11px] font-medium flex items-center gap-1 shrink-0"
  if (a.kind === "done") {
    return <span className={cn(base, "bg-emerald-500/15 text-emerald-300")}>{a.label}</span>
  }
  if (a.kind === "running") {
    return (
      <span className={cn(base, "bg-blue-500/15 text-blue-300")}>
        <Loader2 className="h-3 w-3 animate-spin" />
        {a.label}
      </span>
    )
  }
  if (a.kind === "idle") {
    return <span className={cn(base, "bg-muted text-muted-foreground")}>{a.label}</span>
  }
  if (a.kind === "ignored") {
    return (
      <span className={cn(base, "bg-zinc-500/40 text-zinc-100 ring-1 ring-inset ring-zinc-400/50")}>
        {a.label}
      </span>
    )
  }
  const onClick = (e: React.MouseEvent) => {
    e.stopPropagation()
    if (a.kind === "retry") return void api.workspaces.run(ws.slug, { only: a.stage })
    if (a.kind === "review") return onOpenCuts(ws.slug)
    if (a.kind === "empty") return onOpenCuts(ws.slug)
    if (a.kind === "run") return void api.workspaces.run(ws.slug, {})
  }
  const tone =
    a.kind === "retry"
      ? "bg-red-500/15 text-red-300 hover:bg-red-500/25"
      : a.kind === "review"
      ? "bg-amber-500/15 text-amber-300 hover:bg-amber-500/25"
      : a.kind === "empty"
      ? "bg-orange-500/20 text-orange-300 hover:bg-orange-500/30 ring-1 ring-inset ring-orange-500/30"
      : "bg-primary/15 text-primary hover:bg-primary/25"
  return (
    <button
      type="button"
      onClick={onClick}
      title={
        a.kind === "empty"
          ? "Detector found 0 scenes — click to open the cut dialog: cut the whole clip or enter time ranges manually"
          : undefined
      }
      className={cn(base, "cursor-pointer transition-colors", tone)}
    >
      {a.label}
    </button>
  )
}

export function WorkspaceRow({
  ws,
  selected,
  active,
  onSelectChange,
  onActivate,
  onOpenLog,
  onOpenCuts,
}: Props) {
  const shiftHeldRef = useRef(false)

  return (
    <div
      className={cn(
        "rounded-lg border bg-card text-card-foreground transition-colors",
        "hover:bg-accent/40",
        ws.ignored && "bg-zinc-700/40 border-zinc-500 border-l-4 border-l-zinc-300",
        selected && "ring-2 ring-primary/60 border-primary/40",
        active && "ring-2 ring-blue-400/70 border-blue-400/50 bg-blue-500/10",
      )}
    >
      <div className="w-full px-3 py-2 flex items-center gap-2.5 select-none">
        <Checkbox
          checked={selected}
          onPointerDown={(e) => {
            shiftHeldRef.current = e.shiftKey
          }}
          onClick={(e) => {
            e.stopPropagation()
            shiftHeldRef.current = e.shiftKey
          }}
          onCheckedChange={(c) => {
            const shift = shiftHeldRef.current
            shiftHeldRef.current = false
            onSelectChange(ws.slug, !!c, shift)
          }}
          aria-label={`Select ${ws.slug}`}
        />
        <button
          type="button"
          onClick={() => onActivate(ws.slug)}
          className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
        >
          {ws.first_thumb ? (
            <img
              src={api.workspaces.thumbUrl(ws.slug, ws.first_thumb)}
              alt=""
              className="w-12 h-7 rounded object-contain bg-black/70 ring-1 ring-border shrink-0"
              loading="lazy"
            />
          ) : (
            <div className="w-12 h-7 rounded bg-muted ring-1 ring-border shrink-0" />
          )}
          <div className="min-w-0 flex-1">
            <div className="font-medium text-sm truncate leading-tight">{ws.slug}</div>
            {(formatDuration(ws.duration_seconds) || ws.scenes_found !== null) && (
              <div className="text-[11px] text-muted-foreground tabular-nums leading-tight flex items-center gap-1 mt-0.5">
                {formatDuration(ws.duration_seconds) && (
                  <span>{formatDuration(ws.duration_seconds)}</span>
                )}
                {formatDuration(ws.duration_seconds) && ws.scenes_found !== null && (
                  <span className="opacity-50">·</span>
                )}
                {ws.scenes_found !== null && (
                  <span className={ws.scenes_found === 0 ? "text-orange-300/90" : undefined}>
                    {ws.scenes_found} scene{ws.scenes_found === 1 ? "" : "s"}
                  </span>
                )}
              </div>
            )}
          </div>
        </button>
        {ws.stages.split === "done" && ws.output_count > 0 && (
          <span
            className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] font-medium bg-muted text-muted-foreground flex-shrink-0"
            title={`${ws.output_count} output clip${ws.output_count === 1 ? "" : "s"} in output/`}
          >
            <Film className="h-3 w-3" />
            {ws.output_count}
          </span>
        )}
        <NextPill ws={ws} onOpenCuts={onOpenCuts} />
        <div className="hidden sm:flex gap-0.5 shrink-0">
          {STAGES.map((s) => {
            const status = ws.stages[s] ?? "pending"
            const hasLog = status !== "pending" && status !== "skipped"
            return (
              <button
                key={s}
                type="button"
                title={`${s}: ${status}${hasLog ? " (click to view log)" : ""}`}
                onClick={
                  hasLog
                    ? (e) => {
                        e.stopPropagation()
                        onOpenLog(ws.slug, s)
                      }
                    : undefined
                }
                disabled={!hasLog}
                className={cn(
                  "w-2 h-2 rounded-sm transition-transform",
                  STATUS_COLOR[status],
                  hasLog && "cursor-pointer hover:scale-125 hover:ring-1 hover:ring-foreground/60",
                  !hasLog && "cursor-default",
                )}
              />
            )
          })}
        </div>
      </div>
    </div>
  )
}
