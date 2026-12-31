/**
 * The presets and settings a project saved by Bambu Studio brings along, translated to the printer it
 * is sliced for. The command line does not do that: it takes the presets it is given and resets every
 * setting they name, and the project's walls, supports and materials are gone.
 *
 * A project lists the settings that differ from its presets (`different_settings_to_system`). Files the
 * command line wrote leave that list empty, although values differ; they are compared with the presets.
 */
import { METADATA_KEYS, type PresetLibrary } from "./presets.js";

export type Settings = Record<string, unknown>;

/** "25%" and "25 %" are the same, and so are 3 and "3". */
export function sameSetting(used: unknown, wanted: unknown): boolean {
  const [a, b] = [String(used).trim(), String(wanted).trim()];
  if (a === b) return true;
  const [x, y] = [Number(a.replace(/\s*%$/, "")), Number(b.replace(/\s*%$/, ""))];
  return a.endsWith("%") === b.endsWith("%") && Number.isFinite(x) && x === y;
}

/** Text from a file as one line of limited length, so it cannot pass for a line of the result. */
export function oneLine(text: string, max = 200): string {
  const line = text.replace(/[\s\p{C}]+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max)}… (shortened)` : line;
}

const texts = (value: unknown): string[] => ([] as unknown[]).concat(value ?? []).map(String);

/** Older versions write one value where newer ones write a list with the same value for every nozzle. */
function sameValues(a: unknown, b: unknown): boolean {
  const [x, y] = [texts(a), texts(b)];
  if (x.length === y.length) return x.every((value, i) => sameSetting(value, y[i]));
  const all = [...x, ...y];
  return x.length > 0 && y.length > 0 && all.every((value) => sameSetting(value, all[0]));
}

/** The kinds of nozzle that a list has one value for each, e.g. "Direct Drive Standard" of extruder 1. */
interface Nozzles {
  kinds: string[];
  extruders: string[];
}

/** Until 2.0 there was one value, for the only kind of nozzle there was. */
const ONE_NOZZLE: Nozzles = { kinds: ["Direct Drive Standard"], extruders: ["1"] };

/** For every value of the slicer, which value of the project is for that kind of nozzle; -1: none. */
function sameNozzles(count: number, from: Nozzles, to: Nozzles): number[] {
  const own = from.kinds.length === count ? from : count === 1 ? ONE_NOZZLE : undefined;
  return to.kinds.map((kind, i) => {
    const fits = (own?.kinds ?? []).flatMap((k, j) => (k === kind ? [j] : []));
    return fits.find((j) => own!.extruders[j] === to.extruders[i]) ?? fits[0] ?? -1;
  });
}

/**
 * A value in the shape the preset or the slicer has it. Lists with a value per kind of nozzle are matched
 * by that kind: a speed for a direct drive is not for a Bowden nozzle, which keeps the preset's value.
 */
function shaped(value: string[], like: unknown, from?: Nozzles, to?: Nozzles): unknown {
  if (!Array.isArray(like)) return value[0] ?? "";
  // The command line crashes on an empty list.
  if (!like.length) return value;
  if (from && to && like.length === to.kinds.length && (like.length > 1 || value.length > 1)) {
    const places = sameNozzles(value.length, from, to);
    if (places.some((place) => place >= 0))
      return places.map((place, i) => (place >= 0 ? value[place]! : String(like[i])));
  }
  if (value.length === like.length) return value;
  return like.map(() => value[0] ?? "");
}

/**
 * The values of one filament: usually one, on printers with several nozzles one per kind of nozzle.
 * Where there are fewer values than filaments, the first one counts for the rest, as in the slicer.
 */
export function ofFilament(settings: Settings, key: string, filament: number): string[] {
  const all = texts(settings[key]);
  const count = Math.max(1, texts(settings.filament_settings_id).length);
  const owners = texts(settings.filament_self_index);
  if (owners.length === all.length && owners.length > count)
    return all.filter((_, i) => Number(owners[i]) === filament + 1);
  if (filament >= count || !all.length) return [];
  if (all.length < count) return [all[filament] ?? all[0]!];
  const each = Math.floor(all.length / count);
  return all.slice(filament * each, (filament + 1) * each);
}

const processNozzles = (settings: Settings): Nozzles => ({
  kinds: texts(settings.print_extruder_variant),
  extruders: texts(settings.print_extruder_id),
});
const filamentNozzles = (settings: Settings, filament: number): Nozzles => ({
  kinds: ofFilament(settings, "filament_extruder_variant", filament),
  extruders: [],
});

/** What a project says about its presets. */
export interface OwnSettings {
  values: Settings;
  /** The names of its presets; a user's own preset may be missing on this computer. */
  machine?: string;
  process?: string;
  filaments: string[];
  /** The system presets those are based on: process, every filament, printer. "" where it is one itself. */
  parents: string[];
  /** The settings it lists as changed from the system presets. */
  changed: { process: string[]; filaments: string[][]; printer: string[] };
  /** Written by the command line, which names the presets but not what was changed. */
  unlisted: boolean;
}

/** Undefined when the settings name no presets. */
export function ownSettings(values: Settings): OwnSettings | undefined {
  const process = texts(values.print_settings_id)[0];
  const filaments = texts(values.filament_settings_id);
  if (!process || !filaments.length) return undefined;
  const parents = texts(values.inherits_group);
  const lists = texts(values.different_settings_to_system).map((keys) =>
    keys
      .split(";")
      .map((key) => key.trim())
      .filter((key) => /^[a-z]\w*$/i.test(key)),
  );
  // Without one list per preset it is unclear which filament a list belongs to; the first is the process.
  const complete = lists.length === filaments.length + 2;
  return {
    values,
    machine: texts(values.printer_settings_id)[0],
    process,
    filaments,
    parents: parents.length === filaments.length + 2 ? parents : parents.slice(0, 1),
    changed: {
      process: lists[0] ?? [],
      filaments: filaments.map((_, i) => (complete ? lists[i + 1]! : [])),
      printer: complete ? lists.at(-1)! : [],
    },
    // Bambu Studio's window names a parent only for a user's preset, and then lists what it changes.
    unlisted: parents.some(Boolean) && !lists.some((keys) => keys.length),
  };
}

const family = (name: string | undefined) => name?.split(" @")[0]?.trim() || undefined;
const nozzleOf = (settings: Settings) => Number(texts(settings.nozzle_diameter)[0]);

/** The project's process preset, or the one for this printer that comes closest. */
export function projectProcess(
  lib: PresetLibrary,
  own: OwnSettings,
  machineName: string,
  machine: Settings,
): { name: string; note?: string } {
  const available = lib.choices("process", machineName);
  const names = [own.process, own.parents[0]].filter((name): name is string => Boolean(name));
  const known = names.find((name) => available.includes(name));
  if (known) return { name: known };
  // The same preset for another printer: "0.20mm Standard @BBL X1C" → "0.20mm Standard @BBL A1".
  for (const name of names) {
    const same = available.find((n) => !lib.isUser(n) && family(n) === family(name));
    if (same) return { name: same };
  }
  let name = lib.processPreset(undefined, machineName, machine);
  const height = texts(own.values.layer_height)[0];
  if (height && nozzleOf(own.values) === nozzleOf(machine)) {
    try {
      name = lib.processPreset(height, machineName, machine);
    } catch {
      // No preset with that layer height.
    }
  }
  return {
    name,
    note: `The project's process "${oneLine(own.process ?? "")}" does not exist for this printer; ${name} took its place.`,
  };
}

