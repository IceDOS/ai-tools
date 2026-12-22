import { useEffect, useState } from "react";
import { api, type ThemeMode, type WebConfig } from "./api";
import { resolveThemeMode, updatePrefs, usePrefs } from "./lib";

type Theme = "light" | "dark";

interface SystemTheme {
  polarity?: string;
  colors: Record<string, string>;
  fonts?: { sans?: string; mono?: string };
}

// base16 slot per HeroUI token, as stylix maps GTK and Qt.
const TOKENS: Record<string, string> = {
  background: "base00",
  foreground: "base05",
  surface: "base01",
  "surface-foreground": "base05",
  overlay: "base01",
  "overlay-foreground": "base05",
  scrollbar: "base02",
  default: "base02",
  "default-foreground": "base05",
  accent: "base0D",
  success: "base0B",
  warning: "base0A",
  danger: "base08",
  segment: "base01",
  "segment-foreground": "base05",
  separator: "base02",
  focus: "base0D",
  link: "base05",
  "field-background": "base01",
  "field-foreground": "base05",
};
// Text on a colored fill: whichever of the scheme's darkest and lightest shade reads better on it.
const ON_FILL = ["accent", "success", "warning", "danger"];

function luminance(hex: string): number {
  const n = parseInt(hex.replace("#", ""), 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

function polarity(t: SystemTheme): Theme {
  if (t.polarity === "light" || t.polarity === "dark") return t.polarity;
  return luminance(t.colors.base00 ?? "#000000") > 0.5 ? "light" : "dark";
}

// Inline vars on <html> beat both the :root and .dark rules of the stylesheet.
function apply(t: SystemTheme): void {
  const style = document.documentElement.style;
  const c = t.colors;
  for (const [token, slot] of Object.entries(TOKENS)) if (c[slot]) style.setProperty(`--${token}`, c[slot]);
  const [dark, light] = [c.base00 ?? "#000000", c.base07 ?? "#ffffff"].sort((a, b) => luminance(a) - luminance(b));
  for (const token of ON_FILL) {
    const fill = c[TOKENS[token]];
    if (fill) style.setProperty(`--${token}-foreground`, luminance(fill) > 0.6 ? dark : light);
  }
  // Some schemes put base04 close to the background; lifting it toward base05 keeps secondary text legible.
  if (c.base04 && c.base05) {
    const muted = `color-mix(in oklab, ${c.base04}, ${c.base05} 60%)`;
    style.setProperty("--muted", muted);
    style.setProperty("--field-placeholder", muted);
  }
  if (t.fonts?.sans) document.body.style.fontFamily = `"${t.fonts.sans}", ui-sans-serif, system-ui, sans-serif`;
  if (t.fonts?.mono) style.setProperty("--font-mono", `"${t.fonts.mono}", ui-monospace, monospace`);
}

// Forced dark/light drops every inline property apply() writes so the stylesheet palette wins.
function clearInline(): void {
  const style = document.documentElement.style;
  for (const token of Object.keys(TOKENS)) style.removeProperty(`--${token}`);
  for (const token of ON_FILL) style.removeProperty(`--${token}-foreground`);
  style.removeProperty("--muted");
  style.removeProperty("--field-placeholder");
  style.removeProperty("--font-mono");
  document.body.style.fontFamily = "";
}

export interface UseThemeResult {
  mode: ThemeMode;
  theme: "light" | "dark";
  stylix: boolean;
  setMode: (mode: ThemeMode) => void;
}

// mode comes from prefs (falling back to the server config); "system" uses the Stylix palette when
// /api/theme has colors, otherwise the OS prefers-color-scheme. dark/light are forced built-in palettes.
export function useTheme(config: WebConfig): UseThemeResult {
  const prefs = usePrefs();
  const mode: ThemeMode = resolveThemeMode(prefs, config);
  const [palette, setPalette] = useState<SystemTheme | null>(null);
  const [osDark, setOsDark] = useState<boolean>(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-color-scheme: dark)").matches
      : false,
  );

  useEffect(() => {
    let stale = false;
    api<{ theme?: SystemTheme | null }>("/api/theme")
      .then((res) => {
        if (!stale && res?.theme?.colors) setPalette(res.theme);
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const update = () => setOsDark(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);

  const stylix = mode === "system" && palette !== null;
  const theme: Theme = mode === "system" ? (stylix ? polarity(palette) : osDark ? "dark" : "light") : mode;

  useEffect(() => {
    const root = document.documentElement;
    if (mode === "system") root.dataset.themeSource = "system";
    else delete root.dataset.themeSource;
    if (stylix) {
      apply(palette);
      root.dataset.stylix = "1";
    } else {
      clearInline();
      delete root.dataset.stylix;
    }
    root.classList.toggle("dark", theme === "dark");
    root.dataset.theme = theme;
  }, [mode, stylix, palette, theme]);

  const setMode = (next: ThemeMode) => updatePrefs({ themeMode: next });
  return { mode, theme, stylix, setMode };
}
