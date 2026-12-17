import {
  Alert,
  Badge,
  Button,
  Table,
  createTheme,
  localStorageColorSchemeManager,
  virtualColor,
  type CSSVariablesResolver,
  type MantineColorsTuple,
} from "@mantine/core";

/**
 * The shipyard's colours, one table per scheme. They were the `:root` tokens of styles.css and its
 * dark block; the resolver below writes them back as the same CSS variables (`--bg`, `--accent`…)
 * for whichever scheme Mantine has set, so the app's own CSS follows the light/dark switch.
 */
export const TOKENS = {
  light: {
    bg: "#f7f6f3",
    surface: "#ffffff",
    "surface-2": "#efeeea",
    border: "#dddbd5",
    "border-strong": "#bfbcb4",
    text: "#1a1a17",
    muted: "#5c5d5a",
    accent: "#1a56a6",
    "accent-hover": "#154689",
    "accent-text": "#ffffff",
    "accent-soft": "#e6eef8",
    ok: "#17663a",
    "ok-soft": "#e4f2e9",
    warn: "#855000",
    "warn-soft": "#faefd8",
    danger: "#9e2828",
    "danger-soft": "#fae6e3",
    "fam-memory": "#7a2e9e",
    "fam-memory-soft": "#f3e8f8",
    "fam-policy": "#5c6b10",
    "fam-policy-soft": "#eff2db",
    "fam-spec": "#a02d6e",
    "fam-spec-soft": "#f9e6f0",
    "fam-change": "#0c6b70",
    "fam-change-soft": "#dff2f2",
    "fam-budget": "#4338a8",
    "fam-budget-soft": "#ebe9fa",
  },
  dark: {
    bg: "#131416",
    surface: "#1b1d20",
    "surface-2": "#25282c",
    border: "#33373d",
    "border-strong": "#4d525a",
    text: "#e8e8e6",
    muted: "#a3a8ae",
    accent: "#82b6ee",
    "accent-hover": "#a2c9f3",
    "accent-text": "#0e141b",
    "accent-soft": "#1f3044",
    ok: "#7fcf9f",
    "ok-soft": "#1a3125",
    warn: "#e8b55e",
    "warn-soft": "#382c15",
    danger: "#f09a94",
    "danger-soft": "#3d211f",
    "fam-memory": "#d1a3ec",
    "fam-memory-soft": "#33223f",
    "fam-policy": "#c6d36c",
    "fam-policy-soft": "#2a2e14",
    "fam-spec": "#ee9bc9",
    "fam-spec-soft": "#3a1f2f",
    "fam-change": "#6fd0d3",
    "fam-change-soft": "#163234",
    "fam-budget": "#aaa4f2",
    "fam-budget-soft": "#25233f",
  },
} as const;

type Scheme = keyof typeof TOKENS;
type Token = keyof (typeof TOKENS)["light"];

/** The tones a Mantine component can take: the accent, ok, warn, danger, a neutral, and the review families. */
export const TONES = ["accent", "ok", "warn", "danger", "neutral", "memory", "policy", "spec", "change", "budget"] as const;
export type Tone = (typeof TONES)[number];

/** The token a tone's colour and its soft ground are read from. */
const TONE_TOKEN: Record<Tone, { tone: Token; hover: Token; soft: Token }> = {
  accent: { tone: "accent", hover: "accent-hover", soft: "accent-soft" },
  ok: { tone: "ok", hover: "ok", soft: "ok-soft" },
  warn: { tone: "warn", hover: "warn", soft: "warn-soft" },
  danger: { tone: "danger", hover: "danger", soft: "danger-soft" },
  neutral: { tone: "muted", hover: "text", soft: "surface-2" },
  memory: { tone: "fam-memory", hover: "fam-memory", soft: "fam-memory-soft" },
  policy: { tone: "fam-policy", hover: "fam-policy", soft: "fam-policy-soft" },
  spec: { tone: "fam-spec", hover: "fam-spec", soft: "fam-spec-soft" },
  change: { tone: "fam-change", hover: "fam-change", soft: "fam-change-soft" },
  budget: { tone: "fam-budget", hover: "fam-budget", soft: "fam-budget-soft" },
};

