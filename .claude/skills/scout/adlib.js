#!/usr/bin/env node
// Scout's Ads Library viewer.
//
// Opens individual public Meta Ad Library ads (one at a time, politely) and saves
// what a person would see: the ad copy, start date, CTA, platforms, the creative
// image or video, and for videos a few still frames so the hook can be read.
//
// Usage:
//   node adlib.js <out_dir> <ad_id> [<ad_id> ...]
//
// Writes <out_dir>/<ad_id>/ad.json plus image.jpg or video.mp4 and frame-*.jpg.
// Prints one JSON summary line per ad. Hard cap: 30 ads per run.
// Ad IDs come from the ads_library_search tool; this script never crawls lists.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const MAX_ADS = 30;
const PAUSE_MS = 3000;

function startedFrom(text) {
  const m = text.match(/Started running on ([A-Z][a-z]{2} \d{1,2}, \d{4})/);
  if (!m) return null;
  const d = new Date(m[1] + ' 12:00:00 UTC');
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}

function adBlock(text, id) {
  const i = text.indexOf('Library ID: ' + id);
  if (i < 0) return '';
  const end = text.indexOf('\nClose', i);
  return text.slice(i, end > i ? end : i + 4000).trim();
}

async function download(request, url, file) {
  const res = await request.get(url, { timeout: 60000 });
  if (!res.ok()) throw new Error('HTTP ' + res.status());
  fs.writeFileSync(file, await res.body());
}

function frames(video, dir) {
  try {
    const dur = parseFloat(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', video]).toString()) || 0;
    const marks = [0.5, 1.5, 3, dur * 0.5, Math.max(dur - 1.5, 0)].filter((t, i, a) => t < dur && a.indexOf(t) === i);
    return marks.map((t, i) => {
      const out = path.join(dir, `frame-${i + 1}-${t.toFixed(1)}s.jpg`);
      execFileSync('ffmpeg', ['-v', 'error', '-y', '-ss', String(t), '-i', video, '-frames:v', '1', '-vf', 'scale=540:-2', out]);
      return out;
    });
  } catch (e) {
    return [];
  }
}

(async () => {
  const [outDir, ...ids] = process.argv.slice(2);
  if (!outDir || !ids.length) {
    console.error('Usage: node adlib.js <out_dir> <ad_id> [<ad_id> ...]');
    process.exit(2);
  }
  const todo = ids.filter((x) => /^\d+$/.test(x)).slice(0, MAX_ADS);
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 1600 }, locale: 'en-CA' });

  for (const id of todo) {
    const dir = path.join(outDir, id);
    fs.mkdirSync(dir, { recursive: true });
    const result = { id, url: 'https://www.facebook.com/ads/library/?id=' + id, ok: false };
    try {
      await page.goto(result.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(8000);
      const text = await page.evaluate(() => document.body.innerText);
      const block = adBlock(text, id);
      // The ad opens in a "Link to ad" dialog over an unrelated ad list; read media only from the dialog.
      const media = await page.evaluate(() => {
        const root = [...document.querySelectorAll('[role="dialog"]')].pop() || document;
        return {
          scoped: root !== document,
          imgs: [...root.querySelectorAll('img')].filter((i) => /fbcdn|scontent/.test(i.src) && i.naturalWidth >= 300).map((i) => i.src),
          vids: [...root.querySelectorAll('video')].map((v) => v.currentSrc || v.src).filter(Boolean),
          posters: [...root.querySelectorAll('video')].map((v) => v.poster).filter(Boolean),
        };
      });
      result.media_scoped_to_dialog = media.scoped;
      result.ok = !!block;
      result.active = /\nActive\n/.test('\n' + text.slice(Math.max(0, text.indexOf('Library ID: ' + id) - 40)));
      result.started = startedFrom(block);
      result.days_running = result.started ? Math.floor((Date.now() - Date.parse(result.started)) / 86400000) : null;
      result.multiple_versions = /multiple versions|ads use this creative/i.test(block);
      result.video_length = (block.match(/0:00 \/ (\d+:\d{2})/) || [])[1] || null;
      result.text = block;
      result.files = [];
      if (media.vids.length) {
        const v = path.join(dir, 'video.mp4');
        await download(page.context().request, media.vids[0], v);
        result.files.push(v, ...frames(v, dir));
        result.format_hint = 'video';
      } else if (media.imgs.length) {
        const imgs = media.imgs.slice(0, 5);
        for (let k = 0; k < imgs.length; k++) {
          const f = path.join(dir, `image-${k + 1}.jpg`);
          await download(page.context().request, imgs[k], f);
          result.files.push(f);
        }
        result.format_hint = imgs.length > 1 ? 'image (several: carousel or versions)' : 'image';
      }
      await page.screenshot({ path: path.join(dir, 'page.png') });
    } catch (e) {
      result.error = String(e.message || e).slice(0, 200);
    }
    fs.writeFileSync(path.join(dir, 'ad.json'), JSON.stringify(result, null, 2));
    const { text, ...summary } = result;
    console.log(JSON.stringify(summary));
    await page.waitForTimeout(PAUSE_MS);
  }
  await browser.close();
})();
