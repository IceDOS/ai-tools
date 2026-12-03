import { useEffect, useState } from "react";

export type Theme = "light" | "dark";

const KEY = "agent-relay-theme";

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

const PINS = ["base08", "base09", "base0A", "base0B", "base0C", "base0D", "base0E", "base0F"];

function luminance(hex: string): number {
  const n = parseInt(hex.replace("#", ""), 16);
  return (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
}

// Inline vars on <html> beat both the :root and .dark rules of the stylesheet.
function apply(t: SystemTheme): Theme {
  const style = document.documentElement.style;
  const c = t.colors;
  for (const [token, slot] of Object.entries(TOKENS)) if (c[slot]) style.setProperty(`--${token}`, c[slot]);
  PINS.forEach((slot, i) => c[slot] && style.setProperty(`--pin-${i}`, c[slot]));
  const [dark, light] = [c.base00 ?? "#000000", c.base07 ?? "#ffffff"].sort((a, b) => luminance(a) - luminance(b));
  for (const token of ON_FILL) {
    const fill = c[TOKENS[token]];
    if (fill) style.setProperty(`--${token}-foreground`, luminance(fill) > 0.6 ? dark : light);
  }
  // Some schemes put base04 close to the background; lifting it toward base05 keeps secondary text legible.
  if (c.base04 && c.base05) {
    const muted = `color-mix(in oklab, ${c.base04}, ${c.base05} 40%)`;
    style.setProperty("--muted", muted);
    style.setProperty("--field-placeholder", muted);
  }
  if (t.fonts?.sans) document.body.style.fontFamily = `"${t.fonts.sans}", ui-sans-serif, system-ui, sans-serif`;
  if (t.fonts?.mono) style.setProperty("--font-mono", `"${t.fonts.mono}", ui-monospace, monospace`);
  if (t.polarity === "light" || t.polarity === "dark") return t.polarity;
  return luminance(c.base00 ?? "#000000") > 0.5 ? "light" : "dark";
}

// With a system theme (stylix) the scheme decides light or dark, so there is no toggle.
export function useTheme(): { theme: Theme; toggle: () => void; system: boolean } {
  const [theme, setTheme] = useState<Theme>(() =>
    document.documentElement.classList.contains("dark") ? "dark" : "light",
  );
  const [system, setSystem] = useState(false);
  useEffect(() => {
    fetch("/api/theme")
      .then((r) => r.json())
      .then((res: { theme?: SystemTheme | null }) => {
        if (!res.theme?.colors) return;
        setTheme(apply(res.theme));
        setSystem(true);
      })
      .catch(() => {});
  }, []);
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    document.documentElement.dataset.theme = theme;
    if (system) return;
    try {
      localStorage.setItem(KEY, theme);
    } catch {}
  }, [theme, system]);
  return { theme, toggle: () => setTheme((t) => (t === "dark" ? "light" : "dark")), system };
}
