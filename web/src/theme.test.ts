import { describe, expect, it } from "vitest";
import { TONES, cssVariablesResolver, theme, tonePalette } from "./theme";

describe("theme", () => {
  it("uses the accent as its primary colour: #1a56a6 in light mode, #82b6ee in dark mode", () => {
    expect(theme.primaryColor).toBe("accent");
    expect(theme.primaryShade).toEqual({ light: 6, dark: 6 });
    expect(theme.colors?.accentLight?.[6]).toBe("#1a56a6");
    expect(theme.colors?.accentDark?.[6]).toBe("#82b6ee");
  });

  it("has radii of 4, 6 and 8px", () => {
    expect(theme.radius).toEqual({ sm: "4px", md: "6px", lg: "8px" });
    expect(theme.defaultRadius).toBe("md");
  });

  it("gives back each tone's soft ground in dark mode, where Mantine halves shade 9", () => {
    // accent-soft in dark mode is #1f3044: shade 9 must be twice each channel.
    expect(tonePalette("accent", "dark")[9]).toBe("#3e6088");
    for (const tone of TONES) expect(tonePalette(tone, "light")).toHaveLength(10);
  });

  it("writes the app's tokens for both schemes", () => {
    const vars = cssVariablesResolver(theme as never);
    expect(vars.light["--accent"]).toBe("#1a56a6");
    expect(vars.dark["--accent"]).toBe("#82b6ee");
    expect(vars.dark["--bg"]).toBe("#131416");
  });
});
