/**
 * =============================================================================
 * components/GlassSelect.jsx — A native drop-down in a Glassparency capsule
 * =============================================================================
 * Glassparency has no select control, and a native <select> is worth keeping
 * (phone pickers, keyboard, screen readers). The glass can't go ON the
 * <select> itself: live glass draws on the element's ::before, and form
 * controls like <select> have no pseudo-elements. So the glass (the
 * "textField" group, same capsule as GlassTextField) sits on a wrapper, the
 * select fills it with a transparent background, and an SVG chevron replaces
 * the browser's arrow.
 *
 *   <GlassSelect className={…} value={v} onChange={…} aria-label="…">
 *     <option …/>
 *   </GlassSelect>
 * className goes on the capsule; every other prop goes to the <select>.
 * =============================================================================
 */
import { useRef } from 'react';
import { useGlass } from 'glassparency';

export default function GlassSelect({ className = '', children, ...selectProps }) {
  const ref = useRef(null);
  useGlass(ref, 'textField');
  return (
    <span ref={ref} className={`glass-select ${className}`.trim()}>
      <select {...selectProps}>{children}</select>
      <svg className="glass-select-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        <path d="M6 9l6 6 6-6" />
      </svg>
    </span>
  );
}