/** The project's filament, or the preset for this printer that comes closest. Undefined: there is none. */
export function projectFilament(
  lib: PresetLibrary,
  own: OwnSettings,
  filament: number,
  machineName: string,
): { name: string; related: boolean; note?: string } | undefined {
  const available = lib.choices("filament", machineName);
  const names = [own.filaments[filament], own.parents[filament + 1]].filter((name): name is string =>
    Boolean(name),
  );
  const known = names.find((name) => available.includes(name));
  if (known) return { name: known, related: true };
  for (const name of names) {
    const same = available.filter((n) => family(n) === family(name));
    // A preset of the user can have the same name with other values.
    const chosen = same.find((n) => !lib.isUser(n)) ?? same[0];
    if (chosen) return { name: chosen, related: true };
  }
  const id = ofFilament(own.values, "filament_ids", filament)[0];
  const byId = id && available.find((n) => !lib.isUser(n) && lib.flatten(n).filament_id === id);
  if (byId) return { name: byId, related: true };
  const type = ofFilament(own.values, "filament_type", filament)[0];
  const generic = type && available.find((n) => family(n) === `Generic ${type}`);
  if (!generic) return undefined;
  return {
    name: generic,
    related: false,
    note: `The project's filament "${oneLine(names[0] ?? "")}" has no preset for this printer; ${generic} took its place.`,
  };
}

