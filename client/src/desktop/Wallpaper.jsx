/**
 * Desktop wallpaper — the person's choice (Settings → Appearance):
 *   a built-in preset (desktop/wallpapers.js; "Waves" adds the
 *   ribbons SVG on top), or a picture they uploaded (cover, centred).
 * Fixed behind everything (z-index -1); the glass windows blur it. A soft
 * cross-fade when it changes. Signed out → always the default waves.
 */
import { WALLPAPERS, wallpaperById, imageUrl } from './wallpapers.js';
import styles from './Wallpaper.module.css';

export default function Wallpaper({ background }) {
  const preset = background?.kind === 'preset' ? wallpaperById(background.id) : background?.kind === 'image' ? null : WALLPAPERS[0];
  const style = preset ? { background: preset.css } : { background: `#0b0d24 url("${imageUrl(background.file)}") center / cover no-repeat` };

  return (
    <div className={styles.wallpaper} style={style} aria-hidden="true" key={preset ? preset.id : background.file}>
      {preset?.waves && (
        <svg className={styles.ribbons} viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice">
          <defs>
            <linearGradient id="wp-a" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#6366f1" stopOpacity="0.95" />
              <stop offset="0.55" stopColor="#4338ca" stopOpacity="0.85" />
              <stop offset="1" stopColor="#1e3a8a" stopOpacity="0.2" />
            </linearGradient>
            <linearGradient id="wp-b" x1="1" y1="0" x2="0" y2="1">
              <stop offset="0" stopColor="#22d3ee" stopOpacity="0.55" />
              <stop offset="0.6" stopColor="#3b82f6" stopOpacity="0.35" />
              <stop offset="1" stopColor="#1e1b4b" stopOpacity="0" />
            </linearGradient>
            <linearGradient id="wp-c" x1="0" y1="1" x2="1" y2="0">
              <stop offset="0" stopColor="#1e3a8a" stopOpacity="0.9" />
              <stop offset="1" stopColor="#818cf8" stopOpacity="0.5" />
            </linearGradient>
            <filter id="wp-soft" x="-10%" y="-10%" width="120%" height="120%">
              <feGaussianBlur stdDeviation="18" />
            </filter>
          </defs>
          <path filter="url(#wp-soft)" fill="url(#wp-c)" d="M-100 760 C 260 560, 520 980, 900 760 S 1500 420, 1750 640 L 1750 1100 L -100 1100 Z" />
          <path fill="url(#wp-a)" d="M-60 520 C 220 260, 560 300, 760 470 S 1180 860, 1460 600 S 1700 300, 1720 180 L 1720 380 C 1620 620, 1380 960, 1060 900 S 600 560, 380 600 S 40 760, -60 820 Z" />
          <path fill="url(#wp-b)" d="M200 -40 C 420 160, 700 120, 880 300 S 1080 640, 1360 520 S 1640 260, 1700 60 L 1700 -40 Z" />
          <path filter="url(#wp-soft)" fill="#22d3ee" fillOpacity="0.18" d="M980 380 C 1100 300, 1260 330, 1300 420 S 1180 560, 1060 520 S 900 450, 980 380 Z" />
        </svg>
      )}
    </div>
  );
}
