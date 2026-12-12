// 最小構成のインライン SVG アイコン。絵文字はフォント依存で見た目が揺れるため、
// currentColor で周囲の文字色に追従する線画に置き換える(外部ライブラリは使わない)。

import type { ReactElement, ReactNode } from 'react';

function Svg({ children }: { children: ReactNode }): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

/** はさみ(切り取り)。 */
export function IconCut(): ReactElement {
  return (
    <Svg>
      <circle cx="4" cy="12" r="2" />
      <circle cx="12" cy="12" r="2" />
      <path d="M5.2 10.4 12.5 2M10.8 10.4 3.5 2" />
    </Svg>
  );
}

/** クリップボード(貼り付け)。 */
export function IconPaste(): ReactElement {
  return (
    <Svg>
      <rect x="3" y="3" width="10" height="11" rx="1.5" />
      <path d="M6 3V2h4v1M5.5 7.5h5M5.5 10.5h5" />
    </Svg>
  );
}

/** クリップボード + 戻る矢印(元の位置に貼り付け)。 */
export function IconPasteInPlace(): ReactElement {
  return (
    <Svg>
      <rect x="2.5" y="3" width="8" height="11" rx="1.5" />
      <path d="M5 3V2h3v1M13.5 7.5a3 3 0 1 0-.9 2.1M13.5 4.5v3h-3" />
    </Svg>
  );
}

/** 電球(ヒント・提案)。 */
export function IconTip(): ReactElement {
  return (
    <Svg>
      <path d="M5.5 11.5C4.4 10.6 3.5 9.3 3.5 7.5a4.5 4.5 0 0 1 9 0c0 1.8-.9 3.1-2 4M6 14h4M6.5 12h3" />
    </Svg>
  );
}

/** 警告三角。 */
export function IconWarn(): ReactElement {
  return (
    <Svg>
      <path d="M8 2.5 14.5 13.5h-13L8 2.5ZM8 6.5v3.2M8 11.6v.1" />
    </Svg>
  );
}

/** メトロノーム。 */
export function IconMetronome(): ReactElement {
  return (
    <Svg>
      <path d="M5.5 2.5h5l2 11h-9l2-11ZM8 10.5 11.5 4M4.3 10.5h7.4" />
    </Svg>
  );
}

/** 左向きの戻る矢印(元に戻す)。 */
export function IconUndo(): ReactElement {
  return (
    <Svg>
      <path d="M6 3.5 3 6.5l3 3M3 6.5h6.5a3.5 3.5 0 0 1 0 7H7" />
    </Svg>
  );
}

/** 右向きの矢印(やり直す)。 */
export function IconRedo(): ReactElement {
  return (
    <Svg>
      <path d="m10 3.5 3 3-3 3M13 6.5H6.5a3.5 3.5 0 0 0 0 7H9" />
    </Svg>
  );
}

/** マイク(カラオケ作成)。 */
export function IconMic(): ReactElement {
  return (
    <Svg>
      <rect x="6" y="2" width="4" height="7.5" rx="2" />
      <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.5M5.5 14.5h5" />
    </Svg>
  );
}

/** 先頭へ戻る。 */
export function IconSkipBack(): ReactElement {
  return (
    <Svg>
      <path d="M3.5 3v10M13 3.5 6 8l7 4.5v-9Z" />
    </Svg>
  );
}