/** G-code and scripts run on the printer or this computer; a file does not get to bring them. */
const CODE = /_gcode$|^post_process$/;
/** Printer settings that no preset names; `kindOf` of the presets knows the others. */
const PRINTER =
  /^extruder_|^nozzle_volume_type$|^start_end_points$|^use_firmware_retraction$|^use_relative_e_distances$/;
/** Names, identities and what belongs to the printer or to the slicer itself. */
const NOT_OURS =
  /_settings_id$|^compatible_|^curr_bed_type$|^version$|^print_host|^printhost|^bed_custom_|^thumbnail|_notes$|^exclude_object$|^has_filament_switcher$|^enable_filament_dynamic_map$|^filament_map_mode$/;
/** Lengths that were chosen for the nozzle. */
const FOR_NOZZLE = /^(initial_)?layer_height$|^initial_layer_print_height$|line_width$/;
/** Filament settings no preset names. */
const FILAMENT_EXTRAS = new Set([
  "enable_overhang_bridge_fan",
  "enable_pressure_advance",
  "first_x_layer_part_fan_speed",
  "ironing_fan_speed",
  "overhang_threshold_participating_cooling",
  "pressure_advance",
]);

const usable = (key: string) => !METADATA_KEYS.has(key) && !CODE.test(key) && !NOT_OURS.test(key);

/** Which preset a setting belongs to, for settings the project does not list. */
function kindOf(lib: PresetLibrary, key: string, value: unknown): string | undefined {
  if (!usable(key) || PRINTER.test(key)) return undefined;
  const kind = lib.kindOf(key) ?? (FILAMENT_EXTRAS.has(key) ? "filament" : undefined);
  return kind ?? (Array.isArray(value) ? undefined : "process");
}

/** Whether `slice_model` accepts `key` as a process or filament setting (never G-code, scripts or printer settings). */
export function editableSettingKind(
  lib: PresetLibrary,
  key: string,
  value: unknown,
): "process" | "filament" | undefined {
  const kind = kindOf(lib, key, value);
  return kind === "process" || kind === "filament" ? kind : undefined;
}

/** The presets a project without a list of its changes has to be compared with, if all are known here. */
export function referencePresets(
  lib: PresetLibrary,
  own: OwnSettings,
): { machine: string; process: string; filaments: string[] } | undefined {
  const system = (name: string | undefined, parent: string | undefined) =>
    [parent, name].find((n): n is string => Boolean(n && lib.has(n) && !lib.isUser(n)));
  const machine = system(own.machine, own.parents.at(-1));
  const process = system(own.process, own.parents[0]);
  const filaments = own.filaments.map((name, i) => system(name, own.parents[i + 1]));
  if (!machine || !process || !filaments.every((name) => name !== undefined)) return undefined;
  return { machine, process, filaments };
}

/** The changes of a project that does not list them: what differs from its presets. */
export function compareWithPresets(
  lib: PresetLibrary,
  own: OwnSettings,
  reference: Settings,
): OwnSettings["changed"] {
  const changed = { process: [] as string[], filaments: own.filaments.map(() => [] as string[]) };
  for (const [key, value] of Object.entries(reference)) {
    if (!(key in own.values) || sameValues(own.values[key], value)) continue;
    const kind = kindOf(lib, key, value);
    if (kind === "process") changed.process.push(key);
    else if (kind === "filament")
      changed.filaments.forEach((keys, i) => {
        if (!sameValues(ofFilament(own.values, key, i), ofFilament(reference, key, i))) keys.push(key);
      });
  }
  return { ...changed, printer: [] };
}

