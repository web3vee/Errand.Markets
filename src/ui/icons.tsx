import type { SVGProps } from 'react';

const base = { width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;

export const IconCheck = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><path d="M3.5 8.5l3 3 6-7" /></svg>);
/** Points "forward" — mirrored automatically in RTL. */
export const IconArrow = ({ className = '', ...p }: SVGProps<SVGSVGElement>) => (
  <svg {...base} className={`rtl:-scale-x-100 ${className}`} {...p}><path d="M3 8h10M9 4l4 4-4 4" /></svg>
);
export const IconChevron = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><path d="M4 6l4 4 4-4" /></svg>);
export const IconMenu = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><path d="M2.5 5h11M2.5 11h11" /></svg>);
export const IconDot = (p: SVGProps<SVGSVGElement>) => (<svg width="8" height="8" viewBox="0 0 8 8" aria-hidden {...p}><circle cx="4" cy="4" r="4" fill="currentColor" /></svg>);
export const IconPencil = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><path d="M10.5 2.5l3 3-8 8H2.5v-3l8-8zM9 4l3 3" /></svg>);
export const IconUserCheck = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><circle cx="6" cy="5" r="2.5" /><path d="M1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M10.5 7l1.5 1.5 3-3" /></svg>);
export const IconLock = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><rect x="3" y="7" width="10" height="7" rx="1.5" /><path d="M5.5 7V5a2.5 2.5 0 015 0v2" /></svg>);
export const IconChat = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><path d="M2.5 3.5h11v7.5h-6l-3 2.5V11h-2z" /></svg>);
export const IconCheckCircle = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><circle cx="8" cy="8" r="6" /><path d="M5.5 8.2l1.8 1.8 3.2-3.7" /></svg>);
export const IconPin = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><path d="M8 14s4.5-4.2 4.5-7.5a4.5 4.5 0 00-9 0C3.5 9.8 8 14 8 14z" /><circle cx="8" cy="6.5" r="1.5" /></svg>);
export const IconCamera = (p: SVGProps<SVGSVGElement>) => (<svg {...base} {...p}><path d="M2 5.5h3l1-1.5h4l1 1.5h3v7.5H2z" /><circle cx="8" cy="9" r="2.2" /></svg>);
