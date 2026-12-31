/**
 * MQTT on port 8883 (TLS, user "bblp", the access code as password): the printer's report topic
 * `device/<serial>/report` and its request topic `device/<serial>/request`.
 *
 * Standalone functions connect for one exchange and disconnect. `MqttPool` keeps an authenticated
 * connection warm for a short idle window (`DEFAULT_IDLE_MS`) so back-to-back calls and dashboard
 * refreshes reuse one TLS+MQTT session instead of repeatedly spending handshake time and printer
 * client slots.
 *
 * Configured addresses opt in to TLS verification with strictTls (identity.ts).
 */
import mqtt, { type IClientOptions, type MqttClient } from "mqtt";
import type { PrinterConfig } from "../printers.js";
import { printerTls } from "./identity.js";
import type { RawReport } from "./status.js";

export interface ExchangeOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

/** The connection broke after it was up: a command may have reached the printer, so it is not sent again. */
export class ConnectionLostError extends Error {
  override name = "ConnectionLostError";
}

type Finish<T> = (error: Error | null, value?: T) => void;
type Message = Record<string, Record<string, unknown> | undefined>;

export function abortError(): Error {
  const e = new Error("The request was cancelled.");
  e.name = "AbortError";
  return e;
}

/** Options instead of a URL: mqtt.js parses URLs with the deprecated url.parse(). */
function connection(printer: PrinterConfig): IClientOptions {
  const options = {
    protocol: "mqtts" as const,
    host: printer.host,
    port: printer.ports?.mqtt ?? 8883,
    username: "bblp",
    password: printer.access_code,
    // mqtt.js hands all options to tls.connect; its types do not know checkServerIdentity.
    ...printerTls(printer),
  };
  return options as IClientOptions;
}

/**
 * Connects, subscribes to the report topic, publishes `request` (if any) and hands every message
 * to `onMessage` until one of the handlers calls `finish`, the time is up or the signal aborts.
 */
function exchange<T>(
  printer: PrinterConfig,
  { timeoutMs, signal }: ExchangeOptions,
  handlers: {
    request?: object;
    onMessage: (message: Message, finish: Finish<T>) => void;
    onTimeout: (connected: boolean, finish: Finish<T>) => void;
  },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let connected = false;
    let done = false;
    const client = mqtt.connect({
      ...connection(printer),
      reconnectPeriod: 0,
      // A printer on the LAN answers in well under a second.
      connectTimeout: Math.min(4000, timeoutMs),
    });
    const onAbort = () => finish(abortError());
    const finish: Finish<T> = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      client.end(true);
      if (error) reject(error);
      else resolve(value as T);
    };
    const timer = setTimeout(() => handlers.onTimeout(connected, finish), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    client.on("connect", () => {
      connected = true;
      client.subscribe(`device/${printer.serial}/report`, (error) => {
        if (error) return finish(error);
        if (handlers.request)
          client.publish(`device/${printer.serial}/request`, JSON.stringify(handlers.request));
      });
    });
    client.on("message", (_topic, payload) => {
      let message: unknown;
      try {
        message = JSON.parse(payload.toString());
      } catch {
        return;
      }
      if (message && typeof message === "object") handlers.onMessage(message as Message, finish);
    });
    client.on("error", (error) =>
      finish(connected ? new ConnectionLostError(`the connection broke: ${error.message}`) : error),
    );
  });
}

const PUSHALL = { pushing: { sequence_id: "0", command: "pushall", version: 1, push_target: 1 } };

/**
 * Asks for one full report. Printers of the A1 and P1 series otherwise send only the fields that
 * changed, so reports are merged until a full one arrives. On a timeout, whatever arrived is
 * returned as partial.
 */
export function fetchReport(
  printer: PrinterConfig,
  opts: ExchangeOptions,
): Promise<{ report: RawReport; partial: boolean }> {
  const report: RawReport = {};
  return exchange(printer, opts, {
    request: PUSHALL,
    onMessage: (message, finish) => {
      const print = message.print;
      if (!print || typeof print !== "object") return;
      Object.assign(report, print);
      const full = typeof print.gcode_state === "string" && Object.keys(print).length > 20;
      if (full) finish(null, { report, partial: false });
    },
    onTimeout: (connected, finish) => {
      if (Object.keys(report).length > 0) finish(null, { report, partial: true });
      else finish(new Error(connected ? "connected, but the printer sent no report" : "not reachable"));
    },
  });
}