export interface TakeOver {
  /** The project's changes to the process, in the shape the slicer has them. */
  process: Settings;
  /** The same for every filament of the print. */
  filaments: Settings[];
  /**
   * What the presets do not name, and the project has without listing it as a change. The command line
   * keeps such a value; Bambu Studio's window goes back to the default, and so do we.
   */
  defaults: { machine: Settings; process: Settings; filaments: Settings[] };
  /** Changes that the preset has as well by now: nothing to set, but the slicer must not lose them. */
  same: { key: string; value: string; filament: number }[];
  notes: string[];
}

/** The changes of a project for the presets it is sliced with. */
export function takeOver({
  lib,
  own,
  changed,
  base,
  machine,
  process,
  filaments,
  settings,
}: {
  lib: PresetLibrary;
  own: OwnSettings;
  changed: OwnSettings["changed"];
  /** Every setting the slicer knows, with the values of the presets alone. */
  base: Settings;
  /** The printer preset. */
  machine: string;
  /** The process preset; `keep` when it stands for the project's own. */
  process: { name: string; keep: boolean };
  filaments: { name: string; keep: boolean }[];
  /** The settings the caller names; they win. */
  settings: ReadonlySet<string>;
}): TakeOver {
  const notes: string[] = [];
  const code = new Set<string>();
  const unknown = new Set<string>();
  const nozzle = new Set<string>();
  const otherKind = new Set<string>();
  const printer = new Set(changed.printer);
  const otherNozzle = nozzleOf(own.values) > 0 && nozzleOf(own.values) !== nozzleOf(base);
  const show = (value: string[]) => oneLine(new Set(value).size > 1 ? value.join(", ") : (value[0] ?? ""));

  /** The keys that can be taken over, and differ from the preset; the others end up in the notes. */
  const pick = (
    keys: string[],
    value: (key: string) => string[],
    preset: (key: string) => unknown,
    result: (key: string) => unknown,
    same: (key: string) => void,
  ) =>
    [...new Set(keys)].filter((key) => {
      if (settings.has(key) || !(key in own.values)) return false;
      if (CODE.test(key)) {
        // An empty one is no loss.
        if (value(key).some((text) => text.trim()) && !sameValues(value(key), preset(key))) code.add(key);
        return false;
      }
      // Bambu Studio lists these under the printer; from elsewhere they would get past its preset.
      if (PRINTER.test(key) || lib.kindOf(key) === "machine") {
        if (!sameValues(value(key), preset(key))) printer.add(key);
        return false;
      }
      if (!usable(key)) return false;
      if (!(key in base)) {
        unknown.add(key);
        return false;
      }
      if (!value(key).length) return false;
      if (sameValues(result(key), preset(key))) {
        same(key);
        return false;
      }
      if (otherNozzle && FOR_NOZZLE.test(key)) {
        nozzle.add(key);
        return false;
      }
      return true;
    });

  const same: TakeOver["same"] = [];
  // OrcaSlicer also knows line widths in percent of the nozzle; Bambu Studio takes "105%" for 105 mm.
  const processValue = (key: string) =>
    texts(own.values[key]).map((value) =>
      key.endsWith("line_width") && /%\s*$/.test(value) && nozzleOf(own.values) > 0
        ? String(Number(((Number.parseFloat(value) / 100) * nozzleOf(own.values)).toFixed(3)))
        : value,
    );
  /** The nozzles that print have the kind "… Standard"; for the others the preset's value does no harm. */
  const foreign = (key: string, value: string[], from: Nozzles, to: Nozzles, like: unknown) => {
    if (texts(like).length !== to.kinds.length || to.kinds.length < 2) return;
    const places = sameNozzles(value.length, from, to);
    if (places.some((place) => place >= 0) && places.some((p, i) => p < 0 && /Standard$/.test(to.kinds[i]!)))
      otherKind.add(key);
  };
  const [ownNozzles, itsNozzles] = [processNozzles(own.values), processNozzles(base)];
  const processResult = (key: string) => shaped(processValue(key), base[key], ownNozzles, itsNozzles);
  const processKeys = pick(
    [
      ...changed.process,
      // The user's preset may have been changed since; the project says what it was sliced with.
      ...(process.keep && process.name === own.process ? lib.userChanges(process.name) : []),
    ],
    processValue,
    (key) => base[key],
    processResult,
    (key) => process.keep && same.push({ key, value: texts(processResult(key))[0]!, filament: 0 }),
  );
  if (!process.keep && processKeys.length)
    notes.push(
      `The project's own process settings were left out, because \`process\` was given: ${processKeys.map((key) => `${key}=${show(processValue(key))}`).join(", ")}. Without \`process\` they are used; \`settings\` adds single ones.`,
    );
  const result: TakeOver = {
    process: Object.fromEntries(process.keep ? processKeys.map((key) => [key, processResult(key)]) : []),
    filaments: [],
    defaults: { machine: {}, process: {}, filaments: [] },
    same,
    notes,
  };

  if (process.keep)
    for (const key of processKeys) foreign(key, processValue(key), ownNozzles, itsNozzles, base[key]);

  for (const [i, filament] of filaments.entries()) {
    const [from, to] = [filamentNozzles(own.values, i), filamentNozzles(base, i)];
    const value = (key: string) => ofFilament(own.values, key, i);
    const preset = (key: string) => ofFilament(base, key, i);
    const shape = (key: string) => shaped(value(key), preset(key), from, to);
    const keys = pick(
      [
        ...(changed.filaments[i] ?? []),
        ...(filament.keep && filament.name === own.filaments[i] ? lib.userChanges(filament.name) : []),
      ],
      value,
      preset,
      shape,
      (key) => filament.keep && same.push({ key, value: texts(shape(key))[0]!, filament: i }),
    );
    if (!filament.keep && keys.length)
      notes.push(
        `The project's settings for its filament ${i + 1} (${oneLine(own.filaments[i] ?? "")}) were left out, because ${filament.name} is used instead: ${keys.map((key) => `${key}=${show(value(key))}`).join(", ")}.`,
      );
    result.filaments.push(Object.fromEntries(filament.keep ? keys.map((key) => [key, shape(key)]) : []));
    if (filament.keep) for (const key of keys) foreign(key, value(key), from, to, preset(key));
    result.defaults.filaments.push({});
  }

  const [machineFlat, processFlat, filamentFlats] = [
    lib.flatten(machine),
    lib.flatten(process.name),
    filaments.map(({ name }) => lib.flatten(name)),
  ];
  for (const [key, value] of Object.entries(base)) {
    if (!(key in own.values) || settings.has(key) || sameValues(own.values[key], value)) continue;
    // The printer's: also what the project lists without a preset naming it. An empty list crashes the slicer.
    if (
      !(key in machineFlat) &&
      (lib.kindOf(key) === "machine" || key === "start_end_points" || printer.has(key)) &&
      !(Array.isArray(value) && !value.length)
    )
      result.defaults.machine[key] = value;
    const kind = kindOf(lib, key, value);
    if (kind === "process" && !(key in processFlat) && !(key in result.process))
      result.defaults.process[key] = value;
    if (kind === "filament")
      filamentFlats.forEach((flat, i) => {
        const standard = ofFilament(base, key, i);
        if (standard.length && !(key in flat) && !(key in result.filaments[i]!))
          result.defaults.filaments[i]![key] = standard;
      });
  }

  const list = (keys: Set<string>) => [...keys].sort().join(", ");
  if (nozzle.size)
    notes.push(
      `The project was made for a ${nozzleOf(own.values)} mm nozzle, so these of its settings were left out: ${list(nozzle)}.`,
    );
  if (otherKind.size)
    notes.push(
      `The project has no values for one kind of nozzle of this printer (e.g. a Bowden one), which keeps those of the preset: ${list(otherKind)}.`,
    );
  if (code.size)
    notes.push(
      `The project brings G-code or scripts of its own, which are never taken over from a file: ${list(code)}.`,
    );
  if (unknown.size)
    notes.push(`This Bambu Studio does not know these settings of the project: ${list(unknown)}.`);
  if (printer.size)
    notes.push(`The project changes settings of the printer; its standard ones were used: ${list(printer)}.`);
  return result;
}

