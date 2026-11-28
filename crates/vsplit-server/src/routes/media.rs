use std::borrow::Cow;
use std::convert::Infallible;
use std::fs;

use axum::extract::{Path as AxumPath, Request, State};
use axum::http::{header, HeaderValue, StatusCode};
use axum::response::sse::Event;
use axum::response::{Html, IntoResponse, Response, Sse};
use futures_util::stream::Stream;
use tower::ServiceExt;
use tower_http::services::ServeFile;
use vsplit_core::paths::{validate_slug, workspace_dir};

use crate::auth::{redact_token_in_path, verify_path_token};
use crate::routes::workspaces::require_indexed_slug;
use crate::session::AppState;

const LEGACY_STICKY_PATCH: &str = r##"<style data-vsplit-sticky="1">
  body { margin: 0; padding: 10px 16px 16px; }
  video {
    position: sticky;
    top: 0;
    z-index: 10;
    display: block;
    box-sizing: border-box;
    width: calc(100% + 32px);
    max-width: none;
    max-height: 44vh;
    margin: 0 -16px 10px;
    padding: 8px 16px;
    background: #111;
    border-bottom: 1px solid #2a2a2a;
    object-fit: contain;
    box-shadow: 0 6px 16px rgba(0, 0, 0, 0.55);
  }
  .scene { cursor: pointer; border-radius: 6px; }
  .scene.active { border-color: #60a5fa; background: #18202c; }
</style>
<script>
(() => {
  const parseTc = (s) => {
    const m = /(\d{2}):(\d{2}):(\d{2}\.\d{3})/.exec(s || "");
    return m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : null;
  };
  window.addEventListener("DOMContentLoaded", () => {
    const video = document.querySelector("video");
    const scenes = Array.from(document.querySelectorAll("section.scene"));
    const entries = [];
    for (const el of scenes) {
      const pill = el.querySelector(".scene-header .pill");
      if (pill && /^#\d+$/.test((pill.textContent || "").trim())) {
        const n = pill.textContent.trim().slice(1);
        pill.textContent = "#" + n.padStart(3, "0");
      }
      const infoSpan = el.querySelector(".scene-header > span:nth-of-type(2)");
      const rawText = infoSpan ? infoSpan.textContent || "" : "";
      const cutMatch = /cut at\s+(\d{2}:\d{2}:\d{2}\.\d{3})\s*→\s*(\d{2}:\d{2}:\d{2}\.\d{3})\s*\(([0-9.]+s)\)/.exec(rawText);
      const detMatch = /detected\s+(\d{2}:\d{2}:\d{2}\.\d{3})\s*\(snapped back\s+([0-9.]+s)\s+to keyframe\)/.exec(rawText);
      const cutTc = cutMatch ? cutMatch[1] : null;
      const endTc = cutMatch ? cutMatch[2] : null;
      const durText = cutMatch ? cutMatch[3] : null;
      const startTc = detMatch ? detMatch[1] : cutTc;
      if (infoSpan && startTc && endTc && durText) {
        const snapNote = detMatch
          ? `· ⤷ cuts at ${cutTc} (−${detMatch[2]})`
          : "· ⤷ on keyframe";
        infoSpan.innerHTML = `<strong>${startTc} – ${endTc}</strong> (${durText}) <span style="color:#888;">${snapNote}</span>`;
      }
      const start = parseTc(startTc);
      const end = parseTc(endTc);
      if (start !== null) {
        entries.push({ el, start, end: end ?? start });
        if (video) {
          el.addEventListener("click", () => {
            video.currentTime = start;
            if (video.paused) video.play().catch(() => {});
          });
        }
      }
    }
    if (!video || entries.length === 0) return;
    let activeEl = null;
    const syncActive = () => {
      const t = video.currentTime;
      let next = null;
      for (const item of entries) {
        if (t >= item.start - 0.05 && t < item.end) {
          next = item.el;
          break;
        }
      }
      if (next !== activeEl) {
        if (activeEl) activeEl.classList.remove("active");
        if (next) next.classList.add("active");
        activeEl = next;
      }
    };
    video.addEventListener("timeupdate", syncActive);
    video.addEventListener("seeked", syncActive);
  });
})();
</script>
"##;

/// Upgrade pre-existing `preview/index.html` files on the fly so their video stays
/// pinned at the top while scrolling scenes without forcing users to re-run `preview`.
fn enhance_legacy_preview_html(html: &str) -> Cow<'_, str> {
    if html.contains("class=\"player-dock\"") || html.contains("data-vsplit-sticky") {
        return Cow::Borrowed(html);
    }
    if let Some(pos) = html.find("</head>") {
        let mut out = String::with_capacity(html.len() + LEGACY_STICKY_PATCH.len());
        out.push_str(&html[..pos]);
        out.push_str(LEGACY_STICKY_PATCH);
        out.push_str(&html[pos..]);
        return Cow::Owned(out);
    }
    Cow::Borrowed(html)
}

