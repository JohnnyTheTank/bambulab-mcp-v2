/**
 * Slices a model with the Bambu Studio command line for one of the configured printers.
 *
 * Bambu Studio's bundled presets inherit from each other, and its command line does not resolve
 * that: a preset passed as it is gives a partial config. So the machine, process and filament
 * presets are merged with their parents (src/studio/presets.ts) and written to temporary files for
 * the command line. A project saved by Bambu Studio brings its own filaments and changed settings
 * (src/studio/project-settings.ts). The result is completed afterwards so Bambu Studio's window keeps
 * its settings.
 */
import { execFile } from "node:child_process";
import { constants, existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { UserError } from "../errors.js";
import type { LoadedSpool } from "../printer/status.js";
import { PLATES, type Plate } from "../printers.js";
import { patchArchive, readArchive, readEntryText } from "./archive.js";
import { decodeXml, exitReason, sliceWarnings } from "./messages.js";
import { METADATA_KEYS, type PresetLibrary } from "./presets.js";
import {
  compareWithPresets,
  editableSettingKind,
  flushing,
  type OwnSettings,
  objectSettings,
  ofFilament,
  oneLine,
  ownSettings,
  projectFilament,
  projectProcess,
  referencePresets,
  type Settings,
  sameSetting,
  type TakeOver,
  takeOver,
  withoutLayerCode,
} from "./project-settings.js";

export const MODEL_EXTENSIONS = [".stl", ".3mf", ".step", ".stp", ".obj"];

/** Rockwell hardness of the nozzle types a printer reports, as Bambu Studio compares them with a filament's need. */
const NOZZLE_HRC: Record<string, number> = { stainless_steel: 20, hardened_steel: 55, tungsten_carbide: 85 };

export const PROJECT_SETTINGS = "Metadata/project_settings.config";
export const MODEL_SETTINGS = "Metadata/model_settings.config";
export const SLICE_INFO = "Metadata/slice_info.config";

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The time limit ran out and the process was stopped. */
  timedOut?: boolean;
}

/** Starts Bambu Studio's command line; tests replace it with a fake that writes the result files. */
export type StudioRunner = (
  bin: string,
  args: string[],
  opts: { cwd: string; timeoutMs: number; signal?: AbortSignal },
) => Promise<RunResult>;

export const runStudio: StudioRunner = (bin, args, { cwd, timeoutMs, signal }) =>
  new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, signal, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) return resolve({ code: 0, stdout: String(stdout), stderr: String(stderr) });
        if (error.name === "AbortError") return reject(error);
        const e = error as NodeJS.ErrnoException & { killed?: boolean; code?: unknown };
        if (e.code === "ENOENT") return reject(new UserError(`Bambu Studio could not be started (${bin}).`));
        resolve({
          code: typeof e.code === "number" ? e.code : -1,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? ""),
          timedOut: Boolean(e.killed),
        });
      },
    );
  });

type SettingValue = string | number | boolean;
/** A list holds one value per filament. */
type SettingInput = SettingValue | SettingValue[];

const settingText = (value: SettingValue) =>
  typeof value === "boolean" ? (value ? "1" : "0") : String(value);

/** Presets hold some settings once per filament or extruder; a changed value takes the same shape. */
const settingValue = (value: SettingValue, current: unknown) =>
  Array.isArray(current) ? current.map(() => settingText(value)) : settingText(value);

const first = (value: unknown) => ([] as unknown[]).concat(value ?? [])[0];

export const xmlAttribute = (xml: string, key: string) => {
  const value = new RegExp(`<metadata key="${key}" value="([^"]*)"`).exec(xml)?.[1];
  return value === undefined ? undefined : decodeXml(value);
};

/** "2 h 5 min" / "12 min" */
export function printDuration(seconds: unknown): string | undefined {
  const total = Math.round(Number(seconds));
  if (!Number.isFinite(total) || total <= 0) return undefined;
  const hours = Math.floor(total / 3600);
  const minutes = Math.round((total % 3600) / 60);
  return hours > 0 ? `${hours} h ${minutes} min` : `${minutes} min`;
}

/** Every plate of a project gets this plate type, whatever it named before. */
export function replacePlateType(modelSettings: string, plate: string): string {
  return modelSettings.replace(/<plate>[\s\S]*?<\/plate>/g, (block) =>
    withPlateType(block.replace(/^\s*<metadata key="bed_type"[^>]*>\r?\n?/gm, ""), plate),
  );
}

/**
 * Writes the plate type into the plate of model_settings.config, unless it already names one.
 * Bambu Studio's window otherwise takes the plate it used last with that printer.
 */
export function withPlateType(modelSettings: string, plate: string): string {
  if (/key="bed_type"/.test(modelSettings)) return modelSettings;
  const out = modelSettings.replace(
    /^(\s*)<metadata key="plater_name"[^>]*>/m,
    `$&\n$1<metadata key="bed_type" value="${plate}"/>`,
  );
  if (!out.includes('key="bed_type"'))
    throw new UserError("The sliced file has no plate to write the plate type to.");
  return out;
}

export interface SliceJob {
  /** The name in the printer list, used in the output file's name. */
  printerName: string;
  /** Bambu Studio's model name, e.g. "A1 mini". */
  model: string;
  /** Nozzle diameter in mm. */
  nozzle: number;
  /** e.g. "hardened_steel"; only used to warn about abrasive filament. */
  nozzleType?: string;
  /** The model to slice: absolute path. */
  file: string;
  /** Process preset or layer height. Default: the project's process with its changes, else the standard one. */
  process?: string;
  /**
   * Filament presets, families or materials: filament 1, 2, … of the print. Default: those of the
   * project, also for the numbers after the last one given; without a project the loaded one.
   */
  filaments?: string[];
  /** Which of `filaments` prints `file`; only for models without their own assignment. Default 1. */
  fileFilament?: number;
  /** Further models for the same plate, each with the number of its filament. */
  moreFiles?: { file: string; filament?: number }[];
  /** Joins all files into one object, each part where it was modelled. */
  assemble?: boolean;
  /** The id the printer reports for its loaded spool. */
  loadedFilamentId?: string;
  /** Loaded spools, for the colours of the filaments. */
  spools?: LoadedSpool[];
  plate?: string;
  /** Process or filament settings to change. */
  settings?: Record<string, SettingInput>;
  /** 1-based layer numbers to pause before printing (M400 U1 via layer_change_gcode). */
  pauseAtLayers?: number[];
  autoOrient?: boolean;
  /** Slice only this plate of a Bambu Studio project. */
  plateNumber?: number;
  /** How often everything is printed. */
  copies?: number;
  /** Size factor, 1 = as modelled. */
  scale?: number;
  /** Degrees around each axis, x first, then y, then z. */
  rotate?: { x?: number; y?: number; z?: number };
  /** Arrange the plate anew. Default: only where the file brings no layout of its own. */
  arrange?: boolean;
  /** Where to write the sliced file; default next to the model. */
  output?: string;
  /** Replace an existing output file. */
  overwrite?: boolean;
}