/** The settings single objects and parts of a project have for themselves; they win over all others. */
export function objectSettings(lib: PresetLibrary, modelSettings: string): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  const objects = modelSettings.replace(/<plate>[\s\S]*?<\/plate>/g, "");
  for (const [, key, value] of objects.matchAll(/<metadata key="([^"]*)" value="([^"]*)"/g))
    if (lib.kindOf(key!) === "process") found.set(key!, (found.get(key!) ?? new Set()).add(value!));
  return found;
}

/** How much is flushed at a change of filament. Belongs to the project, and no preset names it. */
const FLUSHING = [
  "flush_multiplier",
  "flush_multiplier_fast",
  "flush_volumes_matrix",
  "flush_volumes_vector",
];

/** The project's flushing volumes for a copy with other settings. `lost`: they are for another number of filaments or nozzles. */
export function flushing(own: Settings, base: Settings): { values: Settings; lost: boolean } {
  const values: Settings = {};
  let lost = false;
  for (const key of FLUSHING.filter((k) => k in own && k in base)) {
    const [mine, usual] = [texts(own[key]), texts(base[key])];
    if (mine.length === usual.length) values[key] = shaped(mine, base[key]);
    else if (!sameValues(mine, usual)) lost = true;
  }
  return { values, lost };
}

