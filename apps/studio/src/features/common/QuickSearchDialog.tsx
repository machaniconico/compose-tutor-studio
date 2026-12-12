import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Dialog } from './Dialog';
import {
  QUICK_COMMAND_CATEGORY_LABEL,
  STUDIO_COMMANDS,
  searchCommands,
  type QuickCommand,
  type QuickCommandId,
} from './commandSearch';
import {
  GLOSSARY,
  GLOSSARY_CATEGORIES,
  searchGlossary,
  type GlossaryCategory,
  type GlossaryEntry,
} from '../tutorial/glossary';
import './quickSearchStates.css';

export type QuickSearchTab = 'all' | 'commands' | 'glossary';

export type QuickSearchDialogProps = Readonly<{
  onClose: () => void;
  onExecuteCommand: (id: QuickCommandId) => void;
  initialTab?: QuickSearchTab;
  /** 実行できないコマンドの理由。省略時はすべて実行可能。 */
  getDisabledReason?: (id: QuickCommandId) => string | null;
}>;

type PaletteItem =
  | Readonly<{ kind: 'command'; command: QuickCommand }>
  | Readonly<{ kind: 'glossary'; entry: GlossaryEntry }>;

/**
 * 機能検索・用語辞書コマンドパレット（Ctrl+K / ⌘K）。
 * すべて端末内で完結し、キーボード（↑↓ / Enter / Escape）だけで操作できる。
 */