/** The printer pushes changes on its own; a full report now and then repairs what was missed. */
const FULL_REPORT_EVERY_MS = 5 * 60_000;
/** Without a connection for this long, the printer counts as gone. */
const GONE_AFTER_MS = 60_000;
const CHECK_EVERY_MS = 5000;

export interface WatchOptions extends ExchangeOptions {
  /** How long the printer may stay away before the wait ends. Default: a minute. */
  goneAfterMs?: number;
}

/**
 * Stays connected and hands the merged report to `onReport` after every message, until it returns
 * true (resolves), the time is up (resolves), the signal aborts or the printer is gone. A dropped
 * connection is opened again.
 */
export function watchReports(
  printer: PrinterConfig,
  onReport: (report: RawReport) => boolean,
  { timeoutMs, signal, goneAfterMs = GONE_AFTER_MS }: WatchOptions,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const report: RawReport = {};
    let everConnected = false;
    // Counted in checks instead of clock time: while the computer sleeps nobody can answer.
    let checksWithout = 0;
    let done = false;
    const client = mqtt.connect({
      ...connection(printer),
      reconnectPeriod: 5000,
      connectTimeout: 4000,
      keepalive: 20,
      resubscribe: false,
    });
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(refresh);
      clearInterval(gone);
      signal?.removeEventListener("abort", onAbort);
      client.end(true);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(abortError());
    const askForAll = () => {
      if (client.connected) client.publish(`device/${printer.serial}/request`, JSON.stringify(PUSHALL));
    };
    const timer = setTimeout(() => finish(everConnected ? undefined : new Error("not reachable")), timeoutMs);
    const refresh = setInterval(askForAll, FULL_REPORT_EVERY_MS);
    const gone = setInterval(() => {
      checksWithout = client.connected || !everConnected ? 0 : checksWithout + 1;
      if (checksWithout * CHECK_EVERY_MS >= goneAfterMs)
        finish(new ConnectionLostError("the connection broke and the printer has not answered since"));
    }, CHECK_EVERY_MS);
    signal?.addEventListener("abort", onAbort, { once: true });

    client.on("connect", () => {
      everConnected = true;
      client.subscribe(`device/${printer.serial}/report`, (error) => {
        if (!error) askForAll();
      });
    });
    client.on("error", (error) => {
      // Later errors are followed by a new attempt.
      if (!everConnected) finish(error);
    });
    client.on("message", (_topic, payload) => {
      let print: unknown;
      try {
        print = JSON.parse(payload.toString())?.print;
      } catch {
        return;
      }
      if (done || !print || typeof print !== "object") return;
      Object.assign(report, print);
      try {
        if (onReport(report)) finish();
      } catch (error) {
        finish(error as Error);
      }
    });
  });
}

let sequence = Date.now() % 1_000_000_000;
const nextSequence = () => String(++sequence);

/** The printer has said no. `code` is its error code, when it sent one. */
export class CommandRefusedError extends Error {
  override name = "CommandRefusedError";
  constructor(
    command: string,
    reason: string,
    readonly code?: number,
  ) {
    super(`the printer refused "${command}" (${reason})`);
  }
}

/**
 * What the printer's answer to a command says: true (done), an error (refused), or undefined when it
 * says neither. A refusal can come as an `err_code` alone, without `result`: an A1 answers that way
 * to a start_print it does not accept, so a missing `result` never counts as success.
 */
export function readAnswer(answer: Record<string, unknown>): true | CommandRefusedError | undefined {
  const command = String(answer.command);
  const code = Number(answer.err_code) || undefined;
  const result = answer.result === undefined ? undefined : String(answer.result).toLowerCase();
  if (code !== undefined) {
    const hex = code.toString(16).toUpperCase().padStart(8, "0");
    const reason = [answer.reason, `error ${hex.slice(0, 4)}-${hex.slice(4)}`].filter(Boolean).join(", ");
    return new CommandRefusedError(command, reason, code);
  }
  if (result === undefined) return undefined;
  if (result === "success" || result === "ok") return true;
  return new CommandRefusedError(command, String(answer.reason || result));
}

/**
 * Publishes a command (`{ print: {...} }` or `{ system: {...} }`) and waits for the printer's
 * answer with the same command and sequence id. `alsoConfirmedBy` accepts another message as
 * proof, e.g. a report that shows the new state. Without an answer in time the command counts as
 * sent but unconfirmed; a refusal is an error.
 */
