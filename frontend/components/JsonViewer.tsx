import { memo, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ChevronDown, ChevronRight, Copy, Check } from 'lucide-react';

interface JsonViewerProps {
  body: string;
  viewMode: 'pretty' | 'tree' | 'raw';
  wrapLines: boolean;
  searchQuery: string;
}

function tokenizeJsonLine(line: string, searchQuery: string) {
  // Highlight JSON syntax tokens cleanly via React elements (never dangerouslySetInnerHTML)
  const tokenRegex =
    /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?|\b(?:true|false|null)\b|-?\d+(?:\.\d*)?(?:[eE][+-]?\d+)?)/g;
  const parts: Array<{ text: string; className: string }> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: line.slice(lastIndex, match.index), className: 'text-ui-secondary' });
    }
    const token = match[0];
    let cls = 'text-ui-ink';
    if (token.startsWith('"')) {
      if (match[2]) {
        cls = 'text-ui-key'; // JSON key - crisp light sky blue
      } else {
        cls = 'text-ui-string'; // JSON string - emerald mint
      }
    } else if (token === 'true' || token === 'false') {
      cls = 'text-ui-amber'; // Boolean - amber
    } else if (token === 'null') {
      cls = 'text-ui-danger'; // Null - rose
    } else {
      cls = 'text-ui-number'; // Number - warm primary peach
    }
    parts.push({ text: token, className: cls });
    lastIndex = tokenRegex.lastIndex;
  }

  if (lastIndex < line.length) {
    parts.push({ text: line.slice(lastIndex), className: 'text-ui-secondary' });
  }

  if (!searchQuery.trim()) {
    return parts.map((p, i) => (
      <span key={i} className={p.className}>
        {p.text}
      </span>
    ));
  }

  const q = searchQuery.toLowerCase();
  return parts.map((p, idx) => {
    const lower = p.text.toLowerCase();
    if (!lower.includes(q)) {
      return (
        <span key={idx} className={p.className}>
          {p.text}
        </span>
      );
    }
    const subParts: React.ReactNode[] = [];
    let cursor = 0;
    let found = lower.indexOf(q, cursor);
    let subIdx = 0;
    while (found !== -1) {
      if (found > cursor) {
        subParts.push(
          <span key={`t_${subIdx++}`} className={p.className}>
            {p.text.slice(cursor, found)}
          </span>
        );
      }
      subParts.push(
        <mark
          key={`m_${subIdx++}`}
          className="bg-ui-accent/40 text-ui-strong rounded-[2px] px-[1px]"
        >
          {p.text.slice(found, found + q.length)}
        </mark>
      );
      cursor = found + q.length;
      found = lower.indexOf(q, cursor);
    }
    if (cursor < p.text.length) {
      subParts.push(
        <span key={`e_${subIdx++}`} className={p.className}>
          {p.text.slice(cursor)}
        </span>
      );
    }
    return <span key={idx}>{subParts}</span>;
  });
}

interface TreeNodeProps {
  name?: string;
  value: unknown;
  path: string;
  depth: number;
  copiedPath: string | null;
  onCopyPath: (path: string) => void;
}