export interface SliceSummary {
  output: string;
  printer: string;
  process: string;
  filament: string;
  filament_source: string;
  /** All filament presets, when the print was given more than one. */
  filaments?: string[];
  plate: string;
  /** The process, or at least one filament, is the project's. */
  from_project?: true;
  /** Settings taken over from the project, as far as they differ from the presets. */
  project_settings?: Record<string, string>;
  changed_settings?: Record<string, string>;
  /** 1-based layer numbers with an inserted pause before the layer begins. */
  pause_at_layers?: number[];
  print_time?: string;
  print_seconds?: number;
  filament_g?: number;
  filament_m?: number;
  warnings?: string[];
  notes?: string[];
}

export interface SliceDeps {
  bin: string;
  /** Of Bambu Studio, e.g. "02.09.02.65"; undefined when it is not known. */
  version?: string;
  presets: PresetLibrary;
  timeoutMs: number;
  run?: StudioRunner;
  signal?: AbortSignal;
}

async function checkModelFile(file: string) {
  if (!path.isAbsolute(file)) throw new UserError("Give the model as an absolute path.");
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new UserError(`There is no file at ${file}.`);
  if (/\.gcode\.3mf$/i.test(file))
    throw new UserError("This file is already sliced. Give the model it was sliced from.");
  const extension = path.extname(file).toLowerCase();
  if (!MODEL_EXTENSIONS.includes(extension)) {
    throw new UserError(
      `Cannot slice a ${extension || "file without extension"}. Supported: ${MODEL_EXTENSIONS.join(", ")}.`,
    );
  }
}

export function defaultOutput(file: string, printerName: string, plate?: number): string {
  const ext = path.extname(file);
  const part = plate === undefined ? "" : `-plate${plate}`;
  return path.join(path.dirname(file), `${path.basename(file, ext)}${part}-${printerName}.gcode.3mf`);
}

/** Bambu Studio copies more, but no plate holds them. */
export const MAX_COPIES = 200;

/** Bambu's own limit: four AMS units with four slots. */
export const MAX_FILAMENTS = 16;
/** For filaments no loaded spool gives a colour: distinct ones, Bambu green first. */
const COLORS = ["#00AE42", "#F55A74", "#2850E0", "#FFC72C", "#8E9089", "#9B59B6", "#FF6A13", "#000000"];

/**
 * The colour per filament: the one the project was designed with, else that of a loaded spool with the
 * same filament (each spool used once), else a distinct one. start_print picks AMS slots by it.
 */
export function filamentColors(
  ids: (string | undefined)[],
  spools: LoadedSpool[] = [],
  project: string[] = [],
): string[] {
  const free = [...spools].sort((a, b) => Number(b.active) - Number(a.active));
  const fallback = [...COLORS];
  return ids.map((id, i) => {
    if (/^#[0-9a-f]{6}/i.test(project[i] ?? "")) return project[i]!.slice(0, 7);
    const at = id ? free.findIndex((s) => s.filamentId === id && s.color) : -1;
    if (at >= 0) return free.splice(at, 1)[0]!.color!;
    return fallback.shift() ?? "#FFFFFF";
  });
}

interface Project {
  /** Filament colours; empty when the file has none. */
  colors: string[];
  /**
   * How many objects each plate of a project saved by Bambu Studio prints; empty for every other
   * model. Only these projects have plates and keep their layout.
   */
  plates: number[];
  /** The build plate type per plate, where the project names one; it wins over the settings. */
  plateTypes: (string | undefined)[];
  /** The printer the project was made for, and its bed as the presets write it. */
  printer?: string;
  bed?: string;
  /** The build plate chosen for the whole project, for plates without a type of their own. */
  bedType?: string;
  /** What each nozzle reaches of the bed; empty for one nozzle. */
  reach?: string;
  /** It lists the nozzles that are in the printer. */
  nozzles?: boolean;
  /** Its presets and changed settings; only for projects saved by Bambu Studio. */
  own?: OwnSettings;
  /** Saved by a Bambu Studio before 2.0. */
  old?: boolean;
  /** It names a script to run after slicing. */
  script?: boolean;
  /** Its insertions at a layer without G-code of its own, by the name in the archive; only when it has some. */
  layers?: { files: Record<string, string>; heights: string[]; unreadable: boolean };
}

const MODEL = "3D/3dmodel.model";
/** Bambu Studio finds this one in any spelling. */
const LAYERS = /^[\\/]?metadata[\\/]custom_gcode_per_layer\.xml$/i;
/** The line in a model by which the command line tells Bambu Studio's own projects and their age. */
const APPLICATION = /(<metadata name="Application">BambuStudio-)(\d+)[\d.]*/;
const bedOf = (settings: Record<string, unknown>) =>
  // The X2D's preset has a stray space in it.
  settings.printable_area === undefined ? undefined : String(settings.printable_area).replace(/\s+/g, "");
/** On printers with several nozzles each one reaches another part of the bed; the presets of the others have no list. */
const reachOf = (settings: Record<string, unknown>) =>
  String(settings.extruder_printable_area ?? "").replace(/\s+/g, "");
/** The nozzles that are in the printer, e.g. "Standard#1" for each side. */
const NOZZLES = "extruder_nozzle_stats";
/** Where the prime tower stands, one value per plate. */
const TOWER = ["wipe_tower_x", "wipe_tower_y"];

/** Objects per plate, without the ones that are set to "not printable". */
export function plateObjects(modelSettings: string, model: string): number[] {
  const items = new Map<string, boolean[]>();
  for (const [tag] of model.matchAll(/<item\b[^>]*>/g)) {
    const id = /\bobjectid="([^"]*)"/.exec(tag)?.[1] ?? "";
    items.set(id, [...(items.get(id) ?? []), !/\bprintable="0"/.test(tag)]);
  }
  return [...modelSettings.matchAll(/<plate>[\s\S]*?<\/plate>/g)].map(
    ([plate]) =>
      [...plate.matchAll(/<model_instance>[\s\S]*?<\/model_instance>/g)].filter(([instance]) => {
        const id = xmlAttribute(instance, "object_id") ?? "";
        return items.get(id)?.[Number(xmlAttribute(instance, "instance_id") ?? 0)] ?? true;
      }).length,
  );
}

/**
 * Puts every object of a project on its plate of a printer with another bed. The command line finds the
 * plate of an object by its place, in rows of beds with a gap of a fifth, so with another bed size objects
 * would drop out or land on another plate. In the middle of the plate is enough, they are arranged anew.
 */