pub async fn events(
    State(state): State<AppState>,
    AxumPath(token): AxumPath<String>,
) -> Result<Sse<impl Stream<Item = Result<Event, Infallible>>>, StatusCode> {
    verify_path_token(&token, &state.token)?;
    Ok(state.broker.stream())
}

pub async fn serve_preview(
    State(state): State<AppState>,
    AxumPath((token, slug, rel_path)): AxumPath<(String, String, String)>,
    req: Request,
) -> Response {
    if verify_path_token(&token, &state.token).is_err() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(root) = state.working_root() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if require_indexed_slug(&root, &slug).is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    if rel_path.contains("..") || rel_path.starts_with('/') || rel_path.starts_with('\\') {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let base = workspace_dir(&root, &slug).join("preview");
    let Ok(canon_base) = base.canonicalize() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let target = base.join(&rel_path);
    let Ok(canon_target) = target.canonicalize() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if !canon_target.starts_with(&canon_base) || !canon_target.is_file() {
        return StatusCode::NOT_FOUND.into_response();
    }

    if rel_path == "index.html" {
        return match fs::read_to_string(&canon_target) {
            Ok(raw) => {
                let html = enhance_legacy_preview_html(&raw).into_owned();
                let mut res = Html(html).into_response();
                res.headers_mut()
                    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
                res
            }
            Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
        };
    }

    match ServeFile::new(canon_target).oneshot(req).await {
        Ok(res) => res.into_response(),
        Err(err) => {
            tracing::debug!(
                path = %redact_token_in_path(&rel_path, &state.token),
                error = %err,
                "preview range response interrupted"
            );
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    }
}

pub async fn serve_thumb(
    State(state): State<AppState>,
    AxumPath((token, slug, name)): AxumPath<(String, String, String)>,
    req: Request,
) -> Response {
    if verify_path_token(&token, &state.token).is_err() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    if name.contains('/') || name.contains('\\') || name.contains("..") {
        return StatusCode::BAD_REQUEST.into_response();
    }
    if validate_slug(&slug).is_err() {
        return StatusCode::BAD_REQUEST.into_response();
    }
    let Some(root) = state.working_root() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    if require_indexed_slug(&root, &slug).is_err() {
        return StatusCode::NOT_FOUND.into_response();
    }
    let img = workspace_dir(&root, &slug)
        .join("preview")
        .join("images")
        .join(&name);
    if !img.is_file() {
        return StatusCode::NOT_FOUND.into_response();
    }
    match ServeFile::new(img).oneshot(req).await {
        Ok(res) => res.into_response(),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enhances_legacy_preview_html_and_leaves_modern_untouched() {
        let legacy =
            "<!doctype html><html><head><title>x</title></head><body><video></video></body></html>";
        let upgraded = enhance_legacy_preview_html(legacy);
        assert!(upgraded.contains("data-vsplit-sticky"));
        assert!(upgraded.contains("position: sticky"));

        let modern = "<!doctype html><html><head></head><body><div class=\"player-dock\"></div></body></html>";
        let unchanged = enhance_legacy_preview_html(modern);
        assert_eq!(unchanged.as_ref(), modern);
    }
}
