/**
 * `npm run docs:screenshots`: retakes the pictures of docs/first-project.md from the web app in
 * mock mode. It builds the web app, serves it with `SHIPYARD_MOCK=1 vite preview`, opens each page
 * in the browser the shipyard finds for screenshots (headless, over the DevTools protocol), and
 * writes docs/images/first-project/NN-<stage>.png.
 *
 * Each page is opened with `?mockStage=` (see first-project.ts): the mock answers from that
 * stage's data and freezes the clock, animations and the caret, so a rerun on the same machine
 * writes the same files. Not part of `npm test` or CI.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findBrowser } from "../../src/worker/browser";
import { FIRST_PROJECT_ID, FIRST_PROJECT_PATH, FIRST_PROJECT_REPO, IDS, type Stage } from "./first-project.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const OUT_DIR = path.join(ROOT, "docs/images/first-project");
// Not vite preview's usual 4173, so a preview already running does not answer instead.
const PORT = 4179;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const WIDTH = 1280;
const HEIGHT = 800;
export const MAX_FILE_BYTES = 400 * 1024;
export const MAX_TOTAL_BYTES = 3 * 1024 * 1024;

/** One picture: the page of a stage, clipped to every element `target` matches. */
interface Shot {
  file: string;
  stage: Stage;
  path: string;
  target: string;
  /** A CSS selector for the mock's outline (`?mockHighlight=`). */
  highlight?: string;
  /** Steps to take on the page before the picture, such as filling in a form. */
  prepare?: (page: Page) => Promise<void>;
}

const project = `/projects/${FIRST_PROJECT_ID}`;
// Every part of the page: the picture stops at the last one, not at the page's bottom padding.
const page = ".page > *";

export const SHOTS: Shot[] = [
  {
    file: "01-register.png",
    stage: "register",
    path: "/projects/new",
    // Repository, Signals, Build and checks, and What runs by itself.
    target: "form > fieldset:nth-of-type(n+4):nth-of-type(-n+7)",
    prepare: async (p) => {
      await p.type("Name", "Lantern Notes");
      await p.type("Description (optional)", "A small note-taking app: notes written in Markdown, kept in sync between a writer's devices.");
      await p.type("Owner", "Sample Owner");
      await p.type("Local checkout path (optional)", FIRST_PROJECT_PATH);
      await p.click("Add a signal");
      await p.type("Signal 1 reference", FIRST_PROJECT_REPO);
    },
  },
  { file: "02-getting-started.png", stage: "registered", path: project, target: ".getting-started", highlight: ".getting-started-step:first-child .start-job button[type=submit]" },
  { file: "03-map-pass-running.png", stage: "map-running", path: `${project}/jobs/${IDS.map}`, target: page },
  { file: "03-map-pass-review.png", stage: "map-review", path: project, target: ".getting-started", highlight: ".getting-started-step:nth-child(2) a" },
  { file: "04-area-open.png", stage: "map-review", path: `${project}/queue?kind=area`, target: page, highlight: ".queue-detail .decision" },
  { file: "05-areas-at-tier-0.png", stage: "areas-accepted", path: project, target: ".page > *:not(.mantine-Tabs-root)", highlight: ".page > .mantine-Alert-root:not(:has(.list))" },
  { file: "06-tiers-proposed.png", stage: "tiers-proposed", path: `${project}/queue?kind=tier`, target: page, highlight: ".queue-detail .evidence" },
  // The heading, the code areas and their tiers.
  { file: "07-policy-tab.png", stage: "policy", path: `${project}?tab=policy`, target: '[id$="-panel-policy"] > section > :nth-child(-n+5)' },
  {
    file: "08-spec-open-question.png",
    stage: "spec",
    path: `${project}/queue/${IDS.spec}`,
    // The title, the spec and its criteria, down to the open questions.
    target: ".queue-detail .item-badges, .queue-detail .item-title, .queue-detail article > section:nth-of-type(n+2):nth-of-type(-n+4)",
    highlight: ".queue-detail article > section:nth-of-type(4)",
  },
  { file: "09-build-running.png", stage: "build", path: `${project}/work/${IDS.work}`, target: ".page > *:not(.mantine-Tabs-root):not(:last-child)" },
  { file: "09-change-review.png", stage: "review", path: `${project}/queue/${IDS.change}`, target: ".queue-detail .change-details" },
  { file: "09-proof-of-work.png", stage: "review", path: `${project}/queue/${IDS.change}`, target: '.queue-detail section[aria-label="Proof of work"]' },
  { file: "10-merged.png", stage: "merged", path: `${project}/work/${IDS.work}`, target: ".page > *:not(.mantine-Tabs-root):not(:last-child)" },
  // The project page with no Getting started list any more.
  { file: "10-project-page.png", stage: "merged", path: project, target: ".page > *:not(.mantine-Tabs-root)" },
  { file: "11-setup.png", stage: "merged", path: "/settings?tab=setup", target: page },
];

