// Site theme: dark (the gallery look, the default) or light. The choice lives in localStorage and as
// `data-theme="light"` on <html>; index.html sets the attribute before the first paint, and the 3D gallery
// and exhibit viewer (same origin, in frames) read the same key. The colours themselves are in index.css.

export type Theme = 'dark' | 'light';

export const THEME_KEY = 'yz-theme';

export const getTheme = (): Theme => (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');

/** Paints the page in a theme without storing it (used when another frame changed the stored choice). */
export const applyTheme = (theme: Theme): void => {
  if (theme === 'light') document.documentElement.dataset.theme = 'light';
  else delete document.documentElement.dataset.theme;
};

/** Brings the page in line with the stored choice: the 3D gallery, in its frame on the home page, has its own switch. */
export const syncTheme = (): Theme => {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(THEME_KEY);
  } catch {
    // storage blocked: keep what the page shows
  }
  if (stored === 'light' || stored === 'dark') applyTheme(stored);
  return getTheme();
};

export const setTheme = (theme: Theme): void => {
  applyTheme(theme);
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // private mode or blocked storage: the choice lasts for this page only
  }
};
