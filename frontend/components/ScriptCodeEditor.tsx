import { useMemo, useRef } from 'react';

export type HighlightLanguage = 'javascript' | 'curl' | 'python' | 'go' | 'json' | 'raw';

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue',
  'default', 'delete', 'do', 'else', 'export', 'extends', 'finally', 'for',
  'function', 'if', 'import', 'in', 'instanceof', 'let', 'new', 'of',
  'return', 'switch', 'throw', 'try', 'typeof', 'var', 'void', 'while',
]);

const PY_KEYWORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue',
  'def', 'elif', 'else', 'except', 'finally', 'for', 'from', 'if', 'import',
  'in', 'is', 'lambda', 'not', 'or', 'pass', 'raise', 'return', 'try',
  'while', 'with', 'yield',
]);

const GO_KEYWORDS = new Set([
  'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else',
  'fallthrough', 'for', 'func', 'go', 'goto', 'if', 'import', 'interface',
  'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type', 'var',
]);

const BUILTINS = new Set([
  'pw', 'pm', 'console', 'JSON', 'Math', 'Date', 'String', 'Number',
  'Boolean', 'Array', 'Object', 'Promise', 'Error', 'URL', 'fetch',
  'requests', 'http', 'fmt', 'io', 'strings', 'print', 'curl',
]);

const LITERALS = new Set(['true', 'false', 'null', 'undefined', 'True', 'False', 'None', 'nil']);

function tokenRegexFor(lang: HighlightLanguage): RegExp {
  if (lang === 'json') {
    return /("(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\/\/[^\n]*|\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  }
  if (lang === 'raw') {
    return /("(?:\\.|[^"\\])*"|\/\/[^\n]*|\{\{\s*[a-zA-Z0-9_.-]+\s*\}\})/g;
  }
  if (lang === 'curl') {
    return /(#[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}|--?[a-zA-Z-]+|\bcurl\b|\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b|\b\d+(?:\.\d+)?\b)/g;
  }
  if (lang === 'python') {
    return /(#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b(?=\s*\()|\b[A-Za-z_][A-Za-z0-9_]*\b)/g;
  }
  return /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\.|[^`\\])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b(?=\s*\()|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;
}

export function highlightCode(code: string, lang: HighlightLanguage): React.ReactNode {
  const regex = tokenRegexFor(lang);
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(code)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(code.slice(lastIndex, match.index));
    }
    const token = match[0];
    let cls = 'text-ui-ink';

    if (token.startsWith('//') || token.startsWith('/*') || token.startsWith('#')) {
      cls = 'text-ui-muted opacity-55 italic';
    } else if (token.startsWith('{{')) {
      cls = 'text-ui-accent font-medium';
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith('`')) {
      if (lang === 'raw') {
        cls = 'text-ui-ink';
      } else if (lang === 'json' && /^\s*:/.test(code.slice(regex.lastIndex))) {
        cls = 'text-ui-key';
      } else {
        cls = 'text-ui-string';
      }
    } else if (lang === 'curl' && token.startsWith('-')) {
      cls = 'text-ui-accent';
    } else if (lang === 'curl' && /^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(token)) {
      cls = 'text-ui-amber font-semibold';
    } else if (/^-?\d/.test(token)) {
      cls = 'text-ui-number';
    } else if (LITERALS.has(token)) {
      cls = token === 'null' || token === 'nil' || token === 'None' ? 'text-ui-danger' : 'text-ui-amber';
    } else if (
      (lang === 'javascript' && JS_KEYWORDS.has(token)) ||
      (lang === 'python' && PY_KEYWORDS.has(token)) ||
      (lang === 'go' && GO_KEYWORDS.has(token)) ||
      (lang === 'curl' && token === 'curl')
    ) {
      cls = 'text-ui-purple';
    } else if (BUILTINS.has(token)) {
      cls = 'text-ui-sky';
    } else if (/^\s*\(/.test(code.slice(regex.lastIndex))) {
      cls = 'text-ui-key';
    }

    nodes.push(
      <span key={key++} className={cls}>
        {token}
      </span>
    );
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < code.length) {
    nodes.push(code.slice(lastIndex));
  }
  return nodes;
}

interface ScriptCodeEditorProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  language?: HighlightLanguage;
}

export function ScriptCodeEditor({
  id = 'request-script',
  value,
  onChange,
  language = 'javascript',
}: ScriptCodeEditorProps) {
  const gutterRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLPreElement>(null);

  const lines = useMemo(() => {
    const count = Math.max(1, value.split('\n').length);
    return Array.from({ length: count }, (_, idx) => idx + 1);
  }, [value]);

  const highlighted = useMemo(() => highlightCode(value, language), [value, language]);

  const syncScroll = (target: HTMLTextAreaElement) => {
    if (gutterRef.current) gutterRef.current.scrollTop = target.scrollTop;
    if (preRef.current) {
      preRef.current.scrollTop = target.scrollTop;
      preRef.current.scrollLeft = target.scrollLeft;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const target = e.currentTarget;
      const start = target.selectionStart;
      const end = target.selectionEnd;
      const next = value.slice(0, start) + '  ' + value.slice(end);
      onChange(next);
      requestAnimationFrame(() => {
        target.selectionStart = target.selectionEnd = start + 2;
      });
    }
  };

  return (
    <div className="flex flex-1 min-h-[200px] border border-ui-border rounded-[4px] bg-ui-canvas overflow-hidden focus-within:border-ui-accent transition-colors">
      <div
        ref={gutterRef}
        aria-hidden="true"
        className="w-[40px] py-3 pr-2 pl-1 bg-ui-canvas border-r border-ui-border/70 text-right font-mono text-[12px] leading-[19px] text-ui-muted select-none overflow-hidden tabular-nums shrink-0"
      >
        {lines.map((n) => (
          <div key={n}>{n}</div>
        ))}
      </div>

      <div className="relative flex-1 min-w-0 min-h-0 overflow-hidden">
        <pre
          ref={preRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 m-0 p-3 font-mono text-[12px] leading-[19px] text-ui-ink whitespace-pre overflow-hidden"
        >
          {highlighted}
          {'\n'}
        </pre>
        <textarea
          id={id}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onScroll={(event) => syncScroll(event.currentTarget)}
          onKeyDown={handleKeyDown}
          style={{ WebkitTextFillColor: 'transparent' }}
          className="relative z-10 w-full h-full resize-none bg-transparent p-3 font-mono text-[12px] leading-[19px] text-transparent caret-ui-ink selection:bg-ui-accent/30 focus:outline-none overflow-auto whitespace-pre"
        />
      </div>
    </div>
  );
}

export function HighlightedCodeBlock({
  code,
  language,
}: {
  code: string;
  language: HighlightLanguage;
}) {
  const highlighted = useMemo(() => highlightCode(code, language), [code, language]);
  return (
    <pre className="flex-1 overflow-auto p-3 rounded-[4px] bg-ui-canvas border border-ui-border font-mono text-[12px] leading-[19px] text-ui-ink select-all">
      {highlighted}
    </pre>
  );
}
