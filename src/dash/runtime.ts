/**
 * The dash child's state: the bridge's public camera list and status, the settings file, and
 * (later tasks) the probe, status, weather and photo loops. Builds /api/config and /api/state.
 */

import * as path from "path";
import { DashBridgeInfo, DashCamera } from "./ipc";
import { DashSettings, loadSettings, effectiveCameras } from "./settings";
import { PublicConfig } from "./server";
import { Logger } from "../logger";
import { tcpProbe, ServiceWatcher, LightNode } from "./services";
import { PhotoLibrary } from "./photos";
import { listFonts, fontOut } from "./fonts";
import { Weather, FetchJson, defaultFetchJson, resolveLocation, fetchWeather } from "./weather";
import { PulseStore, BuildWatch, PulseApi, makePulseApi, viewOf } from "./pulse";
import { BUILD_STRING } from "../version";
import { CamGrace } from "./camGrace";

export interface CamState { up: boolean; reason: string | null; since: number }
/** The cameras that have been offline for the whole grace, by camera name: what the bridge turns into Home's fault flag (#113). */
export type CamReach = Record<string, { since: number; reason: string }>;

/** Where the token for the token switch lives (a secrets file, read on every call), unless the environment moves it. */
export const PULSE_TOKEN_FILE_DEFAULT = "/run/secrets/dash_pulse_token";

export interface DashRuntimeOptions {
  dir: string; title: string; env: "prod" | "test"; adminPort: number; log: Logger;
  /** The admin pane's base URL when it isn't this host (UNSCRYPTED_ADMIN_URL), else null; plus why a bad one was ignored. */
  adminUrl?: string | null; adminUrlError?: string | null;
  /** The new-build switch's token file (UNSCRYPTED_DASH_PULSE_TOKEN_FILE). Default /run/secrets/dash_pulse_token. */
  pulseTokenFile?: string;
  /** Tests: how a camera's RTSP port is checked (null = answering, else the plain reason) and what time it is. */
  probe?: (host: string, port: number) => Promise<string | null>;
  now?: () => number;
}

export class DashRuntime {
  cameras: DashCamera[] = [];
  /** False until the bridge's first camera list arrives (#53): the video path says "starting", not "not in config.json". */
  camerasLoaded = false;
  bridge: DashBridgeInfo | null = null;
  settings: DashSettings;
  settingsWarning: string | null;
  settingsMtime: number;
  readonly settingsFile: string;
  /** Per camera (keyed by its main stream name): can we reach its RTSP port? Only after the grace says it can't (#113). */
  private camState = new Map<string, CamState>();
  /** Camera name -> since/why, for the cameras offline past the grace (the bridge shows these to Home as a fault, #113). */
  private reach: CamReach = {};
  private readonly grace = new CamGrace(() => this.settings.offlineGraceSeconds * 1000);
  /** The service-light tree from the last status round, and when it finished (null = not yet). */
  services: LightNode[] = [];
  servicesAt: number | null = null;
  private watcher = new ServiceWatcher();
  /** The new-build pulses (#103): pulse.json, the build pages' reads, and the token switch's calls. */
  readonly pulse: PulseStore;
  private buildWatch: BuildWatch;
  private pulseCalls: PulseApi;
  /** The last good forecast stays up through a failure; the error line says how old it is. */
  weather: Weather | null = null;
  weatherError: string | null = null;
  weatherErrorSince: number | null = null;
  readonly photos: PhotoLibrary;
  get photoCacheDir(): string { return path.join(this.o.dir, "cache", "icloud"); }
  private wxLoc: { key: string; loc: { lat: number; lon: number; label: string } | null } | null = null;

  constructor(private readonly o: DashRuntimeOptions) {
    this.settingsFile = path.join(o.dir, "settings.json");
    this.photos = new PhotoLibrary(undefined, undefined, (m) => o.log.warn(m));
    const s = loadSettings(this.settingsFile);
    this.settings = s.settings; this.settingsWarning = s.warning; this.settingsMtime = s.mtimeMs;
    if (s.warning) o.log.warn(s.warning);
    for (const m of s.migrated) o.log.info(`dashboard settings: ${m}`);
    this.pulse = new PulseStore(path.join(o.dir, "pulse.json"));
    if (this.pulse.warning) o.log.warn(this.pulse.warning);
    this.buildWatch = new BuildWatch(this.pulse, o.log);
    this.pulseCalls = makePulseApi({ store: this.pulse, tree: () => this.settings.services, tokenFile: o.pulseTokenFile ?? PULSE_TOKEN_FILE_DEFAULT,
      log: o.log, changed: () => { this.services = this.withPulse(this.services); } });
  }

