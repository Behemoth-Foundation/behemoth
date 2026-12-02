#!/usr/bin/env node
/**
 * =============================================================================
 * scripts/tutorial/run.js — Record tutorial scenes into videos
 * =============================================================================
 *   node scripts/tutorial/run.js <scene-file> [<scene-file>…]
 * Each scene file (scripts/tutorial/scenes/*.js) → tutorial-out/<id>.mp4 +
 * <id>.srt. The scenes in one run share one browser (a sign-in carries over).
 * TUT_INSECURE=1 accepts a self-signed certificate (the demo server).
 * =============================================================================
 */
const path = require('node:path');
const fs = require('node:fs');
const { Recorder } = require('./recorder');

(async () => {
  const outDir = path.resolve(__dirname, '..', '..', 'tutorial-out');
  fs.mkdirSync(outDir, { recursive: true });
  const rec = new Recorder({ outDir, ignoreCertErrors: process.env.TUT_INSECURE === '1' });
  await rec.launch();
  let failed = false;
  try {
    for (const file of process.argv.slice(2)) {
      const scene = require(path.resolve(file));
      if (scene.before) await scene.before(rec); // set-up that isn't recorded
      const t0 = Date.now();
      await rec.startScene(scene.id);
      try {
        await scene.run(rec);
      } catch (err) {
        failed = true;
        console.error(`✖ ${scene.id}: ${err.message}`);
        await rec.shot(path.join(outDir, `${scene.id}-FAILED.png`)).catch(() => {});
      }
      const out = await rec.endScene(scene.id);
      console.log(`${failed ? '✖' : '✔'} ${scene.id}: ${out.seconds.toFixed(1)} s, ${out.captions} captions (${((Date.now() - t0) / 1000).toFixed(0)} s to record)`);
      if (failed) break;
    }
  } finally {
    if (rec.log.length) console.log(rec.log.slice(0, 20).join('\n'));
    await rec.close();
  }
  process.exit(failed ? 1 : 0);
})();