function JsonTreeNode({ name, value, path, depth, copiedPath, onCopyPath }: TreeNodeProps) {
  const [expanded, setExpanded] = useState(depth < 2);
  const [limit, setLimit] = useState(TREE_PAGE);

  const isArray = Array.isArray(value);
  const isObject = value !== null && typeof value === 'object' && !isArray;
  const isExpandable = isArray || isObject;

  if (!isExpandable) {
    let valClass = 'text-ui-ink';
    let display = String(value);
    if (typeof value === 'string') {
      valClass = 'text-ui-string';
      display = `"${value}"`;
    } else if (typeof value === 'number') {
      valClass = 'text-ui-number';
    } else if (typeof value === 'boolean') {
      valClass = 'text-ui-amber';
    } else if (value === null) {
      valClass = 'text-ui-danger';
      display = 'null';
    }

    return (
      <div
        className="group flex items-start gap-1.5 py-[2px] px-1.5 rounded-[3px] hover:bg-ui-surface font-mono text-[12px] leading-[18px]"
        style={{ paddingLeft: `${depth * 16 + 18}px` }}
      >
        {name !== undefined && (
          <span className="text-ui-key shrink-0">
            {name}
            <span className="text-ui-muted">:</span>
          </span>
        )}
        <span className={`${valClass} break-all`}>{display}</span>
        <button
          type="button"
          onClick={() => onCopyPath(path)}
          title={`Copy JSONPath: ${path}`}
          className="ml-auto opacity-0 group-hover:opacity-100 text-[10px] text-ui-muted hover:text-ui-ink inline-flex items-center gap-1 px-1 rounded-[3px] hover:bg-ui-elevated transition-opacity cursor-pointer shrink-0"
        >
          {copiedPath === path ? (
            <>
              <Check className="w-3 h-3 text-ui-green" />
              <span className="text-ui-green">Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3 h-3" />
              <span>{path}</span>
            </>
          )}
        </button>
      </div>
    );
  }

  const entries = isArray
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);

  const openBracket = isArray ? '[' : '{';
  const closeBracket = isArray ? ']' : '}';

  return (
    <div>
      <div
        className="group flex items-center gap-1 py-[2px] px-1.5 rounded-[3px] hover:bg-ui-surface font-mono text-[12px] leading-[18px] cursor-pointer select-none"
        style={{ paddingLeft: `${depth * 16 + 4}px` }}
        onClick={() => setExpanded((e) => !e)}
      >
        <span className="text-ui-muted w-3.5 h-3.5 inline-flex items-center justify-center shrink-0">
          {expanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
        </span>
        {name !== undefined && (
          <span className="text-ui-key">
            {name}
            <span className="text-ui-muted">: </span>
          </span>
        )}
        <span className="text-ui-secondary">{openBracket}</span>
        {!expanded && (
          <span className="text-ui-muted text-[11px] px-1">
            {entries.length} {isArray ? (entries.length === 1 ? 'item' : 'items') : entries.length === 1 ? 'key' : 'keys'}
          </span>
        )}
        {!expanded && <span className="text-ui-secondary">{closeBracket}</span>}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onCopyPath(path);
          }}
          title={`Copy JSONPath: ${path}`}
          className="ml-auto opacity-0 group-hover:opacity-100 text-[10px] text-ui-muted hover:text-ui-ink inline-flex items-center gap-1 px-1 rounded-[3px] hover:bg-ui-elevated cursor-pointer shrink-0"
        >
          {copiedPath === path ? (
            <Check className="w-3 h-3 text-ui-green" />
          ) : (
            <Copy className="w-3 h-3" />
          )}
        </button>
      </div>
      {expanded && (
        <div>
          {entries.slice(0, limit).map(([k, v]) => {
            const childPath = isArray ? `${path}[${k}]` : `${path}.${k}`;
            return (
              <JsonTreeNode
                key={childPath}
                name={isArray ? `[${k}]` : k}
                value={v}
                path={childPath}
                depth={depth + 1}
                copiedPath={copiedPath}
                onCopyPath={onCopyPath}
              />
            );
          })}
          {entries.length > limit && (
            <button
              type="button"
              onClick={() => setLimit(current => current + TREE_PAGE)}
              className="my-1 rounded-[4px] border border-ui-border bg-ui-elevated px-2 py-0.5 text-[11px] text-ui-secondary hover:text-ui-ink hover:bg-ui-hover cursor-pointer"
              style={{ marginLeft: `${(depth + 1) * 16 + 18}px` }}
            >
              Show {Math.min(TREE_PAGE, entries.length - limit)} more of {entries.length - limit}
            </button>
          )}
          <div
            className="font-mono text-[12px] leading-[18px] text-ui-secondary py-[1px]"
            style={{ paddingLeft: `${depth * 16 + 18}px` }}
          >
            {closeBracket}
          </div>
        </div>
      )}
    </div>
  );
}

const LINES_PER_CHUNK = 150;
const LINE_HEIGHT = 20;
const TREE_PAGE = 200;