export function moveToPlates(model: string, modelSettings: string, bed: string): string {
  const points = bed.split(",").map((point) => point.split("x").map(Number));
  const [width, depth] = [0, 1].map((axis) => Math.max(...points.map((point) => point[axis] ?? Number.NaN)));
  if (!(width! > 0) || !(depth! > 0)) return model;
  const plates = [...modelSettings.matchAll(/<plate>[\s\S]*?<\/plate>/g)].map(([plate]) => plate);
  const columns = Math.ceil(Math.sqrt(plates.length));
  const plateOf = new Map<string, number>();
  for (const [i, plate] of plates.entries())
    for (const [instance] of plate.matchAll(/<model_instance>[\s\S]*?<\/model_instance>/g))
      plateOf.set(
        `${xmlAttribute(instance, "object_id")}/${Number(xmlAttribute(instance, "instance_id") ?? 0)}`,
        i,
      );
  const seen = new Map<string, number>();
  return model.replace(/<item\b[^>]*>/g, (item) => {
    const id = /\bobjectid="([^"]*)"/.exec(item)?.[1] ?? "";
    const instance = seen.get(id) ?? 0;
    seen.set(id, instance + 1);
    const plate = plateOf.get(`${id}/${instance}`);
    // Beside the plates it stays beside them.
    const x = plate === undefined ? -10 * width! : (plate % columns) * width! * 1.2 + width! / 2;
    const y = plate === undefined ? 0 : -Math.floor(plate / columns) * depth! * 1.2 + depth! / 2;
    return item.replace(/\btransform="([^"]*)"/, (whole, text: string) => {
      const numbers = text.trim().split(/\s+/);
      if (numbers.length !== 12) return whole;
      return `transform="${[...numbers.slice(0, 9), x, y, numbers[11]].join(" ")}"`;
    });
  });
}

/** What a 3MF brings along besides its shapes. */
async function readProject(file: string): Promise<Project> {
  const project: Project = { colors: [], plates: [], plateTypes: [] };
  if (!/\.3mf$/i.test(file)) return project;
  const layers: string[] = [];
  // Bambu Studio may open an archive this server cannot, and would print the G-code in it.
  const entries = await readArchive(file, (n) => {
    if (LAYERS.test(n)) layers.push(n);
    return [PROJECT_SETTINGS, MODEL_SETTINGS, MODEL].includes(n) || LAYERS.test(n);
  }).catch(() => {
    throw new UserError(
      `${path.basename(file)} is damaged or no 3MF file, so its settings and G-code could not be checked. Open it in Bambu Studio and save it again.`,
    );
  });
  const text = (name: string) => new TextDecoder().decode(entries[name]);
  // Outside of the try: a check that fails must not let the G-code pass.
  const cleaned = [...new Set(layers)].map((name) => [name, withoutLayerCode(text(name))] as const);
  const heights = cleaned.flatMap(([, layer]) => layer.heights);
  // Twice in the archive: only the last one was read, so the copy gets that one alone.
  const unreadable = cleaned.some(([, layer]) => layer.unreadable);
  if (heights.length || unreadable || layers.length > 1)
    project.layers = {
      files: Object.fromEntries(cleaned.map(([name, layer]) => [name, layer.xml])),
      heights: [...new Set(heights)],
      unreadable,
    };
  try {
    // The command line tells its own projects from other 3MF files by the same line.
    const version = APPLICATION.exec(text(MODEL));
    if (version) {
      project.old = Number(version[2]) < 2;
      project.plates = plateObjects(text(MODEL_SETTINGS), text(MODEL));
      if (!project.plates.length) project.plates = [0];
      project.plateTypes = [...text(MODEL_SETTINGS).matchAll(/<plate>[\s\S]*?<\/plate>/g)].map(([block]) =>
        xmlAttribute(block, "bed_type"),
      );
    }
    const settings = JSON.parse(text(PROJECT_SETTINGS)) as Record<string, unknown>;
    project.colors = ([] as unknown[]).concat(settings.filament_colour ?? []).map(String);
    if (typeof settings.printer_model === "string") project.printer = settings.printer_model;
    project.bed = bedOf(settings);
    project.reach = reachOf(settings);
    if (typeof settings.curr_bed_type === "string") project.bedType = settings.curr_bed_type;
    project.nozzles = NOZZLES in settings;
    project.script = ([] as unknown[]).concat(settings.post_process ?? []).some((s) => String(s).trim());
    if (project.plates.length) project.own = ownSettings(settings);
  } catch {
    // No project settings.
  }
  return project;
}

/**
 * How the command line makes copies depends on the file: `--clone-objects` for STL, STEP and OBJ
 * (refused when a 3MF is involved), `--repetitions` for one plate of a Bambu Studio project, and any
 * other 3MF is loaded several times.
 */
function copyArguments(
  copies: number,
  files: string[],
  project: Project,
): { options: string[]; files: string[] } {
  if (copies <= 1) return { options: [], files };
  if (project.plates.length) return { options: ["--repetitions", String(copies)], files };
  if (/\.3mf$/i.test(files[0]!))
    return { options: [], files: Array.from({ length: copies }, () => files[0]!) };
  return { options: ["--clone-objects", files.map(() => copies).join(",")], files };
}

interface PresetConfigs {
  machine: Settings;
  process: Settings;
  filaments: Settings[];
}

/** Presets merged with their parents, as the command line takes them. */
function presetConfigs(
  lib: PresetLibrary,
  names: { machine: string; process: string; filaments: string[] },
): PresetConfigs {
  const flat = lib.flatten(names.machine);
  const machine = lib.forCommandLine(flat, names.machine);
  machine.printer_settings_id = names.machine;
  // Bambu Studio's window copies this from the default; the command line needs it spelled out.
  machine.nozzle_volume_type ??= flat.default_nozzle_volume_type ?? ["Standard"];
  // No preset names these two, so the command line would take them from a project.
  machine.use_relative_e_distances ??= "1";
  machine.use_firmware_retraction ??= "0";
  const process = lib.forCommandLine(lib.flatten(names.process), names.process);
  process.print_settings_id = names.process;
  return {
    machine,
    process,
    filaments: names.filaments.map((name) => ({
      ...lib.forCommandLine(lib.flatten(name), name),
      filament_settings_id: [name],
    })),
  };
}

/** Writes the presets into `folder` and returns the arguments that load them. */
async function loadArguments(folder: string, configs: PresetConfigs): Promise<string[]> {
  const write = async (name: string, config: unknown) => {
    const file = path.join(folder, name);
    await writeFile(file, JSON.stringify(config, null, 2));
    return file;
  };
  const filaments: string[] = [];
  for (const [i, config] of configs.filaments.entries())
    filaments.push(await write(`filament_${i + 1}.json`, config));
  return [
    "--datadir",
    path.join(folder, "data"),
    "--load-settings",
    `${await write("machine.json", configs.machine)};${await write("process.json", configs.process)}`,
    "--load-filaments",
    filaments.join(";"),
  ];
}

