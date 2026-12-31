const PATHS: Record<string, string> = {
  sidebar: 'M3 4h18v16H3zM9 4v16M5.5 8h1M5.5 11h1M5.5 14h1',
  back: 'M9 7l-5 5 5 5M4 12h11a5 5 0 0 1 5 5v1',
  forward: 'M15 7l5 5-5 5M20 12H9a5 5 0 0 0-5 5v1',
  up: 'M6 15l6-6 6 6',
  down: 'M6 9l6 6 6-6',
  minus: 'M5 12h14',
  plus: 'M5 12h14M12 5v14',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM20 20l-4-4',
  present: 'M3 4h18v12H3zM12 16v4M8 20h8M10 7.5l5 2.5-5 2.5z',
  more: 'M12 5.5v.01M12 12v.01M12 18.5v.01',
  rotate: 'M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7',
  window: 'M13 4h7v7M20 4l-9 9M18 14v6H4V6h6',
  print: 'M7 9V3h10v6M7 17H4V9h16v8h-3M7 14h10v7H7z',
  compare: 'M4 4h7v16H4zM13 4h7v16h-7zM6 8h3M15 8h3M15 12h3M6 12h3',
  follow: 'M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11zM12 12a2 2 0 1 0 0-4 2 2 0 0 0 0 4z',
  check: 'M5 12l5 5 9-10',
  x: 'M6 6l12 12M18 6L6 18',
};

export function PdfIcon({ name, size = 16 }: { name: string; size?: number }) {
  return (
    <svg class="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width={name === 'more' ? 3 : 1.8} stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