/** One message of the DevTools protocol. */
interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { message: string };
  sessionId?: string;
}

/** A DevTools protocol connection to the browser, with Node's own WebSocket. */
class Cdp {
  private nextId = 1;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private listeners = new Set<(message: CdpMessage) => void>();

  private constructor(private socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as CdpMessage;
      const waiting = message.id === undefined ? undefined : this.pending.get(message.id);
      if (waiting) {
        this.pending.delete(message.id!);
        if (message.error) waiting.reject(new Error(message.error.message));
        else waiting.resolve(message.result);
      } else {
        for (const listener of this.listeners) listener(message);
      }
    });
  }

  static open(url: string): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => resolve(new Cdp(socket)));
      socket.addEventListener("error", () => reject(new Error(`Could not connect to the browser at ${url}.`)));
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    return new Promise((resolve, reject) => this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject }));
  }

  on(listener: (message: CdpMessage) => void): void {
    this.listeners.add(listener);
  }

  close(): void {
    this.socket.close();
  }
}

/** One tab of the browser. */
class Page {
  private inFlight = new Set<string>();
  private lastActivity = Date.now();
  private loaded = false;

  constructor(
    private cdp: Cdp,
    private sessionId: string,
  ) {
    cdp.on((message) => {
      if (message.sessionId !== sessionId) return;
      const requestId = message.params?.["requestId"] as string | undefined;
      if (message.method === "Network.requestWillBeSent" && requestId) this.inFlight.add(requestId);
      if ((message.method === "Network.loadingFinished" || message.method === "Network.loadingFailed") && requestId) this.inFlight.delete(requestId);
      if (message.method?.startsWith("Network.")) this.lastActivity = Date.now();
      if (message.method === "Page.loadEventFired") this.loaded = true;
    });
  }

  send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.sessionId);
  }

  async evaluate<T>(expression: string): Promise<T> {
    const reply = await this.send<{ result: { value?: unknown }; exceptionDetails?: { text: string; exception?: { description?: string } } }>("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text);
    return reply.result.value as T;
  }

  async open(url: string): Promise<void> {
    this.loaded = false;
    this.inFlight.clear();
    await this.send("Page.navigate", { url });
    await this.idle();
  }

  /** Waits for the load event and then 500 ms with no request in flight, the way "network idle" is usually meant. */
  async idle(): Promise<void> {
    const deadline = Date.now() + 20_000;
    while (!(this.loaded && this.inFlight.size === 0 && Date.now() - this.lastActivity >= 500)) {
      if (Date.now() > deadline) throw new Error("The page did not settle within 20 seconds.");
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Fonts, and two frames so React has painted what the last answers changed.
    await this.evaluate("document.fonts.ready.then(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))");
  }

  /** Types into the field whose label (or aria-label) is `label`, as a person would. */
  async type(label: string, text: string): Promise<void> {
    const found = await this.evaluate<boolean>(`(() => {
      const label = ${JSON.stringify(label)};
      const byLabel = [...document.querySelectorAll("label")].find((l) => l.textContent.trim() === label);
      const field = (byLabel && byLabel.htmlFor && document.getElementById(byLabel.htmlFor)) || document.querySelector('[aria-label="' + label + '"]');
      if (!field) return false;
      field.focus();
      field.select?.();
      return true;
    })()`);
    if (!found) throw new Error(`No field labelled "${label}".`);
    await this.send("Input.insertText", { text });
    await this.idle();
  }

  /** Presses the button whose text is `text`. */
  async click(text: string): Promise<void> {
    const found = await this.evaluate<boolean>(`(() => {
      const button = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(text)});
      if (!button) return false;
      button.click();
      return true;
    })()`);
    if (!found) throw new Error(`No button "${text}".`);
    await this.idle();
  }

  /** Scrolls the first element `selector` matches into view and returns the box around all of them, in page coordinates. */
  async box(selector: string): Promise<{ x: number; y: number; width: number; height: number }> {
    const box = await this.evaluate<{ x: number; y: number; width: number; height: number } | null>(`(() => {
      const elements = [...document.querySelectorAll(${JSON.stringify(selector)})];
      if (elements.length === 0) return null;
      document.activeElement?.blur?.();
      elements[0].scrollIntoView({ block: "start" });
      const rects = elements.map((e) => e.getBoundingClientRect());
      const left = Math.min(...rects.map((r) => r.left)), top = Math.min(...rects.map((r) => r.top));
      const right = Math.max(...rects.map((r) => r.right)), bottom = Math.max(...rects.map((r) => r.bottom));
      // A margin around the parts, kept inside the page so the sidebar's edge stays out.
      const pad = 12;
      const frame = (elements[0].closest(".page") ?? document.documentElement).getBoundingClientRect();
      const x0 = Math.max(frame.left, left - pad), x1 = Math.min(frame.right, right + pad);
      const y0 = Math.max(frame.top, top - pad), y1 = Math.min(frame.bottom, bottom + pad);
      return { x: Math.floor(x0 + scrollX), y: Math.floor(y0 + scrollY), width: Math.ceil(x1 - x0), height: Math.ceil(y1 - y0) };
    })()`);
    if (!box) throw new Error(`Nothing on the page matches ${selector}.`);
    return box;
  }

  async screenshot(clip: { x: number; y: number; width: number; height: number }): Promise<Buffer> {
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", {
      format: "png",
      clip: { ...clip, scale: 1 },
      captureBeyondViewport: true,
    });
    return Buffer.from(data, "base64");
  }
}