/** Every setting the slicer knows, with the values it uses for these presets. Takes under a second. */
async function allSettings(configs: PresetConfigs, deps: SliceDeps): Promise<Settings> {
  const work = await mkdtemp(path.join(os.tmpdir(), "bambulab-mcp-v2-settings-"));
  try {
    const args = [...(await loadArguments(work, configs)), "--export-settings", "settings.json"];
    const run = await (deps.run ?? runStudio)(deps.bin, args, {
      cwd: work,
      timeoutMs: Math.min(deps.timeoutMs, 60_000),
      signal: deps.signal,
    });
    try {
      return JSON.parse(await readFile(path.join(work, "settings.json"), "utf8"));
    } catch {
      throw new UserError(
        `Bambu Studio's command line did not name its settings (exit code ${run.code}), so the project could not be compared with the presets. Slice it in Bambu Studio's window.`,
      );
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );

/** Exit codes that can come from where the objects lie. */
const LAYOUT_ERRORS = new Set([-50, -52, -63, -64, -101, -102, -104, -105]);

/** "part-a1.gcode.3mf" → "part-a1-2.gcode.3mf" */
const numbered = (output: string, n: number) =>
  n < 2 ? output : output.replace(/\.gcode\.3mf$/i, (ext) => `-${n}${ext}`);

/**
 * Puts the result in its place without replacing a file: a given name that is taken is an error,
 * the default name gets a number.
 */
async function placeOutput(sliced: string, output: string, job: SliceJob): Promise<string> {
  if (job.overwrite) {
    await copyFile(sliced, output);
    return output;
  }
  for (let n = 1; n < 1000; n++) {
    const target = numbered(output, n);
    try {
      await copyFile(sliced, target, constants.COPYFILE_EXCL);
      return target;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (job.output) throw taken(output);
    }
  }
  throw taken(output);
}

const taken = (output: string) =>
  new UserError(
    `${output} exists already. Choose another \`output\`, or pass overwrite: true to replace it.`,
  );

/** What a project changed, for the presets it is sliced with now. */
async function projectSettings(
  own: OwnSettings,
  names: { machine: string; process: string; filaments: string[] },
  configs: PresetConfigs,
  {
    lib,
    deps,
    ...choice
  }: { lib: PresetLibrary; deps: SliceDeps } & Pick<
    Parameters<typeof takeOver>[0],
    "process" | "filaments" | "settings"
  >,
): Promise<TakeOver & { base: Settings }> {
  const base = await allSettings(configs, deps);
  const { machine } = names;
  if (!own.unlisted)
    return { ...takeOver({ lib, own, changed: own.changed, base, machine, ...choice }), base };
  const reference = referencePresets(lib, own);
  if (!reference) {
    const taken = takeOver({ lib, own, changed: own.changed, base, machine, ...choice });
    taken.notes.push(
      "The project does not list which settings were changed, and its presets are not known here to compare it with, so none were taken over. Name them in `settings`.",
    );
    return { ...taken, base };
  }
  const same =
    reference.machine === names.machine &&
    reference.process === names.process &&
    reference.filaments.join("\n") === names.filaments.join("\n");
  const presets = same ? base : await allSettings(presetConfigs(lib, reference), deps);
  const changed = compareWithPresets(lib, own, presets);
  return { ...takeOver({ lib, own, changed, base, machine, ...choice }), base };
}

export async function slice(job: SliceJob, deps: SliceDeps): Promise<SliceSummary> {
  const { presets: lib } = deps;
  const files = [{ file: job.file, filament: job.fileFilament }, ...(job.moreFiles ?? [])];
  for (const { file } of files) await checkModelFile(file);
  if (files.length > 1 && files.some(({ file }) => /\.3mf$/i.test(file)))
    throw new UserError(
      "more_files combines STL, STEP and OBJ models. A 3MF is a plate of its own: slice it alone.",
    );
  const project = await readProject(job.file);
  const copies = job.copies ?? 1;
  if (job.plateNumber !== undefined) {
    if (!project.plates.length)
      throw new UserError(
        `\`plate_number\` chooses a plate of a project saved by Bambu Studio; ${path.basename(job.file)} is none.`,
      );
    if (job.plateNumber > project.plates.length)
      throw new UserError(
        `${path.basename(job.file)} has ${project.plates.length} plate${project.plates.length === 1 ? "" : "s"}, no plate ${job.plateNumber}.`,
      );
  }
  if (copies > 1 && job.assemble)
    throw new UserError(
      "`assemble` makes one object of all files, and Bambu Studio does not copy it. Leave out `copies` and slice the result, or add copies in Bambu Studio's window.",
    );
  if (copies > 1 && project.plates.length > 1 && job.plateNumber === undefined)
    throw new UserError(
      `${path.basename(job.file)} has ${project.plates.length} plates. Name the one to copy with \`plate_number\`.`,
    );
  // Copies need the plate by its number, also when there is only one.
  const plateNumber = job.plateNumber ?? (copies > 1 && project.plates.length === 1 ? 1 : 0);
  const output = path.resolve(job.output ?? defaultOutput(job.file, job.printerName, job.plateNumber));
  if (!/\.gcode\.3mf$/i.test(output)) throw new UserError('The output file has to end in ".gcode.3mf".');
  if (job.output && !job.overwrite && (await exists(output))) throw taken(output);

  const machineName = lib.machinePreset(job.model, job.nozzle);
  const machine = lib.flatten(machineName);
  const notes: string[] = [];
  const { own } = project;
  const ownProcess = own && !job.process ? projectProcess(lib, own, machineName, machine) : undefined;
  if (ownProcess?.note) notes.push(ownProcess.note);
  const processName = ownProcess?.name ?? lib.processPreset(job.process, machineName, machine);
  const given = job.filaments ?? [];
  /** Filaments of the project without a preset for this printer: no matter where nothing prints with them. */
  const standIns: number[] = [];
  if (given.length > MAX_FILAMENTS) throw new UserError(`At most ${MAX_FILAMENTS} filaments per print.`);
  const filaments = Array.from(
    { length: Math.max(1, given.length, own?.filaments.length ?? 0) },
    (_, i): { name: string; source: string; keep: boolean } => {
      const found = own?.filaments[i] ? projectFilament(lib, own, i, machineName) : undefined;
      if (given[i] || !own) {
        const chosen = lib.filamentPreset(given[i], job.loadedFilamentId, machineName, machine);
        // Named once more, e.g. to replace the next one, it is still the project's.
        return { ...chosen, keep: Boolean(found?.related && found.name === chosen.name) };
      }
      if (!found) {
        standIns.push(i + 1);
        const chosen = lib.filamentPreset(undefined, job.loadedFilamentId, machineName, machine);
        return { ...chosen, source: "a stand-in", keep: false };
      }
      if (found.note) notes.push(found.note);
      return { name: found.name, source: "the project", keep: found.related };
    },
  );
  const filament = filaments[0]!;
  const withoutPreset = (numbers: number[]) =>
    `the project's filament${numbers.length > 1 ? "s" : ""} ${numbers.map((n) => `${n} (${oneLine(own?.filaments[n - 1] ?? "")})`).join(", ")} ${numbers.length > 1 ? "have" : "has"} no preset for ${machineName}`;
  if (own && given.length && given.length < own.filaments.length)
    notes.push(
      `The project has ${own.filaments.length} filaments; ${given.length === 1 ? "the one given is its filament 1" : `those given are its filaments 1 to ${given.length}`}, the others stay as they are in the project.`,
    );
  for (const { file, filament: number } of files) {
    if (number !== undefined && number > filaments.length)
      throw new UserError(
        `${path.basename(file)} asks for filament ${number}, but only ${filaments.length} ${filaments.length === 1 ? "is" : "are"} given.`,
      );
  }

  const presetNames = { machine: machineName, process: processName, filaments: filaments.map((f) => f.name) };
  const configs = presetConfigs(lib, presetNames);
  const { machine: machineConfig, process: processConfig, filaments: filamentConfigs } = configs;
  const processFlat = lib.flatten(processName);
  // Without a plate type the command line slices for the Cool Plate, whose bed temperature is far
  // too low for the plates these printers ship with.
  const modelInfo = (lib.get(String(machine.printer_model ?? ""))?.data ?? {}) as Record<string, unknown>;
  const unsupported = String(modelInfo.not_support_bed_type ?? "")
    .split(";")
    .map((name) => name.trim());
  // A project can come from a printer with other plates; "Default Plate" stands for the one in the settings.
  const fits = (type: string | undefined) =>
    type === undefined ||
    type === "Default Plate" ||
    ((PLATES as readonly string[]).includes(type) && !unsupported.includes(type));
  const ownPlate = project.plateTypes[Math.max(0, plateNumber - 1)];
  const usual = job.plate ?? String(modelInfo.default_bed_type ?? "Textured PEI Plate");
  /** The type a plate of the project is sliced for. */
  const typeOf = (type: string | undefined) =>
    job.plate ?? (type !== undefined && type !== "Default Plate" && fits(type) ? type : usual);
  const plate = typeOf(ownPlate);
  if (!(PLATES as readonly string[]).includes(plate))
    throw new UserError(`Unknown plate "${plate}". Use one of: ${PLATES.join(", ")}.`);
  if (unsupported.includes(plate)) {
    throw new UserError(
      `The ${String(machine.printer_model)} does not take the ${plate}. Use one of: ${PLATES.filter((name) => !unsupported.includes(name)).join(", ")}.`,
    );
  }
  const plateTypes = plateNumber ? [plate] : project.plates.map((_, i) => typeOf(project.plateTypes[i]));
  const mixed = plateTypes.some((type) => type !== plate);
  // For the plates without a type; one that a plate names wins over it.
  processConfig.curr_bed_type = mixed ? usual : plate;
  if (mixed)
    notes.push(
      `The plates are for different build plates: ${plateTypes.map((type, i) => `${i + 1}: ${type}`).join(", ")}. \`plate\` names one for all.`,
    );
  else if (!job.plate && own && plate === usual && project.bedType && project.bedType !== plate)
    notes.push(
      `The project was saved for the ${oneLine(project.bedType)}, but sliced for the ${plate}, the usual one of this printer. \`plate\` names another one.`,
    );

  const filamentFlats = filaments.map((f) => lib.flatten(f.name));
  const colors = filamentColors(
    filamentFlats.map((flat) => (typeof flat.filament_id === "string" ? flat.filament_id : undefined)),
    job.spools,
    project.colors,
  );
  // No preset sets a colour; Bambu Studio's window takes it from the spool.
  for (const [i, config] of filamentConfigs.entries()) config.filament_colour ??= [colors[i]!];

  const expected: { key: string; wanted: string; filament: number; project?: true }[] = [];
  const changedKeys = { process: [] as string[], filaments: filaments.map((): string[] => []) };
  const fromProject: Record<string, string> = {};
  let base: Settings | undefined;
  if (own) {
    const taken = await projectSettings(own, presetNames, configs, {
      lib,
      deps,
      process: { name: processName, keep: ownProcess !== undefined },
      filaments,
      settings: new Set(Object.keys(job.settings ?? {})),
    });
    base = taken.base;
    notes.push(...taken.notes);
    const show = (value: unknown) =>
      oneLine([...new Set(([] as unknown[]).concat(value).map(String))].join(", "));
    Object.assign(machineConfig, taken.defaults.machine);
    Object.assign(processConfig, taken.defaults.process, taken.process);
    for (const { key, value, filament } of taken.same)
      expected.push({ key, wanted: value, filament, project: true });
    for (const [key, value] of Object.entries(taken.process)) {
      changedKeys.process.push(key);
      fromProject[key] = show(value);
      expected.push({ key, wanted: String(first(value)), filament: 0, project: true });
    }
    for (const [i, config] of filamentConfigs.entries()) {
      Object.assign(config, taken.defaults.filaments[i], taken.filaments[i]);
      for (const [key, value] of Object.entries(taken.filaments[i]!)) {
        changedKeys.filaments[i]!.push(key);
        fromProject[filaments.length > 1 ? `${key} (filament ${i + 1})` : key] = show(value);
        expected.push({ key, wanted: String(first(value)), filament: i, project: true });
      }
    }
  }

  // Presets list only what differs from Bambu Studio's built-in defaults, so a key missing from
  // them can still be a real setting. Whether the slicer knew a key is checked after slicing,
  // against the settings it wrote into the result.
  const changed: Record<string, string> = {};
  for (const [key, value] of Object.entries(job.settings ?? {})) {
    if (METADATA_KEYS.has(key) || /_settings_id$|^compatible_|^curr_bed_type$/.test(key)) {
      throw new UserError(`"${key}" cannot be changed as a setting.`);
    }
    if (filamentFlats.some((flat) => key in flat) && !(key in processFlat)) {
      const values = Array.isArray(value) ? value : [value];
      if (values.length !== filaments.length)
        throw new UserError(
          `"${key}" is a filament setting and needs one value per filament: a list of ${filaments.length}, e.g. [${filaments.map(() => settingText(values[0] ?? "")).join(", ")}]. One value for all could be wrong for another material.`,
        );
      filamentConfigs.forEach((config, i) => {
        config[key] = settingValue(values[i]!, filamentFlats[i]![key]);
      });
      for (const keys of changedKeys.filaments) keys.push(key);
      changed[key] = values.map(settingText).join(", ");
      expected.push(...values.map((v, i) => ({ key, wanted: settingText(v), filament: i })));
      continue;
    } else if (key in machine && !(key in processFlat)) {
      throw new UserError(
        `"${key}" is a printer setting. Only process and filament settings can be changed.`,
      );
    } else if (Array.isArray(value)) {
      throw new UserError(`"${key}" is not a filament setting; it takes one value, not a list.`);
    } else {
      processConfig[key] = settingValue(value, processFlat[key]);
      changedKeys.process.push(key);
    }
    changed[key] = settingText(value);
    expected.push({ key, wanted: changed[key], filament: 0 });
  }

  const pauseLayers = [...new Set(job.pauseAtLayers ?? [])].sort((a, b) => a - b);
  if (pauseLayers.some((n) => !Number.isInteger(n) || n < 2))
    throw new UserError("`pause_at_layers` needs whole layer numbers of 2 or higher.");
  if (pauseLayers.length) {
    // Bambu Studio's layer_num template variable is 0-based; layer_num == N - 1 fires before 1-based layer N.
    const pauseGcode = String(machineConfig.machine_pause_gcode || "M400 U1").trim() || "M400 U1";
    const cond = pauseLayers.map((n) => `layer_num == ${n - 1}`).join(" || ");
    const existing = String(machineConfig.layer_change_gcode ?? "");
    machineConfig.layer_change_gcode = `${existing}\n{if ${cond}}\n; pause before layer {layer_num+1}\n${pauseGcode}\n{endif}\n`;
  }

  if (own) {
    const single = objectSettings(lib, await readEntryText(job.file, MODEL_SETTINGS));
    const wins = [...single].filter(([key, values]) =>
      key in (job.settings ?? {})
        ? [...values].some((value) => !sameSetting(value, settingText([job.settings![key]!].flat()[0]!)))
        : job.process !== undefined,
    );
    if (wins.length)
      notes.push(
        `Objects of the project have settings of their own, which win over \`settings\` and \`process\`: ${wins.map(([key, values]) => `${key}=${[...values].map((value) => oneLine(value)).join(" or ")}`).join(", ")}. Change them in Bambu Studio's window.`,
      );
  }

  await mkdir(path.dirname(output), { recursive: true });

  const work = await mkdtemp(path.join(os.tmpdir(), "bambulab-mcp-v2-slice-"));
  try {
    // One filament per input file. A 3MF brings its own assignment, unless the caller names one.
    const assign = files.some((f) => f.filament !== undefined);
    // The plate type a project names for its plates wins over the settings. When another one is on
    // the printer, the slice would heat the bed for the wrong plate, so a copy names the right one.
    let model = job.file;
    const wrong = (type: string | undefined) =>
      type !== undefined && type !== plate && (job.plate !== undefined || !fits(type));
    const updates: Record<string, string> = {};
    if (project.plateTypes.some(wrong)) {
      if (!job.plate)
        notes.push(
          `The project names the build plate "${project.plateTypes.find(wrong)}", which is not known for this printer, so it was sliced for the ${plate}; \`plate\` names another one.`,
        );
      updates[MODEL_SETTINGS] = replacePlateType(await readEntryText(job.file, MODEL_SETTINGS), plate);
    }
    // The layout of a project fits the bed it was made for; on another one the objects would lie outside.
    // So can the prime tower on a bed of the same size that not every nozzle reaches all over (X2D).
    const reach = reachOf(machine);
    const otherReach =
      reach !== "" &&
      project.reach !== reach &&
      // An older project for this printer has no list.
      !(project.reach === "" && project.printer === machine.printer_model);
    const otherBed =
      project.plates.length > 0 &&
      project.bed !== undefined &&
      (project.bed !== (bedOf(machine) ?? project.bed) || otherReach);
    const arrange = job.arrange || otherBed;
    // The command line refuses a project with a script, and a script from a file must not run anyway.
    // On another bed it keeps the prime tower where it was, maybe outside, unless the project already
    // names the new printer.
    // Its list of nozzles is empty or for another printer: with two nozzles "No valid nozzle found".
    // Without the list the command line takes the nozzles of the preset.
    const otherNozzles =
      project.nozzles && ([] as unknown[]).concat(machine.nozzle_diameter ?? []).length > 1;
    // With more filaments than the project has, the command line refuses its flushing volumes and moves
    // the values of one filament to the next. A copy that already has all of them is left alone.
    const moreFilaments = own !== undefined && filaments.length > own.filaments.length;
    if (project.script || otherNozzles || ((otherBed || moreFilaments) && base)) {
      const settings = JSON.parse(await readEntryText(job.file, PROJECT_SETTINGS));
      const kept = (otherBed || moreFilaments) && base ? flushing(settings, base) : undefined;
      updates[PROJECT_SETTINGS] = JSON.stringify({
        ...settings,
        ...(kept ? { ...base, ...kept.values, filament_colour: colors } : {}),
        // On its own bed the prime tower stays where it was.
        ...(kept && !otherBed
          ? Object.fromEntries(TOWER.filter((key) => key in settings).map((key) => [key, settings[key]]))
          : {}),
        post_process: [],
        ...(otherNozzles ? { [NOZZLES]: undefined } : {}),
      });
      if (otherBed && base && project.bed !== bedOf(machine))
        updates[MODEL] = moveToPlates(
          await readEntryText(job.file, MODEL),
          await readEntryText(job.file, MODEL_SETTINGS),
          bedOf(machine) ?? "",
        );
      if (kept?.lost && own && own.filaments.length > 1)
        notes.push(
          "The project's flushing volumes are for another number of filaments or nozzles, so Bambu Studio's own were used.",
        );
    }
    if (project.script) {
      notes.push(
        "The project names a script to run after slicing (post_process). It was left out and did not run.",
      );
    }
    if (project.layers) {
      Object.assign(updates, project.layers.files);
      const heights = project.layers.heights.filter((height) => height !== "?");
      const at = heights.length
        ? ` at ${heights.slice(0, 10).join(", ")}${heights.length > 10 ? ", …" : ""}`
        : "";
      if (project.layers.heights.length)
        notes.push(
          `The project inserts G-code of its own${at}, which is never taken over from a file; it was left out.`,
        );
      if (project.layers.unreadable)
        notes.push(
          "What the project inserts at layers (pauses, filament changes, G-code) could not be read and was left out.",
        );
    }
    // For projects from before 2.0 the command line puts old values over the ones it is given: normal
    // supports instead of trees, another prime tower. With a newer version in the file it does not.
    if (project.old && !/^0?1\./.test(deps.version ?? ""))
      updates[MODEL] = (updates[MODEL] ?? (await readEntryText(job.file, MODEL))).replace(
        APPLICATION,
        (_, start: string) => `${start}02.00.00.00`,
      );
    if (Object.keys(updates).length) {
      model = path.join(work, "project.3mf");
      await patchArchive(job.file, updates, model);
    }
    if (arrange && project.plates.length > 1 && !plateNumber)
      notes.push(
        `The objects of all ${project.plates.length} plates were put on plates anew, so an object can be on another one than before. \`plate_number\` slices one plate alone.`,
      );
    if (otherBed && !job.arrange)
      notes.push(
        project.bed !== (bedOf(machine) ?? project.bed)
          ? `The project was made for a ${project.printer ?? "printer"} with another bed, so its objects were arranged anew.`
          : `The project was made for a ${project.printer ?? "printer"}. Not every nozzle of the ${String(machine.printer_model ?? job.model)} reaches the whole bed, so its objects were arranged anew.`,
      );
    const copied = copyArguments(copies, [model, ...files.slice(1).map((f) => f.file)], project);
    const { x = 0, y = 0, z = 0 } = job.rotate ?? {};
    const args = [
      ...(await loadArguments(work, configs)),
      ...(assign ? ["--load-filament-ids", files.map((f) => f.filament ?? 1).join(",")] : []),
      // 2: a Bambu Studio project keeps its layout, everything else is arranged.
      "--arrange",
      arrange ? "1" : "2",
      "--orient",
      job.autoOrient ? "1" : "0",
      "--ensure-on-bed",
      // Carried out in this order: joined first, so the parts turn and grow together.
      ...(job.assemble ? ["--assemble"] : []),
      ...(x ? ["--rotate-x", String(x)] : []),
      ...(y ? ["--rotate-y", String(y)] : []),
      ...(z ? ["--rotate", String(z)] : []),
      ...(job.scale !== undefined && job.scale !== 1 ? ["--scale", String(job.scale)] : []),
      ...copied.options,
      "--slice",
      String(plateNumber),
      "--outputdir",
      work,
      "--export-3mf",
      "sliced.gcode.3mf",
      ...copied.files,
    ];
    // The command line drops a result.json into its working folder, so it runs in the temporary one.
    const run = await (deps.run ?? runStudio)(deps.bin, args, {
      cwd: work,
      timeoutMs: deps.timeoutMs,
      signal: deps.signal,
    });
    if (run.timedOut) {
      throw new UserError(
        `Slicing took longer than ${Math.round(deps.timeoutMs / 60000)} min and was stopped (BAMBU_SLICE_TIMEOUT_MS sets the limit).`,
      );
    }
    const log = `${run.stdout}\n${run.stderr}`;

    let result: { return_code?: number; error_string?: string } = {};
    try {
      result = JSON.parse(await readFile(path.join(work, "result.json"), "utf8"));
    } catch {
      // The command line writes result.json only when it got far enough.
    }
    const sliced = path.join(work, "sliced.gcode.3mf");
    if (run.code !== 0 || Number(result.return_code ?? 0) !== 0 || !existsSync(sliced)) {
      const code = Number(result.return_code ?? 0) || run.code;
      // Bambu Studio's own texts are written for uploads to MakerWorld.
      const detail =
        exitReason(code) ??
        (result.error_string && result.error_string !== "Success." ? result.error_string : undefined);
      const hint =
        project.plates.length && !arrange && LAYOUT_ERRORS.has(code > 0 ? code - 256 : code)
          ? " The project kept its layout; arrange: true places the objects anew."
          : Object.keys(fromProject).length
            ? ` Settings from the project were used (${Object.keys(fromProject).join(", ")}); \`settings\` changes single ones, and with \`process\` those of its process are left out.`
            : "";
      const replaced = standIns.length
        ? ` ${withoutPreset(standIns).replace(/^t/, "T")}; \`filaments\` names others, counted from filament 1.`
        : "";
      const lastLines = log
        .split("\n")
        // The line after this one names the setting.
        .filter(
          (line, i, all) =>
            /error|fail|^No valid |do not match/i.test(line) ||
            /^Param values in .*error/.test(all[i - 1] ?? ""),
        )
        .slice(-3)
        .join(" | ");
      throw new UserError(
        `Bambu Studio could not slice the model for ${machineName}: ${detail ?? `exit code ${code}`}.${hint}${replaced}${lastLines ? ` Log: ${lastLines.slice(0, 600)}` : ""}`,
      );
    }

    const entries = await readArchive(
      sliced,
      (n) =>
        [PROJECT_SETTINGS, MODEL_SETTINGS, SLICE_INFO].includes(n) ||
        (pauseLayers.length > 0 && /^Metadata\/plate_\d+\.gcode$/.test(n)),
    );
    const decoder = new TextDecoder();
    const entryText = (name: string) => (entries[name] ? decoder.decode(entries[name]) : "");
    // The result names the filaments that print: painted faces, supports and infill included.
    const printing = new Set(
      [...entryText(SLICE_INFO).matchAll(/<filament id="(\d+)"/g)].map((m) => Number(m[1])),
    );
    const missing = standIns.filter((number) => printing.has(number));
    if (missing.length)
      throw new UserError(
        `Not sliced: ${withoutPreset(missing)}, and the model prints with ${missing.length > 1 ? "them" : "it"}. Name what to use instead in \`filaments\`: a list of the project's filaments from number 1 up to ${missing.at(-1)}, in their order. list_presets shows them.`,
      );
    if (standIns.length)
      notes.push(
        `${withoutPreset(standIns).replace(/^t/, "T")}. Nothing is printed with ${standIns.length > 1 ? "them" : "it"}.`,
      );
    // Copies of a project that do not fit are left out without a word.
    const wantedObjects = project.plates[plateNumber - 1];
    if (copies > 1 && wantedObjects) {
      const got = [...entryText(SLICE_INFO).matchAll(/<object [^>]*>/g)].length;
      if (got < wantedObjects * copies)
        throw new UserError(
          `Only ${Math.floor(got / wantedObjects)} of ${copies} copies fit on the plate. Ask for fewer copies, or slice twice.`,
        );
      if (got > wantedObjects * copies)
        throw new UserError(
          `Bambu Studio put ${got} objects on the plate instead of ${wantedObjects * copies}: it miscounts objects that already are on the plate several times. Set the copies in Bambu Studio's window (open_in_bambu_studio).`,
        );
    }
    // Objects too large for the bed are left out without a word, too.
    const wantedInAll = (wantedObjects ?? project.plates.reduce((sum, n) => sum + n, 0)) * copies;
    const slicedInAll = [...entryText(SLICE_INFO).matchAll(/<object [^>]*>/g)].length;
    const missingObjects = project.plates.length && project.own ? wantedInAll - slicedInAll : 0;
    let used: Record<string, unknown>;
    try {
      used = JSON.parse(entryText(PROJECT_SETTINGS));
    } catch {
      throw new UserError("The sliced file holds no readable settings, so they could not be checked.");
    }
    // A project can bring more filaments than were given; those keep what the command line wrote.
    const names = ([] as unknown[]).concat(used.filament_settings_id ?? filaments.map((f) => f.name));
    for (const { key, wanted, filament: number, project: taken } of expected) {
      if (!(key in used)) {
        const similar = Object.keys(used)
          .filter((k) => k.includes(key) || key.includes(k))
          .slice(0, 8);
        throw new UserError(
          `Bambu Studio knows no setting "${key}".${similar.length > 0 ? ` Similar: ${similar.join(", ")}.` : ""}`,
        );
      }
      // Some settings come once per filament, on printers with several nozzles once per nozzle type too.
      const value = ofFilament({ ...used, filament_settings_id: names }, key, number)[0] ?? first(used[key]);
      if (!sameSetting(value, wanted))
        notes.push(
          `${key}${number ? ` of filament ${number + 1}` : ""}: ${taken ? "the project has" : "asked for"} ${wanted}, Bambu Studio used ${value}.`,
        );
    }

    // Bambu Studio's window opens the file as a project and trusts only the settings listed in
    // different_settings_to_system; it resets every other one to the system preset. The command
    // line leaves that list empty, so brim, speeds or infill were lost as soon as the window sliced
    // again. One entry each for the process, every filament and the printer.
    const list = (keys: string[]) =>
      [...new Set(keys)]
        .filter((key) => key in used)
        .sort()
        .join(";");
    const parent = (name: string) => (lib.systemName(name) === name ? "" : lib.systemName(name));
    const written = (key: string, i: number) => {
      const value = ([] as unknown[]).concat(used[key] ?? [])[i];
      return typeof value === "string" ? value : "";
    };
    const already = (i: number) => written("different_settings_to_system", i).split(";").filter(Boolean);
    used.inherits_group = [
      parent(processName),
      ...names.map((_, i) => (filaments[i] ? parent(filaments[i].name) : written("inherits_group", i + 1))),
      "",
    ];
    used.different_settings_to_system = [
      list([...already(0), ...changedKeys.process, ...lib.userChanges(processName)]),
      ...names.map((_, i) =>
        list([
          ...already(i + 1),
          ...(filaments[i] ? [...changedKeys.filaments[i]!, ...lib.userChanges(filaments[i].name)] : []),
        ]),
      ),
      "",
    ];
    await patchArchive(
      sliced,
      {
        [PROJECT_SETTINGS]: JSON.stringify(used, null, 4),
        [MODEL_SETTINGS]: withPlateType(entryText(MODEL_SETTINGS), plate),
      },
      sliced,
    );
    const placed = await placeOutput(sliced, output, job);

    const info = entryText(SLICE_INFO);
    const summary: SliceSummary = {
      output: placed,
      printer: machineName,
      process: processName,
      filament: filament.name,
      filament_source: filament.source,
      ...(filaments.length > 1 ? { filaments: filaments.map((f) => f.name) } : {}),
      plate,
    };
    if (ownProcess || filaments.some((f) => f.keep || f.source === "the project"))
      summary.from_project = true;
    if (Object.keys(fromProject).length > 0) summary.project_settings = fromProject;
    if (Object.keys(changed).length > 0) summary.changed_settings = changed;
    if (pauseLayers.length > 0) {
      summary.pause_at_layers = pauseLayers;
      const gcodeNames = Object.keys(entries).filter((n) => /^Metadata\/plate_\d+\.gcode$/.test(n));
      let maxLayers = 0;
      for (const name of gcodeNames) {
        const text = entryText(name);
        const match =
          /;\s*total layer number:\s*(\d+)/i.exec(text) ??
          /;\s*layer num\/total_layer_count:\s*\d+\/(\d+)/i.exec(text);
        if (match) maxLayers = Math.max(maxLayers, Number(match[1]));
      }
      if (maxLayers > 0) {
        const unreachable = pauseLayers.filter((n) => n > maxLayers);
        if (unreachable.length)
          notes.push(
            `Pause at layer ${unreachable.join(", ")} will not trigger: the print has only ${maxLayers} layer${maxLayers === 1 ? "" : "s"}.`,
          );
      }
    }
    const seconds = Number(xmlAttribute(info, "prediction"));
    const time = printDuration(seconds);
    if (time) {
      summary.print_time = time;
      summary.print_seconds = Math.round(seconds);
    }
    const weight = Number(xmlAttribute(info, "weight"));
    if (weight > 0) summary.filament_g = weight;
    // The first plate, like time and weight; every filament of it.
    const plateInfo = /<plate>[\s\S]*?<\/plate>/.exec(info)?.[0] ?? "";
    const metres = [...plateInfo.matchAll(/<filament [^>]*used_m="([^"]*)"/g)].reduce(
      (sum, m) => sum + (Number(m[1]) || 0),
      0,
    );
    if (metres > 0) summary.filament_m = Math.round(metres * 100) / 100;
    const warnings = sliceWarnings(info);
    if (missingObjects > 0)
      warnings.unshift(
        `Incomplete: only ${slicedInAll} of the project's ${wantedInAll} objects were sliced. The others do not fit on the bed of this printer.`,
      );
    const hardness = job.nozzleType ? NOZZLE_HRC[job.nozzleType] : undefined;
    for (const [i, f] of filaments.entries()) {
      const needed = Number(first(filamentFlats[i]!.required_nozzle_HRC));
      if (!hardness || !(needed > hardness) || (own && !printing.has(i + 1))) continue;
      warnings.push(
        `${f.name} wears a ${job.nozzleType!.replaceAll("_", " ")} nozzle; it is made for a hardened one.`,
      );
    }
    if (warnings.length > 0) summary.warnings = warnings;
    if (notes.length > 0) summary.notes = notes.map((note) => oneLine(note, 2000));
    return summary;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export interface SettingMatch {
  key: string;
  kind: "process" | "filament";
  default: string;
}

const MAX_SETTING_MATCHES = 40;

/**
 * Searches Bambu Studio's editable process and filament settings for a printer and nozzle. Uses
 * `--export-settings` (cached when `cache` is provided) so settings absent from the preset files
 * are found too; falls back to the flattened presets if exporting fails.
 */
export async function searchSettings(
  query: string,
  target: { model: string; nozzle: number },
  deps: SliceDeps & { cache?: Map<string, Promise<Settings>> },
): Promise<{ total: number; matches: SettingMatch[] }> {
  const { presets: lib } = deps;
  const machineName = lib.machinePreset(target.model, target.nozzle);
  const machine = lib.flatten(machineName);
  const processName = lib.processPreset(undefined, machineName, machine);
  const filamentName = lib.filamentPreset(undefined, undefined, machineName, machine).name;
  const cacheKey = `${deps.bin}\0${machineName}\0${processName}\0${filamentName}`;

  const load = async (): Promise<Settings> => {
    try {
      const configs = presetConfigs(lib, {
        machine: machineName,
        process: processName,
        filaments: [filamentName],
      });
      return await allSettings(configs, deps);
    } catch (e) {
      if ((e as Error)?.name === "AbortError") throw e;
      return { ...lib.flatten(processName), ...lib.flatten(filamentName) };
    }
  };
  let all: Settings;
  if (deps.cache) {
    let pending = deps.cache.get(cacheKey);
    if (!pending) {
      pending = load();
      deps.cache.set(cacheKey, pending);
      pending.catch(() => deps.cache?.delete(cacheKey));
    }
    all = await pending;
  } else {
    all = await load();
  }

  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const found: SettingMatch[] = [];
  for (const key of Object.keys(all).sort()) {
    const lower = key.toLowerCase();
    if (terms.length && !terms.every((t) => lower.includes(t))) continue;
    const value = all[key];
    const kind = editableSettingKind(lib, key, value);
    if (!kind) continue;
    const shown = Array.isArray(value)
      ? oneLine([...new Set(value.map(String))].join(", "), 80)
      : oneLine(String(value ?? ""), 80);
    found.push({ key, kind, default: shown });
  }
  return { total: found.length, matches: found.slice(0, MAX_SETTING_MATCHES) };
}

export type { Plate };