  /** The token switch and the open clear, for the dash server. */
  pulseApi(): PulseApi { return this.pulseCalls; }

  /** Each light with its pulse and its build-page error, read fresh from pulse.json (the light checks don't touch these). */
  private withPulse(nodes: LightNode[]): LightNode[] {
    return nodes.map((n) => ({
      ...n,
      pulse: viewOf(this.pulse.get(n.id)),
      buildError: this.buildWatch.errorFor(n.id),
      children: this.withPulse(n.children),
    }));
  }

  /** Re-reads settings.json if its mtime changed. Returns true when it changed. */
  reloadSettingsIfChanged(statMtime: number): boolean {
    if (statMtime === this.settingsMtime) return false;
    const s = loadSettings(this.settingsFile);
    this.settings = s.settings; this.settingsWarning = s.warning; this.settingsMtime = s.mtimeMs;
    if (s.warning) this.o.log.warn(s.warning); else this.o.log.info("dashboard settings changed; reloaded");
    for (const m of s.migrated) this.o.log.info(`dashboard settings: ${m}`);
    return true;
  }

  shown(): { cam: DashCamera; label: string; stream: string; which: "main" | "sub" }[] {
    return effectiveCameras(this.settings, this.cameras.map((c) => c.name))
      .filter((p) => p.shown && !p.missing)
      .map((p) => {
        const cam = this.cameras.find((c) => c.name === p.camera)!;
        const sub = p.stream === "sub" && cam.sub !== null;
        return { cam, label: p.label, stream: sub ? cam.sub! : cam.main, which: sub ? "sub" : "main" };
      });
  }

  /**
   * TCP-probe every camera's RTSP port (the shown ones for the wall, and the rest so Home's fault flag
   * covers every camera). Never throws; a reason never names an address. A missed check is only a blip
   * until the camera has been unanswered for the whole grace (#113): the tile's state changes then, not before.
   */
  async probeCameras(): Promise<void> {
    const probe = this.o.probe ?? tcpProbe;
    const now = this.o.now ?? Date.now;
    const verdicts = await Promise.all(this.cameras.map(async (cam) => {
      const why = cam.probe ? await probe(cam.probe.host, cam.probe.port) : "the camera's address in config.json can't be read";
      const reason = why === null ? null : cam.probe ? `Camera not answering at its RTSP port (${why})` : `Camera can't be checked: ${why}`;
      return [cam, this.grace.observe(cam.main, reason, now())] as const;
    }));
    const next = new Map<string, CamState>();
    const reach: CamReach = {};
    for (const [cam, v] of verdicts) {
      if (v.state === "checking") continue;   // nothing known yet: the tile keeps saying "checking"
      next.set(cam.main, { up: v.state === "up", reason: v.reason, since: v.since });
      if (v.state === "down") reach[cam.name] = { since: v.since, reason: v.reason ?? "the camera isn't answering" };
    }
    this.camState = next;
    this.reach = reach;
    this.grace.keepOnly(new Set(this.cameras.map((c) => c.main)));
  }

  /** The cameras offline past the grace, by camera name. Sent to the bridge after every round (#113). */
  reachReport(): CamReach { return { ...this.reach }; }

  /** One round of service checks. Never throws (every check turns its failure into a reason). */
  async pollServices(): Promise<void> {
    const [tree] = await Promise.all([
      this.watcher.poll(this.settings.services, () => this.bridge),
      this.buildWatch.round(this.settings.services, Date.now()),   // never throws; its reasons go on the node
    ]);
    this.services = this.withPulse(tree);
    this.servicesAt = Date.now();
  }

