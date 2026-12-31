/**
 * The printer dashboard, running in the host's sandboxed iframe (MCP Apps). printer_status and
 * show_dashboard open it with their result; refreshing, camera pictures and the light go through
 * the same tools (printer_status, camera_snapshot, set_light) with app.callServerTool.
 *
 * Bundled with the App bridge into one HTML file by scripts/build-dashboard.ts: hosts block
 * scripts from other origins. Every text from a printer is set with textContent, never as HTML.
 */
import {
  App,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";

interface Filament {
  slot: string;
  type: string;
  name?: string;
  color?: string;
  remaining_percent?: number;
  remaining_g?: number;
  active?: true;
}
interface Status {
  state: string;
  note?: string;
  job?: string;
  last_job?: string;
  calibration?: { step?: number; steps?: number };
  stage?: string;
  progress_percent?: number;
  layer?: string;
  remaining_min?: number;
  finishes_at?: string;
  speed?: string;
  nozzle_c?: { now: number; target: number };
  bed_c?: { now: number; target: number };
  chamber_c?: number;
  nozzle?: string;
  fans_percent?: { part?: number; aux?: number; chamber?: number };
  filaments?: Filament[];
  ams?: { unit: string; humidity_percent?: number; humidity_level?: number; temp_c?: number }[];
  nozzles?: { side: string; temp_c?: { now: number; target: number } }[];
  errors?: string[];
  notices?: string[];
  light?: string;
  skipped_objects?: number[];
}
interface PrinterState {
  name: string;
  model?: string;
  note?: string;
  camera: string;
  moved_to?: string;
  status?: Status;
  error?: string;
}

const AUTO_MS = 15_000;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const grid = $<HTMLDivElement>("grid");
const message = $<HTMLDivElement>("message");
const whenEl = $<HTMLSpanElement>("when");
const titleEl = $<HTMLElement>("title");
const refreshBtn = $<HTMLButtonElement>("refresh");
const autoBox = $<HTMLInputElement>("auto");

const app = new App({ name: "Bambu Lab dashboard", version: "1.0.0" }, {});
let only: string | undefined;
let states: PrinterState[] = [];
let allowControl = false;
const pictures = new Map<string, { src: string; at: string }>();
const busy = new Set<string>();
let refreshing = false;
let timer: ReturnType<typeof setInterval> | undefined;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  cls?: string,
  text?: string,
  ...children: (Node | null | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  for (const c of children) if (c) node.append(c);
  return node;
}

function pill(s: PrinterState): HTMLElement {
  if (s.error) return el("span", "pill error", "offline");
  const state = s.status?.state ?? "UNKNOWN";
  const map: Record<string, [string, string]> = {
    RUNNING: ["printing", "printing"],
    PREPARE: ["printing", "preparing"],
    SLICING: ["printing", "slicing"],
    PAUSE: ["paused", "paused"],
    FINISH: ["done", "finished"],
    FAILED: ["error", "failed"],
    IDLE: ["", "idle"],
  };
  const [cls, label] = map[state] ?? ["", state.toLowerCase()];
  return el("span", `pill ${cls}`, label);
}

const temp = (label: string, t?: { now: number; target: number }) =>
  t
    ? el(
        "span",
        undefined,
        `${label} `,
        el("b", undefined, `${Math.round(t.now)}°`),
        t.target ? document.createTextNode(` / ${Math.round(t.target)}°`) : null,
      )
    : null;

function card(s: PrinterState): HTMLElement {
  const c = el("div", "card");
  c.append(
    el(
      "div",
      "head",
      undefined,
      el("b", undefined, s.name),
      el("span", "model", [s.model, s.note].filter(Boolean).join(" · ")),
      pill(s),
    ),
  );
  if (s.error) {
    c.append(el("div", "note", s.error));
  } else if (s.status) {
    const st = s.status;
    const job = st.job ?? st.last_job;
    const cal = st.calibration;
    if (cal) c.append(el("div", "job", `Calibrating${cal.step ? `, step ${cal.step} of ${cal.steps}` : ""}`));
    else if (job) c.append(el("div", "job", st.job ? job : `Last: ${job}`));
    if (st.progress_percent !== undefined && st.job) {
      const bar = el("div", "bar");
      const fill = el("i");
      fill.style.width = `${Math.max(0, Math.min(100, st.progress_percent))}%`;
      bar.append(fill);
      c.append(
        el(
          "div",
          "row",
          undefined,
          el("span", undefined, `${st.progress_percent} %${st.layer ? ` · layer ${st.layer}` : ""}`),
          el(
            "span",
            undefined,
            st.remaining_min !== undefined
              ? `${st.remaining_min} min · ~${st.finishes_at?.slice(11) ?? ""}`
              : "",
          ),
        ),
        bar,
      );
    }
    if (st.stage && st.stage !== "printing") c.append(el("div", "stage", st.stage));
    const temps = el(
      "div",
      "temps",
      undefined,
      ...(st.nozzles?.length
        ? st.nozzles.map((n) => temp(n.side === "left" ? "Left nozzle" : "Right nozzle", n.temp_c))
        : [temp("Nozzle", st.nozzle_c)]),
      temp("Bed", st.bed_c),
      st.chamber_c
        ? el("span", undefined, "Chamber ", el("b", undefined, `${Math.round(st.chamber_c)}°`))
        : null,
    );
    if (temps.childNodes.length) c.append(temps);
    const metaParts: string[] = [];
    if (st.nozzle) metaParts.push(`Nozzle ${st.nozzle}`);
    if (st.speed && st.speed !== "standard") metaParts.push(`speed ${st.speed}`);
    if (st.fans_percent) {
      const fans = (
        [
          ["part", st.fans_percent.part],
          ["aux", st.fans_percent.aux],
          ["chamber", st.fans_percent.chamber],
        ] as const
      )
        .filter(([, v]) => v !== undefined && v > 0)
        .map(([k, v]) => `${k} ${v} %`);
      if (fans.length) metaParts.push(`fans ${fans.join(", ")}`);
    }
    if (metaParts.length) c.append(el("div", "meta", metaParts.join(" · ")));
    if (s.moved_to) c.append(el("div", "note", `Found at ${s.moved_to} (update host in printers.json)`));
    if (st.filaments?.length) {
      const spools = el("div", "spools");
      for (const f of st.filaments) {
        const sw = el("span", "swatch");
        if (f.color && /^#[0-9a-f]{6}$/i.test(f.color)) sw.style.background = f.color;
        else sw.classList.add("clear");
        const chip = el(
          "span",
          `spool${f.active ? " active" : ""}`,
          undefined,
          sw,
          el("span", undefined, f.name ?? f.type),
          f.remaining_percent !== undefined ? el("span", "rest", `${f.remaining_percent} %`) : null,
        );
        chip.title = `${f.slot}: ${[f.type, f.name, f.color].filter(Boolean).join(" ")}${f.remaining_g !== undefined ? `, about ${f.remaining_g} g left` : ""}`;
        spools.append(chip);
      }
      c.append(spools);
    }
    if (st.ams?.length) {
      const units = st.ams.map((u) =>
        [
          u.unit,
          u.humidity_percent !== undefined
            ? `${u.humidity_percent} % humidity`
            : u.humidity_level !== undefined && `dryness ${u.humidity_level}/5`,
          u.temp_c !== undefined && `${u.temp_c}°`,
        ]
          .filter(Boolean)
          .join(" · "),
      );
      c.append(el("div", "ams", units.join("\n")));
    }
    if (st.skipped_objects?.length)
      c.append(el("div", "meta", `Skipped objects: ${st.skipped_objects.join(", ")}`));
    if (st.errors?.length) {
      const box = el("div", "errors");
      for (const err of st.errors) {
        const line = el("div", "err-line", err);
        const hms = /\bHMS\s+([0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4})\b/i.exec(err)?.[1];
        if (hms) {
          const code = hms.replaceAll("-", "_").toUpperCase();
          const link = el("button", "wiki-btn", "Wiki ↗");
          link.type = "button";
          link.onclick = () =>
            void app
              .openLink({ url: `https://wiki.bambulab.com/en/x1/troubleshooting/hmscode/${code}` })
              .catch(() => undefined);
          line.append(document.createTextNode(" "), link);
        }
        box.append(line);
      }
      c.append(box);
    }
    if (st.notices?.length) c.append(el("div", "note", st.notices.join("\n")));
    if (st.note) c.append(el("div", "note", st.note));
  }

  const pic = pictures.get(s.name);
  if (pic) {
    const img = el("img");
    img.src = pic.src;
    img.alt = `Camera of ${s.name}`;
    c.append(el("div", "cam", undefined, img, el("span", undefined, pic.at)));
  }

  if (!s.error) {
    const actions = el("div", "actions");
    const lightOn = s.status?.light === "on";
    if (s.camera !== "none") {
      const cam = el("button", undefined, pic ? "New picture" : "Camera");
      cam.disabled = busy.has(`${s.name}:cam`);
      cam.onclick = () => void snapshot(s.name, false);
      actions.append(cam);
      if (s.status?.light === "off") {
        const lit = el("button", undefined, "Camera + light");
        lit.disabled = busy.has(`${s.name}:cam`) || busy.has(`${s.name}:light`);
        lit.onclick = () => void snapshot(s.name, true);
        actions.append(lit);
      }
    }
    const light = el("button", undefined, lightOn ? "Light off" : "Light on");
    light.disabled = busy.has(`${s.name}:light`);
    light.onclick = () => void setLight(s.name, !lightOn);
    actions.append(light);

    const active = ["RUNNING", "PREPARE", "SLICING", "PAUSE"].includes(s.status?.state ?? "");
    if (allowControl && active) {
      const paused = s.status?.state === "PAUSE";
      const ctrl = el("button", undefined, paused ? "Resume" : "Pause");
      ctrl.disabled = busy.has(`${s.name}:ctrl`);
      ctrl.onclick = () => void controlPrint(s.name, paused ? "resume" : "pause");
      actions.append(ctrl);

      const speed = el("select");
      speed.setAttribute("aria-label", `Print speed of ${s.name}`);
      for (const lvl of ["silent", "standard", "sport", "ludicrous"] as const) {
        const opt = el("option", undefined, lvl);
        opt.value = lvl;
        if ((s.status?.speed ?? "standard") === lvl) opt.selected = true;
        speed.append(opt);
      }
      speed.disabled = busy.has(`${s.name}:speed`);
      speed.onchange = () => void setSpeed(s.name, speed.value);
      actions.append(speed);
    }
    c.append(actions);
  }
  return c;
}

function render() {
  grid.replaceChildren(...states.map(card));
  message.hidden = states.length > 0;
  titleEl.textContent = only ? `Printer ${only}` : `Printers (${states.length})`;
}

function showMessage(text: string, error = false) {
  message.hidden = false;
  message.className = error ? "msg err" : "msg";
  message.textContent = text;
}

type ToolResult = Awaited<ReturnType<App["callServerTool"]>>;
const textOf = (r: ToolResult) =>
  (r.content ?? [])
    .filter((c) => c.type === "text")
    .map((c) => ("text" in c ? c.text : ""))
    .join("\n");

function accept(r: ToolResult): boolean {
  const data = r.structuredContent as { printers?: PrinterState[]; allow_control?: boolean } | undefined;
  if (data?.printers) {
    if (typeof data.allow_control === "boolean") allowControl = data.allow_control;
    const fresh = new Map(data.printers.map((p) => [p.name, p]));
    states =
      only || states.length === 0 || data.printers.length > 1
        ? data.printers
        : states.map((s) => fresh.get(s.name) ?? s);
    whenEl.textContent = new Date().toLocaleTimeString([], {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    render();
    return true;
  }
  if (r.isError) showMessage(textOf(r) || "The call failed.", true);
  return false;
}

async function refresh(printer?: string) {
  if (refreshing) return;
  refreshing = true;
  refreshBtn.disabled = true;
  try {
    const target = printer ?? only;
    const r = await app.callServerTool({
      name: "printer_status",
      arguments: target ? { printer: target } : {},
    });
    accept(r);
  } catch (e) {
    showMessage(`Refresh failed: ${(e as Error).message}`, true);
  } finally {
    refreshing = false;
    refreshBtn.disabled = false;
  }
}

async function snapshot(name: string, withLight = false) {
  busy.add(`${name}:cam`);
  if (withLight) busy.add(`${name}:light`);
  render();
  try {
    const r = withLight
      ? await app.callServerTool({ name: "set_light", arguments: { printer: name, on: true, picture: true } })
      : await app.callServerTool({ name: "camera_snapshot", arguments: { printer: name } });
    const img = (r.content ?? []).find((c) => c.type === "image") as
      | { data: string; mimeType: string }
      | undefined;
    if (img)
      pictures.set(name, {
        src: `data:${img.mimeType};base64,${img.data}`,
        at: new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      });
    else showMessage(textOf(r) || "No picture.", true);
  } catch (e) {
    showMessage(`Camera failed: ${(e as Error).message}`, true);
  } finally {
    busy.delete(`${name}:cam`);
    if (withLight) busy.delete(`${name}:light`);
    render();
  }
}

async function setLight(name: string, on: boolean) {
  busy.add(`${name}:light`);
  render();
  try {
    const r = await app.callServerTool({ name: "set_light", arguments: { printer: name, on } });
    if (r.isError) showMessage(textOf(r), true);
    // The report can show the old state for a moment.
    const s = states.find((x) => x.name === name);
    if (s?.status && !r.isError) s.status.light = on ? "on" : "off";
  } catch (e) {
    showMessage(`Light failed: ${(e as Error).message}`, true);
  } finally {
    busy.delete(`${name}:light`);
    render();
  }
}

async function controlPrint(name: string, action: "pause" | "resume") {
  busy.add(`${name}:ctrl`);
  render();
  try {
    const r = await app.callServerTool({ name: "control_print", arguments: { printer: name, action } });
    if (r.isError) showMessage(textOf(r), true);
    else {
      const s = states.find((x) => x.name === name);
      if (s?.status) s.status.state = action === "pause" ? "PAUSE" : "RUNNING";
    }
  } catch (e) {
    showMessage(`Control failed: ${(e as Error).message}`, true);
  } finally {
    busy.delete(`${name}:ctrl`);
    render();
  }
}

async function setSpeed(name: string, level: string) {
  busy.add(`${name}:speed`);
  render();
  try {
    const r = await app.callServerTool({ name: "set_speed", arguments: { printer: name, level } });
    if (r.isError) showMessage(textOf(r), true);
    else {
      const s = states.find((x) => x.name === name);
      if (s?.status) s.status.speed = level;
    }
  } catch (e) {
    showMessage(`Speed failed: ${(e as Error).message}`, true);
  } finally {
    busy.delete(`${name}:speed`);
    render();
  }
}

function applyContext(ctx: McpUiHostContext | undefined) {
  if (!ctx) return;
  if (ctx.theme) document.documentElement.classList.toggle("dark", ctx.theme === "dark");
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  const inset = ctx.safeAreaInsets;
  if (inset)
    document.body.style.padding = `${inset.top}px ${inset.right}px ${inset.bottom}px ${inset.left}px`;
}

app.ontoolinput = ({ arguments: args }) => {
  if (typeof args?.printer === "string") only = args.printer;
};
app.ontoolresult = (r) => {
  if (!accept(r) && !r.isError) void refresh();
};
app.onhostcontextchanged = (ctx) => applyContext(ctx);

refreshBtn.onclick = () => void refresh();
autoBox.onchange = () => {
  if (timer) clearInterval(timer);
  timer = autoBox.checked
    ? setInterval(() => {
        if (!document.hidden) void refresh();
      }, AUTO_MS)
    : undefined;
};
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && autoBox.checked) void refresh();
});

await app.connect();
applyContext(app.getHostContext());
