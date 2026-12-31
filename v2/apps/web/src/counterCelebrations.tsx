import { useId, type CSSProperties } from 'react';
import './counterCelebrations.css';

export const celebrationStyles = ['pulse', 'sparkle', 'coins', 'balloons', 'fireworks', 'trophy'] as const;
export type CelebrationStyle = typeof celebrationStyles[number];
export type CelebrationChoice = 'rotate' | CelebrationStyle;
export const celebrationNames: Record<CelebrationChoice, string> = {
  rotate: 'Rotate', pulse: 'Golden Pulse', sparkle: 'Sparkle', coins: 'Gold Coins',
  balloons: 'Balloons', fireworks: 'Fireworks', trophy: 'Gold Trophy',
};

const star = 'M0-12 3-4 11-4 5 2 7 10 0 6-7 10-5 2-11-4-3-4Z';
const gleam = 'M0-12Q1-1 12 0Q1 1 0 12Q-1 1-12 0Q-1-1 0-12Z';
const at = (x: number, y: number, size: number, i = 0): CSSProperties => ({
  '--x': x + '%', '--y': y + '%', '--size': size, '--i': i,
} as CSSProperties);

function Coin({ style }: { style: CSSProperties }) {
  const id = useId();
  return <svg className="ctArt ctCoin" style={style} viewBox="0 0 72 72" fill="none">
    <defs><linearGradient id={id} x1="0" y1="0" x2=".82" y2="1" gradientUnits="objectBoundingBox">
      <stop stopColor="#fff6b8"/><stop offset=".32" stopColor="#fcd66a"/><stop offset=".7" stopColor="#dc922a"/><stop offset="1" stopColor="#ffd473"/>
    </linearGradient></defs>
    <circle cx="37" cy="39" r="30" fill="#a85615" stroke="#ffba55" strokeWidth="2"/>
    <circle cx="34" cy="34" r="29" fill={'url(#' + id + ')'} stroke="#ffecaa" strokeWidth="2"/>
    <circle cx="34" cy="34" r="23" stroke="#a45c1c" strokeWidth="2"/>
    <circle cx="34" cy="34" r="19.5" stroke="#fff1a8" strokeWidth="1.2" strokeDasharray="1.4 2.7"/>
    <path d={star} transform="translate(34 35) scale(1.18)" fill="#a3581b"/>
    <path d={star} transform="translate(34 33) scale(1.06)" fill="#ffe59a"/>
    <path d="M12 30A23 23 0 0 1 30 12M48 53L52 49" stroke="#fff9d8" strokeWidth="2" strokeLinecap="round"/>
  </svg>;
}

const coinPile = [
  [4,92,70],[97,95,78],[13,96,61],[88,93,59],[27,95,42],[74,95,47],[18,90,55],[82,88,56],
  [8,87,48],[92,87,53],[2,98,44],[98,98,52],[22,97,44],[75,98,61],[14,94,78],[87,97,81],
  [32,97,45],[67,97,48],[24,92,51],[77,92,45],[10,98,56],[93,98,63],
];
function Coins() {
  return <><div className="ctCoinFloor"/>{coinPile.map(([x,y,size], i) => <Coin key={i} style={{
    ...at(x,y,size,i), '--tilt': (i * 31 % 89 - 44) + 'deg', '--drift': (i * 13 % 32 - 16) + 'vw', '--fall': (y + 14) + 'cqh', '--delay': (i % 9) * .095 + 's',
  } as CSSProperties}/>)}</>;
}

const balloonColors = [
  ['#ffd6e8','#f86d9b','#a32c66'],['#e6d2ff','#a085f5','#53459e'],['#d8fff4','#5ce2ba','#167b78'],
  ['#fff1ad','#ffc354','#bd6330'],['#d4f4ff','#61affb','#35559c'],['#ffded1','#ff907a','#b34c42'],
];
function Balloon({ style, tint }: { style: CSSProperties; tint: number }) {
  const id = useId();
  const [shine, color, shade] = balloonColors[tint % balloonColors.length];
  return <svg className="ctArt ctBalloon" style={style} viewBox="0 0 92 182" fill="none">
    <defs><radialGradient id={id} cx=".34" cy=".24" r=".75">
      <stop stopColor={shine}/><stop offset=".43" stopColor={color}/><stop offset="1" stopColor={shade}/>
    </radialGradient></defs>
    <path d="M46 107c18 14-11 20-2 35s23 15 13 30c-6 9-24 5-19-6 4-8 19-2 18 5" stroke={shine} strokeWidth="1.8" strokeLinecap="round"/>
    <path d="M45 100l-7 9q8 4 16 0l-7-9Z" fill={color} stroke={shine} strokeWidth="1.2"/>
    <path d="M46 102C27 102 5 75 5 49 5 22 21 4 46 4s41 18 41 45c0 26-22 53-41 53Z" fill={'url(#' + id + ')'} stroke={shine} strokeWidth="1.4"/>
    <path d="M15 48C15 31 24 20 32 17" stroke="white" strokeWidth="4.5" strokeLinecap="round" opacity=".6"/>
    <path d="M66 80q10-12 12-25" stroke={shine} strokeWidth="2.2" strokeLinecap="round" opacity=".45"/>
  </svg>;
}

