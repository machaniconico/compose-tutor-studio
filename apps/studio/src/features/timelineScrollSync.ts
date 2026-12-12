// コードレーンとピアノロールの横スクロール同期(React の再描画を起こさない DOM 直結)。
//
// 各ビューは横座標の原点が違う(コードレーンは曲の先頭、ピアノロールはクリップの先頭)ため、
// scrollLeft をそのまま写さず「左端に見えている曲中の拍」で共有する。
//
// 無限ピンポン対策: ビューごとに直近の scrollLeft を覚え、差が 1px 以下の通知は無視する。
// こちらが書き込んだ値の反響も、縦スクロールだけの scroll イベントもここで止まる。

export type TimelineScrollPeer = Readonly<{
  element: { scrollLeft: number };
  /** このビューの x = 0 が曲の何拍目か。 */
  originBeat?: number;
  pxPerBeat: number;
}>;

type Entry = { peer: TimelineScrollPeer; lastLeft: number };

const entries = new Map<string, Entry>();
let sharedBeat: number | null = null;

function apply(entry: Entry): void {
  if (sharedBeat === null) return;
  const { element, originBeat = 0, pxPerBeat } = entry.peer;
  const target = Math.max(0, (sharedBeat - originBeat) * pxPerBeat);
  if (Math.abs(element.scrollLeft - target) > 1) element.scrollLeft = target;
  // ブラウザが可動域へ丸めた後の値を覚える。
  entry.lastLeft = element.scrollLeft;
}

/** 登録すると現在の共有位置へそろう。戻り値で登録を解除する。 */
export function registerTimelineScrollPeer(id: string, peer: TimelineScrollPeer): () => void {
  const entry: Entry = { peer, lastLeft: peer.element.scrollLeft };
  entries.set(id, entry);
  apply(entry);
  return () => {
    if (entries.get(id) === entry) entries.delete(id);
  };
}

/** `id` のビューがスクロールしたことを伝え、ほかのビューを同じ拍へそろえる。 */
export function notifyTimelineScroll(id: string): void {
  const source = entries.get(id);
  if (!source) return;
  const { element, originBeat = 0, pxPerBeat } = source.peer;
  const left = element.scrollLeft;
  if (Math.abs(left - source.lastLeft) <= 1) return;
  source.lastLeft = left;
  sharedBeat = originBeat + left / pxPerBeat;
  for (const [peerId, entry] of entries) {
    if (peerId !== id) apply(entry);
  }
}

export function __resetTimelineScrollSyncForTest(): void {
  entries.clear();
  sharedBeat = null;
}
