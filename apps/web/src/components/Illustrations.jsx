/* eslint-disable react-refresh/only-export-components */
/* Hand-drawn style line illustrations for the board cards and the
   premium card. Colours come from --il-* tokens so they follow the
   accent colour and flip for dark mode. */

const S = { stroke: 'var(--il-ink)', strokeWidth: 2.4, strokeLinecap: 'round', strokeLinejoin: 'round' }
const paper = 'var(--il-paper)'
const accent = 'var(--il-accent)'
const ink = 'var(--il-ink)'

function Planner() {
  return (
    <>
      <rect x="46" y="18" width="82" height="88" rx="8" fill={paper} {...S} transform="rotate(7 87 62)" />
      <rect x="30" y="24" width="84" height="92" rx="8" fill={paper} {...S} />
      <path d="M30 34a10 10 0 0 1 10-10h64a10 10 0 0 1 10 10v8H30v-8Z" fill={accent} {...S} />
      {[42, 56, 70, 84, 98].map((x) => (
        <path key={x} d={`M${x} 31c0-11 9-11 9 0`} fill="none" {...S} />
      ))}
      <rect x="40" y="52" width="15" height="15" rx="3.5" fill={accent} {...S} />
      <path d="m43.5 59.5 3 3 5-6" fill="none" {...S} stroke={paper} strokeWidth="2" />
      <rect x="40" y="74" width="15" height="15" rx="3.5" fill={paper} {...S} />
      <rect x="40" y="96" width="15" height="12" rx="3.5" fill={ink} {...S} />
      <rect className="il-dash" x="63" y="53" width="40" height="34" rx="5" fill="none" {...S} strokeDasharray="5 5" />
      <path d="M64 98h30M64 106h18" fill="none" {...S} />
      <g className="il-cursor">
        <path d="m91 73 23 9.5-9.5 3 6.5 10.5-5.2 3.2-6.4-10.6-7.4 6.4Z" fill={paper} {...S} />
      </g>
      <path className="il-twinkle" d="M128 36v8m-4-4h8" fill="none" {...S} />
    </>
  )
}

function HangingCards() {
  return (
    <>
      <path d="M4 32Q80 12 158 6" fill="none" {...S} />
      <g className="il-swing" style={{ transformOrigin: '36px 25px', '--sw': '-1' }}>
        <rect x="16" y="30" width="40" height="54" rx="6" fill={paper} {...S} transform="rotate(-10 36 57)" />
        <circle cx="30" cy="48" r="6.5" fill={accent} {...S} />
        <path d="M24 64l22-4M25 72l16-3" fill="none" {...S} />
        <rect x="31" y="20" width="8" height="13" rx="2" fill={ink} />
      </g>
      <g className="il-swing" style={{ transformOrigin: '84px 17px', '--sw': '1', animationDelay: '-1.2s' }}>
        <rect x="62" y="24" width="44" height="58" rx="6" fill={accent} {...S} transform="rotate(8 84 53)" />
        <path d="M71 42l22 3M70 52l24 3M69 62l14 2" fill="none" {...S} stroke={paper} />
        <circle cx="90" cy="70" r="5" fill={paper} {...S} />
        <rect x="80" y="12" width="8" height="13" rx="2" fill={ink} />
      </g>
      <g className="il-swing" style={{ transformOrigin: '132px 10px', '--sw': '-1', animationDelay: '-2.1s' }}>
        <rect x="112" y="18" width="40" height="50" rx="6" fill={paper} {...S} transform="rotate(-6 132 43)" />
        <circle cx="132" cy="42" r="10" fill={accent} {...S} />
        <path d="m127 42 3.5 3.5 6.5-7" fill="none" {...S} stroke={paper} />
        <path d="M120 60h22" fill="none" {...S} />
        <rect x="128" y="5" width="8" height="13" rx="2" fill={ink} />
      </g>
    </>
  )
}

