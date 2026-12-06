// Small inline icon set (stroke icons, 24x24). Analyses pick one by name in their UI hints.
const paths: Record<string, string> = {
  visibility: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z',
  vessel: 'M3 17l2 3h14l2-3H3Z M5 17V10l7-3 7 3v7 M12 7V3 M9 4h6',
  vegetation: 'M12 21V11 M12 11c0-4 3-7 8-7 0 5-3 8-8 7Z M12 14c0-3-2.5-5.5-7-5.5 0 4 2.5 6.5 7 5.5Z',
  analyses: 'M4 4h7v7H4Z M13 4h7v7h-7Z M4 13h7v7H4Z M13 13h7v7h-7Z',
  runs: 'M12 7v5l3 2 M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z',
  data: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3Z M4 6v6c0 1.7 3.6 3 8 3s8-1.3 8-3V6 M4 12v6c0 1.7 3.6 3 8 3s8-1.3 8-3v-6',
  back: 'M15 18l-6-6 6-6',
  upload: 'M12 16V4 M7 9l5-5 5 5 M4 20h16',
  download: 'M12 4v12 M7 11l5 5 5-5 M4 20h16',
  pin: 'M12 22s7-6.3 7-12a7 7 0 1 0-14 0c0 5.7 7 12 7 12Z M12 7.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z',
  square: 'M4 4h16v16H4Z',
  layers: 'M12 3l9 5-9 5-9-5 9-5Z M3 13l9 5 9-5',
  close: 'M6 6l12 12 M18 6L6 18',
  trash: 'M4 7h16 M9 7V4h6v3 M6 7l1 13h10l1-13',
  check: 'M5 12l5 5 9-10',
  alert: 'M12 3l10 18H2L12 3Z M12 10v5 M12 18v.01',
  play: 'M7 4l13 8-13 8V4Z',
  user: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8Z M4 21c0-4 3.6-7 8-7s8 3 8 7',
  file: 'M14 3H6v18h12V7l-4-4Z M14 3v4h4',
  info: 'M12 22a10 10 0 1 0 0-20 10 10 0 0 0 0 20Z M12 11v6 M12 7v.01',
  refresh: 'M20 11a8 8 0 0 0-14.9-3.9L4 8 M4 4v4h4 M4 13a8 8 0 0 0 14.9 3.9L20 16 M20 20v-4h-4',
};

export function Icon({ name, size = 18, className }: { name: string; size?: number; className?: string }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={paths[name] ?? paths.analyses} />
    </svg>
  );
}
