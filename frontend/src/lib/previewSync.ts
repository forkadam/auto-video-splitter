import type { CutsBody } from "./api"
import { TC_RE, parseTc } from "./timecode"

export type PreviewSyncScene = {
  id: number
  start: number
  end: number
  keep: boolean
  merge_with_next: boolean
  label: string | null
}

export type ParentToPreviewMessage =
  | { type: "vsplit:seek"; time: number; play?: boolean }
  | { type: "vsplit:autoScroll"; enabled: boolean }
  | { type: "vsplit:cuts"; scenes: PreviewSyncScene[] }

export type PreviewToParentMessage =
  | { type: "vsplit:ready"; duration: number | null; currentTime: number }
  | {
      type: "vsplit:time"
      currentTime: number
      duration: number | null
      activeSceneId: number | null
      paused: boolean
      reason: string
    }

export function cutsToSyncScenes(cuts: CutsBody): PreviewSyncScene[] {
  const out: PreviewSyncScene[] = []
  for (const s of cuts.scenes) {
    if (!TC_RE.test(s.start) || !TC_RE.test(s.end)) continue
    const start = parseTc(s.start)
    const end = parseTc(s.end)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    out.push({
      id: s.id,
      start,
      end,
      keep: s.keep,
      merge_with_next: s.merge_with_next,
      label: s.label,
    })
  }
  return out
}