export function sendCommand(
  printer: PrinterConfig,
  payload: { print?: Record<string, unknown>; system?: Record<string, unknown> },
  opts: ExchangeOptions,
  alsoConfirmedBy?: (message: Message) => boolean,
): Promise<{ confirmed: boolean }> {
  const key = payload.print ? "print" : "system";
  const body: Record<string, unknown> = { ...payload[key], sequence_id: nextSequence() };
  return exchange(printer, opts, {
    request: { [key]: body },
    onMessage: (message, finish) => {
      const answer = message[key];
      if (answer && answer.command === body.command && String(answer.sequence_id) === body.sequence_id) {
        const verdict = readAnswer(answer);
        if (verdict instanceof Error) return finish(verdict);
        if (verdict) return finish(null, { confirmed: true });
      }
      if (alsoConfirmedBy?.(message)) finish(null, { confirmed: true });
    },
    onTimeout: (connected, finish) => {
      if (connected) finish(null, { confirmed: false });
      else finish(new Error("not reachable"));
    },
  });
}

const LIGHT_PAYLOAD = (mode: "on" | "off") => ({
  system: {
    command: "ledctrl",
    led_node: "chamber_light",
    led_mode: mode,
    led_on_time: 500,
    led_off_time: 500,
    loop_times: 0,
    interval_time: 0,
  },
});

const lightConfirmed = (mode: "on" | "off") => (message: Message) => {
  const lights = message.print?.lights_report as { node: string; mode: string }[] | undefined;
  return lights?.find?.((l) => l.node === "chamber_light")?.mode === mode;
};

/** Switches the chamber light. */
export function setLight(printer: PrinterConfig, on: boolean, opts: ExchangeOptions) {
  const mode = on ? "on" : "off";
  return sendCommand(printer, LIGHT_PAYLOAD(mode), opts, lightConfirmed(mode));
}

export type PrintAction = "pause" | "resume" | "stop";

/** Pause, resume or stop the running print. */
export function controlPrint(printer: PrinterConfig, action: PrintAction, opts: ExchangeOptions) {
  return sendCommand(printer, { print: { command: action, param: "" } }, opts);
}

/** Skips failed objects in the running print by their identify_id values from slice_info.config. */
export function skipObjects(printer: PrinterConfig, objectIds: number[], opts: ExchangeOptions) {
  return sendCommand(printer, { print: { command: "skip_objects", obj_list: objectIds } }, opts);
}

/** Speed level 1 (silent) to 4 (ludicrous). */
export function setSpeedLevel(printer: PrinterConfig, level: 1 | 2 | 3 | 4, opts: ExchangeOptions) {
  return sendCommand(printer, { print: { command: "print_speed", param: String(level) } }, opts);
}

/** Fan index in M106: P1 part cooling, P2 auxiliary, P3 chamber. */
export const FAN_INDEX = { part: 1, aux: 2, chamber: 3 } as const;
export type Fan = keyof typeof FAN_INDEX;

const fanPayload = (fan: Fan, percent: number) => {
  const value = Math.round((Math.max(0, Math.min(100, percent)) / 100) * 255);
  return { print: { command: "gcode_line", param: `M106 P${FAN_INDEX[fan]} S${value}\n` } };
};

/** Sets a fan through G-code (M106 P<n> S<0–255>). */
export function setFan(printer: PrinterConfig, fan: Fan, percent: number, opts: ExchangeOptions) {
  return sendCommand(printer, fanPayload(fan, percent), opts);
}

export interface StartPrintOptions {
  /** Path of the .gcode.3mf on the SD card, starting with /. */
  file: string;
  plate: number;
  useAms: boolean;
  /** Filament slot per filament of the file (AMS: 0–15, external spool: 254). */
  amsMapping?: number[];
  timelapse: boolean;
  bedLeveling: boolean;
  flowCalibration: boolean;
  vibrationCalibration: boolean;
}

const startPrintPayload = (o: StartPrintOptions) => {
  const name = o.file.split("/").pop() ?? o.file;
  return {
    print: {
      command: "project_file",
      param: `Metadata/plate_${o.plate}.gcode`,
      project_id: "0",
      profile_id: "0",
      task_id: "0",
      subtask_id: "0",
      subtask_name: name.replace(/\.gcode\.3mf$/i, ""),
      file: name,
      url: `file:///sdcard${o.file}`,
      md5: "",
      timelapse: o.timelapse,
      bed_type: "auto",
      bed_levelling: o.bedLeveling,
      flow_cali: o.flowCalibration,
      vibration_cali: o.vibrationCalibration,
      layer_inspect: true,
      use_ams: o.useAms,
      ams_mapping: o.amsMapping ?? (o.useAms ? [0] : [254]),
    },
  };
};