interface LineChunkProps {
  lines: string[];
  start: number;
  gutter: string;
  highlight: boolean;
  wrapLines: boolean;
  searchQuery: string;
  scroller: RefObject<HTMLDivElement | null>;
}

/**
 * A block of lines that only exists in the DOM while it is near the visible area.
 * A 100 KB response is ~15,000 lines; rendering all of them froze the whole app.
 */
const LineChunk = memo(function LineChunk({
  lines, start, gutter, highlight, wrapLines, searchQuery, scroller,
}: LineChunkProps) {
  const block = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(start === 0);
  // Wrapped lines are taller than one row, so remember the real height once seen.
  const height = useRef(lines.length * LINE_HEIGHT);

  useEffect(() => {
    const element = block.current;
    if (!element) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting && element.childElementCount) height.current = element.offsetHeight;
      setNear(entry.isIntersecting);
    }, { root: scroller.current, rootMargin: '900px 0px' });
    observer.observe(element);
    return () => observer.disconnect();
  }, [scroller]);

  return (
    <div ref={block} style={near ? undefined : { height: height.current }}>
      {near && lines.map((line, index) => (
        <div key={index} className="flex min-h-[20px] leading-[20px] hover:bg-ui-surface/70">
          <span
            style={{ width: gutter }}
            className="shrink-0 px-2.5 text-right text-ui-muted select-none border-r border-ui-border/60 tabular-nums"
          >
            {start + index + 1}
          </span>
          <span className={`min-w-0 flex-1 px-3 ${wrapLines ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}`}>
            {highlight ? tokenizeJsonLine(line, searchQuery) : line || ' '}
          </span>
        </div>
      ))}
    </div>
  );
});

export const JsonViewer = memo(function JsonViewer({ body, viewMode, wrapLines, searchQuery }: JsonViewerProps) {
  const [copiedPath, setCopiedPath] = useState<string | null>(null);

  const parsed = useMemo(() => {
    try {
      const obj = JSON.parse(body);
      return { isJson: true, obj, formatted: JSON.stringify(obj, null, 2) };
    } catch {
      return { isJson: false, obj: null, formatted: body };
    }
  }, [body]);

  const handleCopyPath = (path: string) => {
    navigator.clipboard.writeText(path).catch(() => {});
    setCopiedPath(path);
    setTimeout(() => setCopiedPath(null), 1500);
  };

  const scroller = useRef<HTMLDivElement>(null);
  const text = viewMode === 'raw' ? body : parsed.formatted;
  const { chunks, longest, gutter } = useMemo(() => {
    const lines = text.split('\n');
    const groups: string[][] = [];
    for (let i = 0; i < lines.length; i += LINES_PER_CHUNK) groups.push(lines.slice(i, i + LINES_PER_CHUNK));
    return {
      chunks: groups,
      longest: lines.reduce((max, line) => Math.max(max, line.length), 0),
      gutter: `calc(${Math.max(3, String(lines.length).length)}ch + 21px)`,
    };
  }, [text]);

  if (viewMode === 'tree' && parsed.isJson) {
    return (
      <div className="h-full overflow-auto bg-ui-canvas p-2.5">
        <JsonTreeNode
          value={parsed.obj}
          path="$"
          depth={0}
          copiedPath={copiedPath}
          onCopyPath={handleCopyPath}
        />
      </div>
    );
  }

  return (
    <div ref={scroller} className="h-full overflow-auto bg-ui-canvas font-mono text-[12px]">
      <div style={wrapLines ? undefined : { minWidth: `calc(${gutter} + ${longest}ch + 24px)` }}>
        {chunks.map((lines, index) => (
          <LineChunk
            key={index}
            lines={lines}
            start={index * LINES_PER_CHUNK}
            gutter={gutter}
            highlight={parsed.isJson && viewMode === 'pretty'}
            wrapLines={wrapLines}
            searchQuery={searchQuery}
            scroller={scroller}
          />
        ))}
      </div>
    </div>
  );
});