  /** One weather round. Returns the seconds until the next one (60 after an error or with no place). Never throws. */
  async refreshWeather(fetchJson: FetchJson = defaultFetchJson): Promise<number> {
    const w = this.settings.weather;
    const key = JSON.stringify([w.place, w.lat, w.lon]);
    const fail = (msg: string) => {
      if (this.weatherError === null || this.weatherErrorSince === null) this.weatherErrorSince = Date.now();
      this.weatherError = msg;
    };
    try {
      if (!this.wxLoc || this.wxLoc.key !== key) {
        this.wxLoc = null;
        if (this.weather && this.weather.place !== w.place) this.weather = null;   // don't show the old town's weather
        this.wxLoc = { key, loc: await resolveLocation(w, fetchJson) };
      }
      const loc = this.wxLoc.loc;
      if (!loc) {
        this.weather = null; this.weatherErrorSince = null;
        this.weatherError = "No weather place is set. Add one in the dashboard settings (admin password needed).";
        return 60;
      }
      this.weather = { ...(await fetchWeather(loc.lat, loc.lon, w.unit, fetchJson)), place: loc.label };
      this.weatherError = null; this.weatherErrorSince = null;
      return Math.max(60, w.refreshSeconds || 600);
    } catch (err) {
      const msg = (err as Error).message;
      fail(`${msg}. Retrying every minute.`);
      this.o.log.warn(`weather: ${msg} (retrying in 60 s)`);
      return 60;
    }
  }

  photoList(): { items: { id: string; v: number }[]; album: string; rotateSeconds: number; error: string | null } {
    return { ...this.photos.list(), rotateSeconds: this.settings.photos.rotateSeconds };
  }

  allowedStreams(): Set<string> {
    const s = new Set<string>();
    for (const c of this.cameras) { s.add(c.main); if (c.sub) s.add(c.sub); }
    return s;
  }

  /** Font output for the page, plus a plain warning for each font that couldn't be used. */
  private fonts(): { ui: unknown; clock: unknown; notices: string[] } {
    const l = listFonts(path.join(this.o.dir, "fonts"));
    const ui = fontOut(this.settings.fonts.ui, "ui", l.fonts);
    const clock = fontOut(this.settings.fonts.clock, "clock", l.fonts);
    return { ui: ui.out, clock: clock.out, notices: [l.warning, ui.warning, clock.warning].filter((x): x is string => Boolean(x)) };
  }

  publicConfig(): PublicConfig {
    const s = this.settings;
    const f = this.fonts();
    return {
      title: this.o.title, env: this.o.env, adminPort: this.o.adminPort, build: BUILD_STRING,
      // The kiosk's Settings button. null = the page works it out (this host, the admin port).
      settingsUrl: this.o.adminUrl ? `${this.o.adminUrl}/dash-settings?from=dash` : null,
      idleSeconds: s.idleSeconds, pollSeconds: s.pollSeconds, reloadMinutes: s.reloadMinutes, offlineGraceSeconds: s.offlineGraceSeconds,
      cameras: this.shown().map((x) => ({ id: x.cam.main, label: x.label, stream: x.stream, which: x.which })),
      fonts: { ui: f.ui, clock: f.clock },
      glow: { intensity: s.glow.intensity, size: s.glow.size },
      pulse: { speed: s.pulse.speed, strength: s.pulse.strength },
      speedPlan: s.speed.planMbit,
    };
  }

  state(): Record<string, unknown> {
    // Only the cameras on the wall: the open API doesn't list the ones switched off here.
    const shown = new Set(this.shown().map((x) => x.cam.main));
    return { updated: Date.now(), settingsVersion: this.settingsMtime, settingsWarning: this.settingsWarning,
      bridgeKnown: this.bridge !== null, go2rtc: this.bridge?.go2rtc ?? null,
      cameras: Object.fromEntries([...this.camState].filter(([k]) => shown.has(k))),
      services: this.services, servicesAt: this.servicesAt,
      weather: this.weather, weatherError: this.weatherError, weatherErrorSince: this.weatherErrorSince,
      notices: [...(this.o.adminUrlError ? [this.o.adminUrlError] : []), ...(this.pulse.warning ? [this.pulse.warning] : []), ...this.fonts().notices] };
  }
}