const balloonFlight = [[5,25,132],[94,25,120],[16,13,89],[84,14,108],[8,61,107],[93,62,123],
  [2,76,81],[98,81,88],[20,37,74],[80,39,79],[11,43,72],[90,45,77]];
function Balloons() {
  return <>{balloonFlight.map(([x,y,size], i) => <Balloon key={i} tint={i} style={{
    ...at(x,y,size,i), '--tilt': (i * 33 % 27 - 13) + 'deg', '--drift': (x < 50 ? -14 : 14) + 'vw', '--delay': (i % 7) * .15 + 's',
  } as CSSProperties}/>)}</>;
}

const fireworksColors = [['#ffeb9b','#ff993c'],['#ffe3fb','#f675ce'],['#d8fffb','#63e4e9'],['#e9deff','#ae8aff']];
const fireworksPositions = [[12,28,330],[89,30,352],[24,15,206],[76,14,212],[8,66,222],[93,64,226]];
function Fireworks() {
  return <>{fireworksPositions.map(([x,y,size], i) => {
    const [light, color] = fireworksColors[i % fireworksColors.length];
    return <div key={i} className="ctArt ctFirework" style={{ ...at(x,y,size,i), '--delay': .38 + i * .27 + 's' } as CSSProperties}>
      <svg className="ctRocket" viewBox="-45 0 90 210" fill="none">
        <path d="M-27 205Q29 113 0 4" stroke={color} strokeWidth="3" strokeLinecap="round" pathLength="100"/>
        <path d="M-17 185Q22 119 1 9" stroke={light} strokeWidth="2" strokeDasharray="3 9"/>
        <path d={gleam} transform="translate(0 10) scale(.57)" fill={light}/>
      </svg>
      <svg className="ctBloom" viewBox="-150 -150 300 300" fill="none" style={{ color }}>
        <circle r="84" stroke={color} strokeWidth="1.2" strokeDasharray="1 10" opacity=".55"/>
        {Array.from({ length: 17 }, (_, ray) => <g key={ray} transform={'rotate(' + (ray * 360 / 17 + i * 13) + ')'}>
          <path d={'M1-17Q' + (12 + ray % 4) + ' -55 1 -' + (94 + ray % 5 * 6)} stroke={color} strokeWidth={ray % 3 === 0 ? 3.4 : 2.3} strokeLinecap="round"/>
          <path d="M3-26Q9-54 7-68M0-119l-2-6" stroke={light} strokeWidth="2" strokeLinecap="round"/>
          {ray % 3 === 0 && <path d={gleam} transform="translate(0 -137) scale(.61)" fill={light}/>}
          {ray % 2 === 0 && <path d="M-1-21Q-12-37-16-53" stroke={light} strokeWidth="1.8" opacity=".65"/>}
        </g>)}
        <path d={gleam} transform="scale(1.36)" fill={light}/>
      </svg>
    </div>;
  })}</>;
}