/**
 * Starts a sliced project file that is already on the SD card (the `project_file` command, as
 * Bambu Studio and Handy send it in LAN mode).
 */
export function startPrint(printer: PrinterConfig, o: StartPrintOptions, opts: ExchangeOptions) {
  return sendCommand(printer, startPrintPayload(o), opts);
}

/** How long an idle pooled MQTT connection stays open before closing. */
export const DEFAULT_IDLE_MS = 45_000;

interface PooledSession {
  key: string;
  serial: string;
  client: MqttClient;
  ready: Promise<void>;
  connected: boolean;
  closed: boolean;
  inFlight: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  listeners: Set<(message: Message) => void>;
  onBroken: Set<(error: Error) => void>;
}

/**
 * Keeps one MQTT connection per printer configuration open across nearby calls, and closes it
 * automatically after `idleMs` of inactivity. Idle timers are unref'd so short-lived CLI commands
 * exit immediately.
 */
export class MqttPool {
  readonly #sessions = new Map<string, PooledSession>();
  readonly #idleMs: number;

  constructor(idleMs = DEFAULT_IDLE_MS) {
    this.#idleMs = idleMs;
  }

  /** Closes all pooled connections immediately. */
  close() {
    for (const session of this.#sessions.values()) this.#teardown(session);
    this.#sessions.clear();
  }

  #key(printer: PrinterConfig): string {
    return JSON.stringify([
      printer.host,
      printer.ports?.mqtt ?? 8883,
      printer.serial,
      printer.access_code,
      Boolean(printer.strictTls),
    ]);
  }

  #teardown(session: PooledSession, error?: Error) {
    if (session.closed) return;
    session.closed = true;
    if (session.idleTimer) clearTimeout(session.idleTimer);
    if (this.#sessions.get(session.key) === session) this.#sessions.delete(session.key);
    const broken = error ?? new ConnectionLostError("the connection closed");
    for (const cb of [...session.onBroken]) cb(broken);
    session.onBroken.clear();
    session.listeners.clear();
    session.client.end(true);
  }

  #touch(session: PooledSession) {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    if (session.closed || session.inFlight > 0) return;
    session.idleTimer = setTimeout(() => {
      if (session.inFlight === 0) this.#teardown(session);
    }, this.#idleMs);
    session.idleTimer.unref();
  }

  #acquire(printer: PrinterConfig, connectTimeoutMs: number): PooledSession {
    const key = this.#key(printer);
    const existing = this.#sessions.get(key);
    if (existing && !existing.closed) {
      if (existing.idleTimer) clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
      return existing;
    }
    // Close any older session for the same serial (e.g. changed IP, access code, or strictTls).
    for (const other of [...this.#sessions.values()]) {
      if (other.serial === printer.serial && other.key !== key) this.#teardown(other);
    }

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    // Avoid unhandled rejection when a connection fails with no caller awaiting `ready` directly.
    ready.catch(() => undefined);

    const client = mqtt.connect({
      ...connection(printer),
      reconnectPeriod: 0,
      connectTimeout: Math.min(4000, connectTimeoutMs),
      keepalive: 20,
    });
    const session: PooledSession = {
      key,
      serial: printer.serial,
      client,
      ready,
      connected: false,
      closed: false,
      inFlight: 0,
      listeners: new Set(),
      onBroken: new Set(),
    };
    this.#sessions.set(key, session);

    client.on("connect", () => {
      if (session.closed) return;
      session.connected = true;
      client.subscribe(`device/${printer.serial}/report`, (error) => {
        if (error) {
          rejectReady(error);
          this.#teardown(session, error);
          return;
        }
        resolveReady();
      });
    });
    client.on("message", (_topic, payload) => {
      if (session.closed) return;
      let message: unknown;
      try {
        message = JSON.parse(payload.toString());
      } catch {
        return;
      }
      if (message && typeof message === "object") {
        for (const fn of [...session.listeners]) fn(message as Message);
      }
    });
    client.on("error", (error) => {
      const err = session.connected
        ? new ConnectionLostError(`the connection broke: ${error.message}`)
        : error;
      if (!session.connected) rejectReady(err);
      this.#teardown(session, err);
    });
    client.on("close", () => {
      if (session.closed) return;
      const err = session.connected
        ? new ConnectionLostError("the connection broke")
        : new Error("not reachable");
      if (!session.connected) rejectReady(err);
      this.#teardown(session, err);
    });
    return session;
  }