/** Twice each channel: Mantine's dark "light" ground is shade 9 darkened by half, which gives back the soft token. */
function doubled(hex: string): string {
  return `#${[1, 3, 5].map((i) => Math.min(255, parseInt(hex.slice(i, i + 2), 16) * 2).toString(16).padStart(2, "0")).join("")}`;
}

/**
 * A ten-shade palette placed so Mantine reads the tokens back: with the primary shade at 6, `filled`
 * is the tone and its hover the hover token; the `light` variant is the soft ground with the tone as
 * text, in both schemes.
 */
export function tonePalette(tone: Tone, scheme: Scheme): MantineColorsTuple {
  const t = TOKENS[scheme];
  const { tone: main, hover, soft } = TONE_TOKEN[tone];
  return scheme === "light"
    ? [t[soft], t[soft], t[soft], t[main], t[main], t[main], t[main], t[hover], t[hover], t[main]]
    : [t[main], t[main], t[main], t[main], t[main], t[main], t[main], t[hover], t[hover], doubled(t[soft])];
}

const toneColors = Object.fromEntries(
  TONES.flatMap((tone) => [
    [tone, virtualColor({ name: tone, light: `${tone}Light`, dark: `${tone}Dark` })],
    [`${tone}Light`, tonePalette(tone, "light")],
    [`${tone}Dark`, tonePalette(tone, "dark")],
  ]),
) as Record<string, MantineColorsTuple>;

const SYSTEM_FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const MONO_FONT = 'ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace';

export const theme = createTheme({
  primaryColor: "accent",
  primaryShade: { light: 6, dark: 6 },
  autoContrast: true,
  white: TOKENS.light.surface,
  black: TOKENS.light.text,
  colors: {
    ...toneColors,
    // Mantine's neutrals, taken from the warm greys of the tokens.
    gray: ["#f7f6f3", "#efeeea", "#e6e4df", "#dddbd5", "#bfbcb4", "#9a978f", "#5c5d5a", "#46463f", "#2e2e2a", "#1a1a17"],
    dark: ["#e8e8e6", "#c5c8cc", "#a3a8ae", "#7b8087", "#4d525a", "#33373d", "#25282c", "#1b1d20", "#131416", "#0e0f10"],
  },
  radius: { sm: "4px", md: "6px", lg: "8px" },
  defaultRadius: "md",
  fontFamily: SYSTEM_FONT,
  fontFamilyMonospace: MONO_FONT,
  headings: { fontFamily: SYSTEM_FONT, fontWeight: "650" },
  components: {
    // Badges keep their words as written: a tier or status is read, never only seen as a colour.
    Badge: Badge.extend({
      defaultProps: { variant: "light", radius: "sm" },
      styles: { root: { textTransform: "none", fontWeight: 550, letterSpacing: 0 } },
    }),
    Button: Button.extend({ styles: { root: { fontWeight: 550 } } }),
    Alert: Alert.extend({ defaultProps: { variant: "light" } }),
    Table: Table.extend({ defaultProps: { verticalSpacing: "sm", highlightOnHover: true } }),
  },
});

/** Mantine's own surfaces and texts, and the app's tokens, for each scheme. */
export const cssVariablesResolver: CSSVariablesResolver = () => {
  const scheme = (s: Scheme) => ({
    "--mantine-color-body": TOKENS[s].surface,
    "--mantine-color-text": TOKENS[s].text,
    "--mantine-color-dimmed": TOKENS[s].muted,
    "--mantine-color-default-border": TOKENS[s]["border-strong"],
    "--mantine-color-placeholder": TOKENS[s].muted,
    ...Object.fromEntries(Object.entries(TOKENS[s]).map(([name, value]) => [`--${name}`, value])),
  });
  return { variables: {}, light: scheme("light"), dark: scheme("dark") };
};

/** The light/dark choice, kept in this browser once the switch is used. Until then the app follows the OS. */
export const colorSchemeManager = localStorageColorSchemeManager({ key: "shipyard.colorScheme" });
