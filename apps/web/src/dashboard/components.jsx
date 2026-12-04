import {useState, useRef, useLayoutEffect} from "react";
import {useInView} from "./hooks";
export const I = {
  spark: <svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2.4 14 9l6.6 2-6.6 2L12 19.6 10 13l-6.6-2L10 9l2-6.6Z" /></svg>,
  bell: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M18 16V10a6 6 0 1 0-12 0v6l-1.6 2.2h15.2L18 16Z" /><path d="M10 20.4a2.2 2.2 0 0 0 4 0" /></svg>,
  gear: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"><circle cx="12" cy="12" r="3.2" /><path d="M12 3v2.4M12 18.6V21M3 12h2.4M18.6 12H21M5.6 5.6l1.7 1.7M16.7 16.7l1.7 1.7M18.4 5.6l-1.7 1.7M7.3 16.7l-1.7 1.7" /></svg>,
  plus: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14" /></svg>,
  up: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M7 17 17 7M9 7h8v8" /></svg>,
  arrow: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M5 12h13M12 5l7 7-7 7" /></svg>,
  dots: <svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5.5" cy="12" r="1.7" /><circle cx="12" cy="12" r="1.7" /><circle cx="18.5" cy="12" r="1.7" /></svg>,
  down: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19h14" /></svg>,
  close: <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M7 7l10 10M17 7 7 17" /></svg>,
};

export function Needle({ value = 72, size = 190 }) {
  const [ref, inView] = useInView();
  const c = size / 2, R = size * 0.36, sweep = 220;
  const circ = Math.PI * 2 * R, arc = (sweep / 360) * circ;
  const angle = -sweep / 2 + (value / 100) * sweep;

  return (
    <div className="w2-needle" ref={ref} style={{ width: size }}>
      <svg viewBox={`0 0 ${size} ${size * 0.68}`}>
        <defs>
          <linearGradient id="w2Arc" x1="0" y1="1" x2="1" y2="0">
            <stop offset="0%" stopColor="var(--accent-200)" />
            <stop offset="100%" stopColor="var(--accent-500)" />
          </linearGradient>
        </defs>
        <circle className="w2-needle__t" cx={c} cy={c} r={R} strokeDasharray={`${arc} ${circ}`} transform={`rotate(${-90 - sweep / 2} ${c} ${c})`} />
        <circle className="w2-needle__f" cx={c} cy={c} r={R} strokeDasharray={`${arc} ${circ}`}
          strokeDashoffset={inView ? arc * (1 - value / 100) : arc} transform={`rotate(${-90 - sweep / 2} ${c} ${c})`} />
        <g className="w2-needle__h" data-in={inView} style={{ "--a": `${angle}deg`, transformOrigin: `${c}px ${c}px` }}>
          <path d={`M${c} ${c} L${c + 6} ${c - R + 14} L${c - 6} ${c - R + 14} Z`} />
          <circle cx={c} cy={c} r="7" />
        </g>
      </svg>
    </div>
  );
}