export function TrophyArtwork() {
  const id = useId();
  return <svg className="ctTrophyArt" viewBox="0 0 280 238" aria-hidden="true" fill="none">
    <defs>
      <linearGradient id={id + '-gold'}><stop stopColor="#a2591a"/><stop offset=".2" stopColor="#ffcc58"/><stop offset=".42" stopColor="#fff1a6"/><stop offset=".63" stopColor="#ecaa38"/><stop offset="1" stopColor="#9d4c15"/></linearGradient>
      <linearGradient id={id + '-rim'} x1="0" y1="0" x2="0" y2="1"><stop stopColor="#fff7c7"/><stop offset="1" stopColor="#e89d30"/></linearGradient>
    </defs>
    <ellipse cx="140" cy="220" rx="89" ry="9" fill="#d2842d" opacity=".24"/>
    <g fill="#eebd50" opacity=".9">
      {[false, true].map(mirror => <g key={+mirror} transform={mirror ? 'translate(280 0) scale(-1 1)' : undefined}>
        <path d="M90 196Q45 181 35 130" fill="none" stroke="#eebd50" strokeWidth="2"/>
        {[0,1,2,3,4].map(n => <g key={n} transform={'translate(' + (35 + n*n*2.6) + ' ' + (132 + n*14.6) + ') rotate(' + (n * 13 - 15) + ')'}>
          <path d="M2 12Q-17 9-12-9Q1-4 2 12M4 12Q0 1 11-8Q16 6 4 12"/>
        </g>)}
      </g>)}
    </g>
    <path d="M84 64H49Q32 64 38 85q8 36 53 40m105-61h35q17 0 11 21-8 36-53 40" stroke={'url(#' + id + '-rim)'} strokeWidth="11" strokeLinecap="round"/>
    <path d="M127 137h26v29q0 10 18 18h-62q18-8 18-18Z" fill={'url(#' + id + '-gold)'}/>
    <path d="M76 48h128v19c0 42-24 80-64 80S76 109 76 67Z" fill={'url(#' + id + '-gold)'} stroke="#ffdb76" strokeWidth="2.6"/>
    <path d="M91 57v16c0 24 12 46 27 56" stroke="#fff4bd" strokeWidth="5" opacity=".75" strokeLinecap="round"/>
    <path d="M72 50h136" stroke={'url(#' + id + '-rim)'} strokeWidth="9" strokeLinecap="round"/>
    <path d={star} transform="translate(141 93) scale(2.47)" fill="#965220"/>
    <path d={star} transform="translate(140 91) scale(2.22)" fill="#fff0a8"/>
    <path d="M103 184h74l15 30H88Z" fill="#512e26" stroke="#e6a244" strokeWidth="2"/>
    <path d="M118 193h44l5 13h-54Z" fill={'url(#' + id + '-rim)'}/>
    <path d="M85 216h110" stroke="#ffcc68" strokeWidth="6" strokeLinecap="round"/>
    <path d={gleam} transform="translate(204 41) scale(1.1)" fill="#fff4b5"/>
    <path d={gleam} transform="translate(62 22) scale(.8)" fill="#ffcb69"/>
    <path d={gleam} transform="translate(222 130) scale(.65)" fill="#ffcb69"/>
  </svg>;
}

const sparklePositions = [[5,22,66],[91,20,75],[18,16,48],[81,12,56],[9,53,44],[94,57,61],
  [20,40,30],[80,40,31],[4,73,53],[96,79,53],[18,84,38],[82,83,35],[29,10,44],[71,9,40],
  [11,88,40],[89,91,47],[40,9,23],[64,12,25]];
function Sparkle() {
  return <>{sparklePositions.map(([x,y,size],i) => <svg key={i} className="ctArt ctSparkle" style={at(x,y,size,i)} viewBox="-18 -18 36 36">
    <path d={i % 4 === 0 ? star : gleam} fill={i % 3 === 1 ? '#abffdf' : '#ffe19a'}/>
    <path d={gleam} transform="translate(13 12) scale(.36)" fill="#ffefbf"/>
  </svg>)}</>;
}

export function CelebrationScene({ style }: { style: CelebrationStyle }) {
  return <div className="ctCelebration" data-celebration={style} aria-hidden="true">
    {style === 'pulse' && <div className="ctPulseRings"><i/><i/><i/></div>}
    {style === 'sparkle' && <Sparkle/>}
    {style === 'coins' && <Coins/>}
    {style === 'balloons' && <Balloons/>}
    {style === 'fireworks' && <Fireworks/>}
    {style === 'trophy' && <div className="ctSpotlight"><i/><i/><i/></div>}
  </div>;
}

export function CelebrationSample({ choice }: { choice: CelebrationChoice }) {
  return <figure className="ctSceneSample" data-celebration-sample={choice}>
    <div className="ctSampleStrip" aria-hidden="true">
      {(choice === 'rotate' ? celebrationStyles : [choice]).map(style => <div key={style} className="ctSampleTile">
        <CelebrationScene style={style}/>
        {style === 'trophy' && <TrophyArtwork/>}
      </div>)}
    </div>
    <figcaption>Style sample · {choice === 'rotate' ? 'Cycles through all six styles' : celebrationNames[choice]}</figcaption>
  </figure>;
}