  #exchange<T>(
    printer: PrinterConfig,
    { timeoutMs, signal }: ExchangeOptions,
    handlers: {
      request?: object;
      onMessage: (message: Message, finish: Finish<T>) => void;
      onTimeout: (connected: boolean, finish: Finish<T>) => void;
    },
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(abortError());
      const session = this.#acquire(printer, timeoutMs);
      session.inFlight += 1;
      let done = false;
      const onMessage = (message: Message) => handlers.onMessage(message, finish);
      const onBroken = (error: Error) => finish(error);
      const onAbort = () => finish(abortError());
      const finish: Finish<T> = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        session.listeners.delete(onMessage);
        session.onBroken.delete(onBroken);
        session.inFlight = Math.max(0, session.inFlight - 1);
        this.#touch(session);
        if (error) reject(error);
        else resolve(value as T);
      };
      const timer = setTimeout(() => handlers.onTimeout(session.connected, finish), timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      session.listeners.add(onMessage);
      session.onBroken.add(onBroken);

      session.ready.then(
        () => {
          if (done || session.closed) return;
          if (handlers.request) {
            session.client.publish(`device/${printer.serial}/request`, JSON.stringify(handlers.request));
          }
        },
        (error: Error) => finish(error),
      );
    });
  }

  fetchReport(
    printer: PrinterConfig,
    opts: ExchangeOptions,
  ): Promise<{ report: RawReport; partial: boolean }> {
    const report: RawReport = {};
    return this.#exchange(printer, opts, {
      request: PUSHALL,
      onMessage: (message, finish) => {
        const print = message.print;
        if (!print || typeof print !== "object") return;
        Object.assign(report, print);
        const full = typeof print.gcode_state === "string" && Object.keys(print).length > 20;
        if (full) finish(null, { report, partial: false });
      },
      onTimeout: (connected, finish) => {
        if (Object.keys(report).length > 0) finish(null, { report, partial: true });
        else finish(new Error(connected ? "connected, but the printer sent no report" : "not reachable"));
      },
    });
  }

  sendCommand(
    printer: PrinterConfig,
    payload: { print?: Record<string, unknown>; system?: Record<string, unknown> },
    opts: ExchangeOptions,
    alsoConfirmedBy?: (message: Message) => boolean,
  ): Promise<{ confirmed: boolean }> {
    const key = payload.print ? "print" : "system";
    const body: Record<string, unknown> = { ...payload[key], sequence_id: nextSequence() };
    return this.#exchange(printer, opts, {
      request: { [key]: body },
      onMessage: (message, finish) => {
        const answer = message[key];
        if (answer && answer.command === body.command && String(answer.sequence_id) === body.sequence_id) {
          const verdict = readAnswer(answer);
          if (verdict instanceof Error) return finish(verdict);
          if (verdict) return finish(null, { confirmed: true });
        }
        if (alsoConfirmedBy?.(message)) finish(null, { confirmed: true });
      },
      onTimeout: (connected, finish) => {
        if (connected) finish(null, { confirmed: false });
        else finish(new Error("not reachable"));
      },
    });
  }

  setLight(printer: PrinterConfig, on: boolean, opts: ExchangeOptions) {
    const mode = on ? "on" : "off";
    return this.sendCommand(printer, LIGHT_PAYLOAD(mode), opts, lightConfirmed(mode));
  }

  controlPrint(printer: PrinterConfig, action: PrintAction, opts: ExchangeOptions) {
    return this.sendCommand(printer, { print: { command: action, param: "" } }, opts);
  }

  skipObjects(printer: PrinterConfig, objectIds: number[], opts: ExchangeOptions) {
    return this.sendCommand(printer, { print: { command: "skip_objects", obj_list: objectIds } }, opts);
  }

  setSpeedLevel(printer: PrinterConfig, level: 1 | 2 | 3 | 4, opts: ExchangeOptions) {
    return this.sendCommand(printer, { print: { command: "print_speed", param: String(level) } }, opts);
  }

  setFan(printer: PrinterConfig, fan: Fan, percent: number, opts: ExchangeOptions) {
    return this.sendCommand(printer, fanPayload(fan, percent), opts);
  }

  startPrint(printer: PrinterConfig, o: StartPrintOptions, opts: ExchangeOptions) {
    return this.sendCommand(printer, startPrintPayload(o), opts);
  }
}
