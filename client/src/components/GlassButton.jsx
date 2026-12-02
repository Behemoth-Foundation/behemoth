/**
 * =============================================================================
 * components/GlassButton.jsx — Every button in Behemoth, in Liquid Glass
 * =============================================================================
 *   <GlassButton onClick={save}>Save</GlassButton>                 primary
 *   <GlassButton variant="ghost">Cancel</GlassButton>
 *   <GlassButton variant="small"><Icon name="eye" /> Reveal</GlassButton>
 *   <GlassButton variant="icon" aria-label="Show"><Icon name="eye" /></GlassButton>
 *
 * Each variant is a Glassparency preset group (the glass replaces the
 * button's background; hover / pressed looks come from the group):
 *   primary → buttonPrimary   ghost → buttonGhost   secret/neutral → button
 *   danger  → buttonDanger    small → button        icon → iconButton
 *   link    → buttonGhost (text-style action, e.g. "Use a different account")
 * The CSS classes stay too: they're the look wherever the glass can't run.
 * =============================================================================
 */

import { forwardRef } from 'react';
import { Glass } from 'glassparency';

const VARIANTS = {
  primary: { group: 'buttonPrimary', className: 'btn' },
  ghost: { group: 'buttonGhost', className: 'btn btn-ghost' },
  neutral: { group: 'button', className: 'btn btn-ghost' },
  danger: { group: 'buttonDanger', className: 'btn btn-danger' },
  small: { group: 'button', className: 'btn-small' },
  icon: { group: 'iconButton', className: 'btn-icon' },
  link: { group: 'buttonGhost', className: 'btn-link' },
};

const GlassButton = forwardRef(function GlassButton({ variant = 'primary', className = '', type = 'button', ...rest }, ref) {
  const v = VARIANTS[variant] || VARIANTS.primary;
  return <Glass as="button" ref={ref} type={type} group={v.group} className={`${v.className} ${className}`.trim()} {...rest} />;
});

export default GlassButton;