function fail(message: string): never {
  console.error(`docs:screenshots: ${message}`);
  process.exit(1);
}

async function waitForServer(url: string, server: ChildProcess): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (server.exitCode !== null) fail(`vite preview stopped with exit code ${server.exitCode}.`);
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  fail(`vite preview did not answer at ${url} within 30 seconds.`);
}

/** Starts the browser headless and returns the address of its DevTools protocol. */
function startBrowser(file: string, profile: string): Promise<{ browser: ChildProcess; url: string }> {
  const args = [
    "--headless",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    "--force-device-scale-factor=1",
    "--hide-scrollbars",
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank",
  ];
  // Its own home folder too: some systems' Chromium writes there whatever the profile.
  const browser = spawn(file, args, { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HOME: profile } });
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`The browser did not start within 20 seconds.\n${output}`)), 20_000);
    browser.stderr!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve({ browser, url: match[1]! });
      }
    });
    browser.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`The browser exited with code ${code} before it started.\n${output}`));
    });
  });
}

async function main(): Promise<void> {
  const found = findBrowser();
  if (!found.path) {
    fail(
      found.problem ??
        "No browser was found. Put chromium, chromium-browser or google-chrome on the PATH, or set SHIPYARD_BROWSER to the full path of a Chrome or Chromium program.",
    );
  }

  const build = spawnSync("npm", ["run", "web:build"], { cwd: ROOT, stdio: "inherit" });
  if (build.status !== 0) fail("npm run web:build failed.");

  const vite = path.join(ROOT, "web/node_modules/.bin/vite");
  const server = spawn(vite, ["preview", "--port", String(PORT), "--strictPort"], {
    cwd: path.join(ROOT, "web"),
    env: { ...process.env, SHIPYARD_MOCK: "1" },
    stdio: "ignore",
  });
  const profile = mkdtempSync(path.join(os.tmpdir(), "shipyard-screenshots-"));
  let browser: ChildProcess | undefined;
  let cdp: Cdp | undefined;
  try {
    await waitForServer(`${ORIGIN}/`, server);
    const started = await startBrowser(found.path, profile);
    browser = started.browser;
    cdp = await Cdp.open(started.url);
    const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const tab = new Page(cdp, sessionId);
    await tab.send("Page.enable");
    await tab.send("Network.enable");
    await tab.send("Emulation.setDeviceMetricsOverride", { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });
    await tab.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    });

    mkdirSync(OUT_DIR, { recursive: true });
    const sizes: { file: string; bytes: number }[] = [];
    for (const shot of SHOTS) {
      const [pathname, search = ""] = shot.path.split("?");
      const query = new URLSearchParams(search);
      query.set("token", "mock-token");
      query.set("mockStage", shot.stage);
      if (shot.highlight) query.set("mockHighlight", shot.highlight);
      await tab.open(`${ORIGIN}${pathname}?${query}`);
      if (shot.prepare) await shot.prepare(tab);
      const png = await tab.screenshot(await tab.box(shot.target));
      writeFileSync(path.join(OUT_DIR, shot.file), png);
      sizes.push({ file: shot.file, bytes: png.length });
      console.log(`${shot.file}  ${(png.length / 1024).toFixed(0)} KB`);
    }
    // A picture no shot writes any more would stay in git unnoticed.
    const kept = new Set(SHOTS.map((shot) => shot.file));
    for (const file of readdirSync(OUT_DIR)) if (file.endsWith(".png") && !kept.has(file)) rmSync(path.join(OUT_DIR, file));

    const total = sizes.reduce((sum, s) => sum + s.bytes, 0);
    const big = sizes.filter((s) => s.bytes > MAX_FILE_BYTES);
    if (big.length) fail(`over ${MAX_FILE_BYTES / 1024} KB: ${big.map((s) => `${s.file} (${(s.bytes / 1024).toFixed(0)} KB)`).join(", ")}.`);
    if (total >= MAX_TOTAL_BYTES) fail(`the pictures total ${(total / 1024 / 1024).toFixed(2)} MB, over the limit of 3 MB.`);
    console.log(`${sizes.length} pictures, ${(total / 1024).toFixed(0)} KB in all, in ${path.relative(ROOT, OUT_DIR)}.`);
  } finally {
    cdp?.close();
    browser?.kill();
    server.kill();
    rmSync(profile, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error: unknown) => fail(error instanceof Error ? error.message : String(error)));
}