export function QuickSearchDialog({
  onClose,
  onExecuteCommand,
  initialTab = 'all',
  getDisabledReason,
}: QuickSearchDialogProps) {
  const listId = useId();
  const optionId = (index: number): string => `${listId}-option-${index}`;
  const [query, setQuery] = useState('');
  const [tab, setTab] = useState<QuickSearchTab>(initialTab);
  const [glossaryCategory, setGlossaryCategory] = useState<GlossaryCategory | 'all'>('all');
  const [activeIndex, setActiveIndex] = useState(0);
  const [expandedGlossaryId, setExpandedGlossaryId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const matchedCommands = useMemo(
    () => (tab === 'glossary' ? [] : searchCommands(query, STUDIO_COMMANDS)),
    [query, tab],
  );
  const matchedGlossary = useMemo(
    () =>
      tab === 'commands'
        ? []
        : searchGlossary(query, GLOSSARY, tab === 'glossary' ? glossaryCategory : 'all'),
    [glossaryCategory, query, tab],
  );

  const items = useMemo<PaletteItem[]>(() => {
    const list: PaletteItem[] = [];
    for (const command of matchedCommands) list.push({ kind: 'command', command });
    const glossarySlice =
      tab === 'all' && query.trim() === '' ? matchedGlossary.slice(0, 6) : matchedGlossary;
    for (const entry of glossarySlice) list.push({ kind: 'glossary', entry });
    return list;
  }, [matchedCommands, matchedGlossary, query, tab]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, tab, glossaryCategory]);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  useEffect(() => {
    document.getElementById(`${listId}-option-${activeIndex}`)?.scrollIntoView?.({
      block: 'nearest',
    });
  }, [activeIndex, listId]);

  const activateItem = (item: PaletteItem): void => {
    if (item.kind === 'command') {
      // 使えない項目は閉じずに、理由を読めるままにする。
      if (getDisabledReason?.(item.command.id)) return;
      onClose();
      onExecuteCommand(item.command.id);
      return;
    }
    setExpandedGlossaryId((prev) => (prev === item.entry.id ? null : item.entry.id));
  };

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // 日本語入力の変換確定・候補移動はパレットの操作にしない。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      setActiveIndex((prev) => (items.length === 0 ? 0 : (prev + 1) % items.length));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      setActiveIndex((prev) =>
        items.length === 0 ? 0 : (prev - 1 + items.length) % items.length,
      );
    } else if (event.key === 'Enter' && items[activeIndex]) {
      event.preventDefault();
      activateItem(items[activeIndex]!);
    }
  };

  return (
    <Dialog
      title="機能検索・用語辞書"
      onClose={onClose}
      className="quick-search-dialog"
    >
      <div className="quick-search">
        <input
          ref={inputRef}
          type="search"
          className="quick-search__input"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={onInputKeyDown}
          placeholder="機能や用語を入力（例: ドラム、保存、りばーぶ、クオンタイズ）"
          aria-label="機能や用語を検索"
          aria-controls={items.length > 0 ? listId : undefined}
          aria-activedescendant={items[activeIndex] ? optionId(activeIndex) : undefined}
        />

        <div className="quick-search__tabs" role="tablist" aria-label="検索対象">
          {(
            [
              { id: 'all', label: 'すべて' },
              { id: 'commands', label: '機能・操作' },
              { id: 'glossary', label: '用語辞書' },
            ] as const
          ).map((entry) => (
            <button
              key={entry.id}
              type="button"
              role="tab"
              aria-selected={tab === entry.id}
              className={tab === entry.id ? 'is-active' : ''}
              onClick={() => setTab(entry.id)}
            >
              {entry.label}
            </button>
          ))}
        </div>

        {tab === 'glossary' ? (
          <div className="glossary-panel__cats" role="group" aria-label="用語カテゴリ">
            {([{ id: 'all' as const, label: 'すべて' }, ...GLOSSARY_CATEGORIES]).map((cat) => (
              <button
                key={cat.id}
                type="button"
                className={`glossary-panel__cat${glossaryCategory === cat.id ? ' is-active' : ''}`}
                aria-pressed={glossaryCategory === cat.id}
                onClick={() => setGlossaryCategory(cat.id)}
              >
                {cat.label}
              </button>
            ))}
          </div>
        ) : null}

        {items.length === 0 ? (
          <p className="quick-search__empty">
            一致する機能や用語が見つかりませんでした。ひらがな・英語など別の言葉で試してください。
          </p>
        ) : (
          <ul id={listId} className="quick-search__list" role="listbox" aria-label="検索結果">
            {items.map((item, idx) => {
              const selected = idx === activeIndex;
              if (item.kind === 'command') {
                const { command } = item;
                const disabledReason = getDisabledReason?.(command.id) ?? null;
                const isDisabled = disabledReason !== null;
                return (
                  <li
                    key={`cmd:${command.id}`}
                    id={optionId(idx)}
                    role="option"
                    aria-selected={selected}
                    aria-disabled={isDisabled || undefined}
                  >
                    <button
                      type="button"
                      className={`quick-search__item${selected ? ' is-active' : ''}${isDisabled ? ' is-disabled' : ''}`}
                      aria-disabled={isDisabled || undefined}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => activateItem(item)}
                    >
                      <span className="quick-search__item-main">
                        <span className="quick-search__badge">
                          {QUICK_COMMAND_CATEGORY_LABEL[command.category]}
                        </span>
                        <strong>{command.title}</strong>
                      </span>
                      <span className="quick-search__desc">{command.description}</span>
                      {isDisabled ? (
                        <span className="quick-search__disabled-reason" role="note">
                          現在使えません：{disabledReason}
                        </span>
                      ) : null}
                      {command.shortcut ? (
                        <kbd className="quick-search__kbd">{command.shortcut}</kbd>
                      ) : null}
                    </button>
                  </li>
                );
              }

              const { entry } = item;
              const expanded =
                tab === 'glossary' || query.trim() !== '' || expandedGlossaryId === entry.id;
              return (
                <li
                  key={`gloss:${entry.id}`}
                  id={optionId(idx)}
                  role="option"
                  aria-selected={selected}
                >
                  <button
                    type="button"
                    className={`quick-search__item is-glossary${selected ? ' is-active' : ''}`}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => activateItem(item)}
                  >
                    <span className="quick-search__item-main">
                      <span className="quick-search__badge is-glossary">用語</span>
                      <strong>{entry.label}</strong>
                    </span>
                    {expanded ? (
                      <>
                        <span className="quick-search__desc">{entry.description}</span>
                        {entry.tip ? (
                          <span className="quick-search__tip">{entry.tip}</span>
                        ) : null}
                      </>
                    ) : (
                      <span className="quick-search__desc">クリックまたは Enter で解説を表示</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Dialog>
  );
}
