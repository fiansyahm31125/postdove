/** Modifier label for keyboard shortcut hints: ⌘ on macOS, Ctrl elsewhere. */
export const MOD_KEY =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.userAgent) ? '⌘' : 'Ctrl+';

/** Enter key label for shortcut hints. */
export const ENTER_KEY = MOD_KEY === '⌘' ? '↵' : 'Enter';
