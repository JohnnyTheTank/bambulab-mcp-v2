import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PresetLibrary } from "../../src/studio/presets.js";
import {
  compareWithPresets,
  objectSettings,
  ownSettings,
  projectFilament,
  type Settings,
  takeOver,
} from "../../src/studio/project-settings.js";
import { writePresets } from "../fakes.js";

const MACHINE = "Bambu Lab A1 0.4 nozzle";
const PETG = "Bambu PETG HF @BBL A1";
const PLA = "Bambu PLA Basic @BBL A1";

describe("settings of a project", () => {
  let dir: string;
  let lib: PresetLibrary;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "project-settings-"));
    const presets = await writePresets(dir);
    lib = new PresetLibrary(presets.systemPresets, presets.userPresets);
  });
  afterAll(() => rm(dir, { recursive: true, force: true }));

  /** What the slicer names for the presets alone, with two filaments. */
  const BASE: Settings = {
    printer_settings_id: MACHINE,
    print_settings_id: "0.20mm Standard @BBL A1",
    filament_settings_id: [PETG, PLA],
    nozzle_diameter: ["0.4"],
    wall_loops: "2",
    sparse_infill_density: "15%",
    outer_wall_speed: ["200", "200"],
    nozzle_temperature: ["240", "220"],
    pressure_advance: ["0.02", "0.02"],
  };
  const own = (values: Settings) => ownSettings({ ...BASE, ...values })!;
  const take = (project: ReturnType<typeof own>, over: Partial<Parameters<typeof takeOver>[0]> = {}) =>
    takeOver({
      lib,
      own: project,
      changed: project.changed,
      base: BASE,
      machine: MACHINE,
      process: { name: project.process!, keep: true },
      filaments: project.filaments.map((name) => ({ name, keep: true })),
      settings: new Set(),
      ...over,
    });

  it("finds a filament by its id when neither its name nor its material has a preset", () => {
    const project = own({
      filament_settings_id: ["Acme One", "Acme Two"],
      filament_ids: ["GFG02", "P123"],
      filament_type: ["Acme", "Acme"],
    });
    expect(projectFilament(lib, project, 0, MACHINE)).toEqual({ name: PETG, related: true });
    expect(projectFilament(lib, project, 1, MACHINE)).toBeUndefined();
  });

  it("reads old projects with one value where the slicer has a list", () => {
    // Printers with two nozzles have two values for a process setting.
    const base = { ...BASE, wall_loops: ["2", "2"] };
    const compare = (values: Settings) => compareWithPresets(lib, own(values), base);
    expect(compare({ wall_loops: "2", pressure_advance: "0.02" })).toEqual({
      process: [],
      filaments: [[], []],
      printer: [],
    });
    expect(compare({ wall_loops: "3" }).process).toEqual(["wall_loops"]);
    // One value stands for all of them.
    const other = own({
      outer_wall_speed: "150",
      different_settings_to_system: ["outer_wall_speed", "", "", ""],
    });
    expect(take(other).process).toEqual({ outer_wall_speed: ["150", "150"] });
  });

  it("counts filament settings no preset names as the filament's", () => {
    const project = own({ pressure_advance: ["0.02", "0.05"] });
    expect(compareWithPresets(lib, project, BASE).filaments).toEqual([[], ["pressure_advance"]]);
  });

  it("puts filament values the project does not list back to the default", () => {
    const { filaments, defaults } = take(own({ pressure_advance: ["0.07", "0.05"] }));
    expect(filaments).toEqual([{}, {}]);
    expect(defaults.filaments).toEqual([{ pressure_advance: ["0.02"] }, { pressure_advance: ["0.02"] }]);
    // Listed for the second one, only the first goes back.
    const listed = take(
      own({
        pressure_advance: ["0.07", "0.05"],
        different_settings_to_system: ["", "", "pressure_advance", ""],
      }),
    );
    expect(listed.filaments).toEqual([{}, { pressure_advance: ["0.05"] }]);
    expect(listed.defaults.filaments).toEqual([{ pressure_advance: ["0.02"] }, {}]);
  });

  it("uses the values of the project when the user's own preset has changed since", () => {
    const project = own({
      print_settings_id: "My strong A1",
      inherits_group: ["0.20mm Standard @BBL A1", "", "", ""],
      wall_loops: "6",
      sparse_infill_density: "15%",
      different_settings_to_system: ["wall_loops", "", "", ""],
    });
    // The preset has 4 walls and 40 % infill by now.
    const base = { ...BASE, wall_loops: "4", sparse_infill_density: "40%" };
    expect(take(project, { base }).process).toEqual({ wall_loops: "6", sparse_infill_density: "15%" });
  });

  it("shortens long values from the file in its notes", () => {
    const project = own({
      wall_loops: `5\n\nNext: ${"y".repeat(5000)}`,
      nozzle_temperature: ["240", `9\n${"z".repeat(5000)}`],
      different_settings_to_system: ["wall_loops", "", "nozzle_temperature", ""],
    });
    const { notes } = take(project, {
      process: { name: "0.20mm Standard @BBL A1", keep: false },
      filaments: [
        { name: PETG, keep: true },
        { name: PETG, keep: false },
      ],
    });
    expect(notes).toHaveLength(2);
    for (const note of notes) {
      expect(note).toMatch(/left out, because .*… \(shortened\)/);
      expect(note).not.toContain("\n");
      expect(note.length).toBeLessThan(600);
    }
  });

  it("gives every kind of nozzle its own value", () => {
    const kinds = ["Direct Drive Standard", "Direct Drive High Flow", "Bowden Standard", "Bowden High Flow"];
    const base: Settings = {
      ...BASE,
      print_extruder_variant: kinds,
      print_extruder_id: ["1", "1", "2", "2"],
      outer_wall_speed: ["200", "500", "50", "60"],
    };
    // Made for one direct drive nozzle: the Bowden one keeps the speed of the preset, and the result says so.
    const one = own({
      outer_wall_speed: ["150"],
      different_settings_to_system: ["outer_wall_speed", "", "", ""],
    });
    const taken = take(one, { base });
    expect(taken.process.outer_wall_speed).toEqual(["150", "500", "50", "60"]);
    expect(taken.notes.join()).toMatch(/one kind of nozzle.*: outer_wall_speed\./);
    // The same kinds in another order.
    const other = own({
      print_extruder_variant: [kinds[0]!, kinds[1]!, "Direct Drive E3D High Flow", kinds[2]!, kinds[3]!],
      print_extruder_id: ["1", "1", "1", "2", "2"],
      outer_wall_speed: ["151", "501", "502", "51", "61"],
      different_settings_to_system: ["outer_wall_speed", "", "", ""],
    });
    const mapped = take(other, { base });
    expect(mapped.process.outer_wall_speed).toEqual(["151", "501", "51", "61"]);
    expect(mapped.notes).toEqual([]);
  });

  it("prefers a preset of Bambu Studio over one of the user with a similar name", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "project-settings-user-"));
    const { systemPresets, userPresets } = await writePresets(root);
    const folder = path.join(userPresets, "12345", "filament");
    await mkdir(folder, { recursive: true });
    const name = "Bambu PLA Basic @A1 slow";
    await writeFile(path.join(folder, `${name}.json`), JSON.stringify({ name, inherits: PLA, from: "User" }));
    const mine = new PresetLibrary(systemPresets, userPresets);
    expect(mine.choices("filament", MACHINE)).toContain(name);
    const project = own({ filament_settings_id: ["Bambu PLA Basic @BBL X1C", PETG] });
    expect(projectFilament(mine, project, 0, MACHINE)).toEqual({ name: PLA, related: true });
    await rm(root, { recursive: true, force: true });
  });

  it("names what single objects have for themselves", () => {
    const xml =
      '<config><object id="2"><metadata key="name" value="a"/><metadata key="wall_loops" value="4"/><part id="1"><metadata key="wall_loops" value="6"/></part></object><plate><metadata key="outer_wall_speed" value="1"/></plate></config>';
    expect([...objectSettings(lib, xml)]).toEqual([["wall_loops", new Set(["4", "6"])]]);
  });
});
