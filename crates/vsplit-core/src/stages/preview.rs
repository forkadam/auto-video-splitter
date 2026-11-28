use std::collections::BTreeMap;
use std::fs;
use std::path::Path;

use minijinja::{context, AutoEscape, Environment};
use serde::Serialize;
use serde_json::json;

use crate::atomic::atomic_write_text;
use crate::keyframes::{load_keyframes, snap_preceding};
use crate::manifest::load_manifest;
use crate::process::run_command;
use crate::schemas::cuts::format_tc;
use crate::schemas::scenes::ScenesJson;

use super::{StageContext, StageExecError, StageResult};

const PREVIEW_TEMPLATE: &str = include_str!("../../templates/preview_index.html.j2");
const PROXY_NAME: &str = "source-proxy.mp4";

#[derive(Serialize)]
struct SceneTemplateRow {
    id: usize,
    id_padded: String,
    start_tc: String,
    end_tc: String,
    start_seconds: f64,
    actual_start_tc: String,
    actual_start_seconds: f64,
    end_seconds: f64,
    drift_seconds: f64,
    drift_str: String,
    duration: f64,
    duration_str: String,
    images: Vec<String>,
}

fn format_duration_label(duration: Option<f64>) -> Option<String> {
    let dur = duration?;
    let total = dur.round().max(0.0) as u64;
    let hours = total / 3600;
    let rem = total % 3600;
    let minutes = rem / 60;
    let secs = rem % 60;
    if hours > 0 {
        Some(format!("{hours}:{minutes:02}:{secs:02}"))
    } else {
        Some(format!("{minutes}:{secs:02}"))
    }
}

pub async fn run(ctx: &mut StageContext<'_>) -> Result<StageResult, StageExecError> {
    let outdir = ctx.workspace_dir.join("preview");
    let imgs = outdir.join("images");
    fs::create_dir_all(&imgs)?;

    let ffmpeg = ctx.toolchain.ffmpeg_path()?;
    let src = ctx.source_path.to_string_lossy().into_owned();

    let scenes_raw = fs::read_to_string(ctx.workspace_dir.join("detect").join("scenes.json"))?;
    let scenes_data: ScenesJson = serde_json::from_str(&scenes_raw)?;

    let n = ctx.config.preview.images_per_scene.max(1);
    let w = ctx.config.preview.image_width;
    let q = ctx.config.preview.image_quality;
    let qv = (31i64 - ((q as f64 / 100.0) * 29.0) as i64).clamp(2, 31);
    let qv_str = qv.to_string();
    let vf_thumb = format!("scale={w}:-1,format=yuvj420p");

    let keyframes = load_keyframes(&ctx.workspace_dir.join("probe").join("keyframes.csv"))?;

    let mut scenes_for_template = Vec::with_capacity(scenes_data.scenes.len());
    for scene in &scenes_data.scenes {
        let duration = scene.end_time - scene.start_time;
        let safe_end = scene.end_time - (0.1f64).min(duration * 0.05);
        let n_eff = if duration < 1.0 { 1 } else { n };
        let sample_ts: Vec<f64> = if n_eff > 1 {
            (0..n_eff)
                .map(|i| {
                    let frac = i as f64 / (n_eff - 1) as f64;
                    (scene.start_time + duration * frac).min(safe_end)
                })
                .collect()
        } else {
            vec![scene.start_time + duration / 2.0]
        };

        let mut img_names = Vec::new();
        for (k, t) in sample_ts.iter().enumerate() {
            if ctx.cancel.is_cancelled() {
                return Err(StageExecError::Cancelled);
            }
            let name = format!("scene-{:03}-{:02}.jpg", scene.id, k + 1);
            let out_path = imgs.join(&name);
            let out_str = out_path.to_string_lossy().into_owned();
            let ss_str = format!("{t:.3}");
            run_command(
                ffmpeg,
                &[
                    "-y",
                    "-loglevel",
                    "error",
                    "-ss",
                    &ss_str,
                    "-i",
                    &src,
                    "-frames:v",
                    "1",
                    "-vf",
                    &vf_thumb,
                    "-q:v",
                    &qv_str,
                    &out_str,
                ],
                Some(&ctx.cancel),
            )
            .await?;

            if out_path.metadata().map(|m| m.len() > 0).unwrap_or(false) {
                img_names.push(name);
            }
        }

        let actual_start = snap_preceding(scene.start_time, &keyframes);
        let drift = scene.start_time - actual_start;
        scenes_for_template.push(SceneTemplateRow {
            id: scene.id,
            id_padded: format!("{:03}", scene.id),
            start_tc: format_tc(scene.start_time),
            end_tc: format_tc(scene.end_time),
            start_seconds: scene.start_time,
            actual_start_tc: format_tc(actual_start),
            actual_start_seconds: actual_start,
            end_seconds: scene.end_time,
            drift_seconds: drift,
            drift_str: format!("{drift:.2}"),
            duration,
            duration_str: format!("{duration:.2}"),
            images: img_names,
        });
    }

    let proxy_height = ctx.config.preview.proxy_height.unwrap_or(0);
    let mut has_proxy = false;
    if proxy_height > 0 {
        if ctx.cancel.is_cancelled() {
            return Err(StageExecError::Cancelled);
        }
        let proxy_path = outdir.join(PROXY_NAME);
        let proxy_str = proxy_path.to_string_lossy().into_owned();
        let vf_proxy = format!("scale=-2:{proxy_height},format=yuv420p");
        ctx.logger.info(&format!(
            "preview: generating H.264 proxy ({proxy_height}p) -> {PROXY_NAME}"
        ));
        run_command(
            ffmpeg,
            &[
                "-y",
                "-loglevel",
                "error",
                "-i",
                &src,
                "-vf",
                &vf_proxy,
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-crf",
                "28",
                "-c:a",
                "aac",
                "-b:a",
                "96k",
                "-movflags",
                "+faststart",
                &proxy_str,
            ],
            Some(&ctx.cancel),
        )
        .await?;
        has_proxy = true;
    }

    let rendered = render_preview_html(
        &ctx.manifest.id,
        &ctx.manifest.source.relative_path,
        &scenes_for_template,
        has_proxy,
        ctx.manifest.metadata.duration_seconds,
    )?;

    atomic_write_text(&outdir.join("index.html"), &rendered)?;

    let images_generated: usize = scenes_for_template.iter().map(|s| s.images.len()).sum();
    let mut artifacts = BTreeMap::new();
    artifacts.insert("images_generated".to_string(), json!(images_generated));
    artifacts.insert("proxy_generated".to_string(), json!(has_proxy));
    Ok(StageResult::done(artifacts))
}