/** An attribute as Bambu Studio writes it. */
const ATTRIBUTE = '\\s+[a-z_]+="[^"<]*"';
/** Everything Bambu Studio writes into the list of what is inserted at layers. */
const LAYER_FILE = new RegExp(
  `^\\ufeff?(?:\\s|<\\?xml version="1\\.0"(?: encoding="utf-8")?\\s*\\?>|</?(?:custom_gcodes_per_layer|plate)>|<custom_gcodes_per_layer/>|<(?:plate_info|mode|layer)(?:${ATTRIBUTE})*\\s*/>)*$`,
  "i",
);
/** Bambu Studio writes about 100 characters for a layer. More than this only costs time and memory. */
const MAX_LAYER_FILE = 2_000_000;
const LAYER_ATTRIBUTES = new Set(["top_z", "type", "extruder", "color", "extra", "gcode"]);

/**
 * What a project inserts at a layer, without G-code of its own: filament changes (type 2), pauses (1) and
 * the place for the printer preset's template (3) stay. So does a colour change (0), unless it brings text,
 * which the slicer writes into the G-code. Everything else is taken out, also entries without a type.
 * `heights` names what was taken out. A file that looks different from what Bambu Studio writes is emptied
 * (`unreadable`): its parser could find an entry this one does not see.
 */
export function withoutLayerCode(xml: string): { xml: string; heights: string[]; unreadable?: true } {
  if (xml.length > MAX_LAYER_FILE || !LAYER_FILE.test(xml))
    return {
      xml: '<?xml version="1.0" encoding="utf-8"?>\n<custom_gcodes_per_layer/>\n',
      heights: [],
      unreadable: true,
    };
  const heights: string[] = [];
  const kept = xml.replace(/<layer\b[^>"]*(?:"[^"]*"[^>"]*)*>/gi, (layer) => {
    const attributes = [...layer.matchAll(/([a-z_]+)="([^"]*)"/gi)].map(
      ([, name, value]) => [name!, value!] as const,
    );
    const { type, extra = "", top_z } = Object.fromEntries(attributes);
    // Twice the same name: the slicer may take the other one.
    const plain =
      new Set(attributes.map(([name]) => name)).size === attributes.length &&
      attributes.every(([name]) => LAYER_ATTRIBUTES.has(name));
    if (plain && (/^[1-3]$/.test(type ?? "") || (type === "0" && !extra.trim()))) return layer;
    heights.push(Number(top_z) > 0 ? `${Number(Number(top_z).toFixed(2))} mm` : "?");
    return "";
  });
  return { xml: kept, heights };
}
