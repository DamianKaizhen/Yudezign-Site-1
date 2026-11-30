import { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { getTheme, setTheme, syncTheme, THEME_KEY } from '../../lib/theme';
import type { Theme } from '../../lib/theme';

interface ThemeToggleProps {
  className?: string;
}

/**
 * Sun / moon button that switches the whole site between the dark and light themes.
 * Which icon shows is decided in CSS from the attribute on <html>, so the prerendered
 * markup is the same for both themes; the state here only feeds the accessible label.
 */
export const ThemeToggle = ({ className = '' }: ThemeToggleProps) => {
  const [theme, setThemeState] = useState<Theme>('dark');

  useEffect(() => {
    // The 3D gallery (a frame on the home page) has its own switch and writes the same key: catch up with it on
    // arriving from the home page, and follow it (or another tab) while this page is open.
    setThemeState(syncTheme());
    const onStorage = (e: StorageEvent) => {
      if (e.key === THEME_KEY) setThemeState(syncTheme());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const toggle = () => {
    const next: Theme = getTheme() === 'light' ? 'dark' : 'light';
    setTheme(next);
    setThemeState(next);
  };

  return (
    <button
      type="button"
      className={`gallery-theme ${className}`}
      onClick={toggle}
      aria-label={theme === 'light' ? 'Switch to the dark theme' : 'Switch to the light theme'}
      title={theme === 'light' ? 'Dark theme' : 'Light theme'}
    >
      <Sun aria-hidden="true" size={18} className="is-sun" />
      <Moon aria-hidden="true" size={18} className="is-moon" />
    </button>
  );
};

export default ThemeToggle;