fn render_preview_html(
    slug: &str,
    source_rel: &str,
    scenes: &[SceneTemplateRow],
    has_proxy: bool,
    duration_seconds: Option<f64>,
) -> Result<String, StageExecError> {
    let duration_label = format_duration_label(duration_seconds);

    let mut env = Environment::new();
    env.set_auto_escape_callback(|_| AutoEscape::Html);
    env.add_template("preview_index.html.j2", PREVIEW_TEMPLATE)
        .map_err(|e| StageExecError::Message(format!("template compile error: {e}")))?;
    let tmpl = env
        .get_template("preview_index.html.j2")
        .map_err(|e| StageExecError::Message(format!("template load error: {e}")))?;
    tmpl.render(context! {
        slug => slug,
        source_rel => source_rel,
        scenes => scenes,
        has_proxy => has_proxy,
        proxy_name => PROXY_NAME,
        duration_label => duration_label,
        duration_seconds => duration_seconds,
    })
    .map_err(|e| StageExecError::Message(format!("template render error: {e}")))
}

/// Re-render `preview/index.html` using the current embedded template and the workspace's
/// persisted `manifest.json`, `detect/scenes.json`, `probe/keyframes.csv`, and thumbnails.
/// This keeps previously generated workspaces up-to-date without re-running `preview`.
pub fn render_preview_html_from_workspace(ws_dir: &Path) -> Result<String, StageExecError> {
    let manifest = load_manifest(ws_dir)
        .map_err(|e| StageExecError::Message(format!("failed to load manifest: {e}")))?;
    let scenes_raw = fs::read_to_string(ws_dir.join("detect").join("scenes.json"))?;
    let scenes_data: ScenesJson = serde_json::from_str(&scenes_raw)?;
    let keyframes = load_keyframes(&ws_dir.join("probe").join("keyframes.csv"))?;

    let preview_dir = ws_dir.join("preview");
    let imgs_dir = preview_dir.join("images");
    let mut all_images: Vec<String> = fs::read_dir(&imgs_dir)
        .ok()
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    all_images.sort();

    let mut scenes_for_template = Vec::with_capacity(scenes_data.scenes.len());
    for scene in &scenes_data.scenes {
        let duration = scene.end_time - scene.start_time;
        let actual_start = snap_preceding(scene.start_time, &keyframes);
        let drift = scene.start_time - actual_start;
        let prefix = format!("scene-{:03}-", scene.id);
        let images: Vec<String> = all_images
            .iter()
            .filter(|name| name.starts_with(&prefix))
            .cloned()
            .collect();
        scenes_for_template.push(SceneTemplateRow {
            id: scene.id,
            id_padded: format!("{:03}", scene.id),
            start_tc: format_tc(scene.start_time),
            end_tc: format_tc(scene.end_time),
            start_seconds: scene.start_time,
            actual_start_tc: format_tc(actual_start),
            actual_start_seconds: actual_start,
            end_seconds: scene.end_time,
            drift_seconds: drift,
            drift_str: format!("{drift:.2}"),
            duration,
            duration_str: format!("{duration:.2}"),
            images,
        });
    }

    let has_proxy = preview_dir.join(PROXY_NAME).is_file();
    render_preview_html(
        &manifest.id,
        &manifest.source.relative_path,
        &scenes_for_template,
        has_proxy,
        manifest.metadata.duration_seconds,
    )
}
