/**
 * Placeholder for apps that arrive in a later phase: says what the window
 * will do, so the IT team can see the plan right on the desktop.
 */
import styles from './Placeholder.module.css';

export default function Placeholder({ phase, title, points }) {
  return (
    <div className={styles.wrap}>
      <span className={styles.badge}>Coming in Phase {phase}</span>
      <h2 className={styles.title}>{title}</h2>
      <ul className={styles.list}>
        {points.map((p) => (
          <li key={p}>{p}</li>
        ))}
      </ul>
    </div>
  );
}
