import { expect, test } from "bun:test";
import {
  clearMuted,
  DEFAULT_WEB_CONFIG,
  formatRemaining,
  isMuted,
  muteChoices,
  parseMuteDuration,
  pruneMuted,
  resolveNotify,
  resolveThemeMode,
  setMuted,
  type MuteMap,
  type Prefs,
} from "../src/lib";

const NOW = 1_700_000_000_000;

test("parseMuteDuration maps tokens to epoch ms, forever to null, unknown to undefined", () => {
  expect(parseMuteDuration("5m", NOW)).toBe(NOW + 5 * 60_000);
  expect(parseMuteDuration("15m", NOW)).toBe(NOW + 15 * 60_000);
  expect(parseMuteDuration("1h", NOW)).toBe(NOW + 3_600_000);
  expect(parseMuteDuration("8h", NOW)).toBe(NOW + 8 * 3_600_000);
  expect(parseMuteDuration("1d", NOW)).toBe(NOW + 86_400_000);
  expect(parseMuteDuration("1w", NOW)).toBe(NOW + 7 * 86_400_000);
  expect(parseMuteDuration("forever", NOW)).toBeNull();
  expect(parseMuteDuration("2s", NOW)).toBeUndefined();
  expect(parseMuteDuration("", NOW)).toBeUndefined();
  expect(parseMuteDuration("0m", NOW)).toBeUndefined();
  expect(parseMuteDuration("nope", NOW)).toBeUndefined();
});

test("isMuted treats null and future as muted, past and missing as unmuted", () => {
  const map: MuteMap = { forever: null, future: NOW + 1000, edge: NOW, past: NOW - 1 };
  expect(isMuted(map, "forever", NOW)).toBe(true);
  expect(isMuted(map, "future", NOW)).toBe(true);
  expect(isMuted(map, "edge", NOW)).toBe(false);
  expect(isMuted(map, "past", NOW)).toBe(false);
  expect(isMuted(map, "missing", NOW)).toBe(false);
  expect(isMuted({}, "x", NOW)).toBe(false);
});

test("pruneMuted drops expired entries, keeps null and future, and does not mutate", () => {
  const map: MuteMap = { forever: null, future: NOW + 1, edge: NOW, past: NOW - 5 };
  const out = pruneMuted(map, NOW);
  expect(out).toEqual({ forever: null, future: NOW + 1 });
  expect(map).toEqual({ forever: null, future: NOW + 1, edge: NOW, past: NOW - 5 });
});

test("setMuted prunes then copies and sets; clearMuted removes the key", () => {
  const map: MuteMap = { past: NOW - 1, keep: null };
  const next = setMuted(map, "view", NOW + 5000, NOW);
  expect(next).toEqual({ keep: null, view: NOW + 5000 });
  expect(map).toEqual({ past: NOW - 1, keep: null });
  expect(clearMuted(next, "keep")).toEqual({ view: NOW + 5000 });
  expect(setMuted(next, "view", null, NOW)).toEqual({ keep: null, view: null });
});

test("muteChoices drops unknown tokens and labels the configured ones", () => {
  const choices = muteChoices(["5m", "15m", "1h", "8h", "1d", "1w", "forever", "bogus"], NOW);
  expect(choices.map((c) => c.token)).toEqual(["5m", "15m", "1h", "8h", "1d", "1w", "forever"]);
  expect(choices.find((c) => c.token === "forever")).toEqual({ token: "forever", label: "Until I unmute", until: null });
  expect(choices.find((c) => c.token === "5m")).toEqual({ token: "5m", label: "5 minutes", until: NOW + 300_000 });
  expect(choices.find((c) => c.token === "1h")).toEqual({ token: "1h", label: "1 hour", until: NOW + 3_600_000 });
  expect(choices.find((c) => c.token === "8h")?.label).toBe("8 hours");
  expect(choices.find((c) => c.token === "1w")?.label).toBe("1 week");
  expect(DEFAULT_WEB_CONFIG.muteDurations).toEqual(["5m", "15m", "1h", "8h", "1d", "1w", "forever"]);
});

test("formatRemaining formats counts and forever", () => {
  expect(formatRemaining(null, NOW)).toBe("Until you unmute");
  expect(formatRemaining(NOW + 4 * 60_000, NOW)).toBe("4m left");
  expect(formatRemaining(NOW + 3 * 3_600_000, NOW)).toBe("3h left");
  expect(formatRemaining(NOW + 2 * 86_400_000, NOW)).toBe("2d left");
});

test("resolveThemeMode and resolveNotify fall back to config defaults and honour prefs", () => {
  const empty: Prefs = { mutedViews: {}, mutedAgents: {}, viewNotify: {} };
  expect(resolveThemeMode(empty, DEFAULT_WEB_CONFIG)).toBe("system");
  expect(resolveThemeMode({ ...empty, themeMode: "dark" }, DEFAULT_WEB_CONFIG)).toBe("dark");
  expect(resolveNotify(empty, DEFAULT_WEB_CONFIG)).toEqual({ mode: "system", trigger: "any", muted: false });
  expect(resolveNotify({ ...empty, notifyMode: "sound", notifyTrigger: "direct", muted: true }, DEFAULT_WEB_CONFIG)).toEqual({
    mode: "sound",
    trigger: "direct",
    muted: true,
  });
});
