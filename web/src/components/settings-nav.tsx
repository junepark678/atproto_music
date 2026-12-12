import { useLocation } from 'preact-iso';

const SECTIONS = [
  { href: '/settings', label: 'Account' },
  { href: '/settings/links', label: 'Connected services' },
  { href: '/settings/imports', label: 'Import history' },
  { href: '/settings/credentials', label: 'Credentials' },
] as const;

export function SettingsNav() {
  const { path } = useLocation();
  return (
    <nav class="settings-nav" aria-label="Settings sections">
      <ul>
        {SECTIONS.map(({ href, label }) => (
          <li key={href}>
            <a href={href} aria-current={path === href ? 'page' : undefined}>
              {label}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
