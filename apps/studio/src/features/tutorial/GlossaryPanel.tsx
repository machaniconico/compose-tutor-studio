import { useState } from 'react';
import {
  GLOSSARY,
  GLOSSARY_CATEGORIES,
  searchGlossary,
  type GlossaryCategory,
} from './glossary';

/** 用語集の一覧と検索(ひらがな・カタカナ・英字のどれでも部分一致 + カテゴリ絞り込み)。 */
export function GlossaryPanel() {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<GlossaryCategory | 'all'>('all');
  const results = searchGlossary(query, GLOSSARY, category);

  return (
    <div className="glossary-panel">
      <input
        type="search"
        className="glossary-panel__search"
        value={query}
        placeholder="用語をさがす(例: りばーぶ、reverb)"
        aria-label="用語をさがす"
        onChange={(ev) => setQuery(ev.target.value)}
      />
      <div className="glossary-panel__cats" role="group" aria-label="用語カテゴリ">
        {([{ id: 'all' as const, label: 'すべて' }, ...GLOSSARY_CATEGORIES]).map((cat) => (
          <button
            key={cat.id}
            type="button"
            className={`glossary-panel__cat${category === cat.id ? ' is-active' : ''}`}
            aria-pressed={category === cat.id}
            onClick={() => setCategory(cat.id)}
          >
            {cat.label}
          </button>
        ))}
      </div>
      {results.length === 0 ? (
        <p className="glossary-panel__empty">見つかりませんでした。別の書き方で試してください。</p>
      ) : (
        <dl className="glossary-panel__list">
          {results.map((entry) => (
            <div key={entry.id} className="glossary-panel__item">
              <dt>{entry.label}</dt>
              <dd>{entry.description}</dd>
              {entry.tip ? <p className="glossary-panel__tip">{entry.tip}</p> : null}
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}