function Windows() {
  return (
    <>
      <path className="il-twinkle" d="M118 10h8M131 6v8m-4-4h8M142 6l7 7m0-7-7 7" fill="none" {...S} />
      <rect x="54" y="20" width="92" height="66" rx="9" fill={paper} {...S} />
      <path d="M54 34h92" fill="none" {...S} />
      <circle cx="64" cy="27" r="2" fill={ink} />
      <circle cx="71" cy="27" r="2" fill={ink} />
      <path d="M100 48h34M100 58h24" fill="none" {...S} />
      <g className="il-bob">
        <rect x="14" y="42" width="98" height="72" rx="9" fill={paper} {...S} />
        <path d="M14 51a9 9 0 0 1 9-9h80a9 9 0 0 1 9 9v6H14v-6Z" fill={accent} {...S} />
        <rect x="38" y="66" width="50" height="30" rx="5" fill={paper} {...S} />
        <path d="m39 68 24 17 24-17" fill="none" {...S} />
        <rect x="26" y="102" width="16" height="6" rx="3" fill={ink} />
        <rect x="46" y="102" width="16" height="6" rx="3" fill={ink} />
        <rect x="80" y="100" width="24" height="9" rx="4.5" fill={accent} {...S} />
      </g>
    </>
  )
}

function Rocket() {
  return (
    <>
      <path d="M18 104c22-4 40-18 52-38" fill="none" {...S} strokeDasharray="4 7" opacity=".55" />
      <circle cx="132" cy="96" r="12" fill={paper} {...S} />
      <circle cx="132" cy="96" r="4" fill={accent} {...S} />
      <path className="il-twinkle" d="M30 30v10m-5-5h10M138 26v8m-4-4h8" fill="none" {...S} />
      <g className="il-hover">
        <g transform="rotate(38 84 62)">
          <path className="il-flame" d="M74 96q10 30 20 0Z" fill="var(--amber)" {...S} />
          <path d="M84 12c17 15 20 44 15 74H69c-5-30-2-59 15-74Z" fill={paper} {...S} />
          <path d="M84 12c7 6 11 13 13 22H71c2-9 6-16 13-22Z" fill={accent} {...S} />
          <circle cx="84" cy="52" r="9" fill={accent} {...S} />
          <path d="M69 70 54 94l17-6M99 70l15 24-17-6" fill={accent} {...S} />
          <rect x="72" y="86" width="24" height="7" rx="2" fill={ink} />
        </g>
      </g>
    </>
  )
}

function Gift() {
  return (
    <>
      <g className="il-twinkle">
        <path d="M30 34v10m-5-5h10M128 22v8m-4-4h8M140 70l6 6m0-6-6 6" fill="none" {...S} stroke="#fff" />
      </g>
      <path d="M48 28l-6-8M60 20l-2-9M104 22l5-8M116 32l8-5" fill="none" {...S} stroke="#fff" />
      <rect x="20" y="58" width="8" height="5" rx="1.5" fill="#fff" transform="rotate(-24 24 60)" />
      <rect x="132" y="48" width="8" height="5" rx="1.5" fill="var(--amber)" transform="rotate(28 136 50)" />
      <circle cx="40" cy="78" r="3" fill="#fff" />
      <circle cx="122" cy="92" r="3" fill="var(--amber)" />
      <ellipse cx="80" cy="122" rx="38" ry="5" fill="#000" opacity=".12" />
      <rect x="50" y="68" width="60" height="48" rx="5" fill="#141836" {...S} stroke={ink} />
      <rect x="74" y="68" width="12" height="48" fill="#fff" {...S} stroke={ink} />
      <g className="il-lid">
        <rect x="44" y="52" width="72" height="18" rx="4" fill="#141836" {...S} stroke={ink} />
        <rect x="74" y="52" width="12" height="18" fill="#fff" {...S} stroke={ink} />
        <path d="M80 52c-14-20-30-8-18 0Zm0 0c14-20 30-8 18 0Z" fill="#fff" {...S} stroke={ink} />
      </g>
    </>
  )
}

const ART = { planner: Planner, cards: HangingCards, windows: Windows, rocket: Rocket, gift: Gift }
export const ART_KEYS = ['planner', 'cards', 'windows', 'rocket']

export default function Illustration({ name, className }) {
  const Art = ART[name] ?? Planner
  return (
    <svg className={`il il-${name} ${className ?? ''}`} viewBox="0 0 160 130" aria-hidden="true">
      <Art />
    </svg>
  )
}
