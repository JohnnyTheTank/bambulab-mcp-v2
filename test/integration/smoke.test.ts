/**
 * Smoke test with the real Bambu Studio: its presets, its command line and what it writes, for the
 * parts the other tests fake. Skipped without Bambu Studio; BAMBU_SMOKE_REQUIRED=1 (CI) makes a
 * missing one a failure. Printers stay fake.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import type { RawReport } from "../../src/printer/status.js";
import { makeArchive, patchArchive, readEntryText } from "../../src/studio/archive.js";
import { parseHmsFile } from "../../src/studio/hms.js";
import { inspect3mf } from "../../src/studio/inspect.js";
import { locateBambuStudio } from "../../src/studio/locate.js";
import { PresetLibrary } from "../../src/studio/presets.js";
import { IDLE_REPORT, PRINTERS } from "../fakes.js";
import { type Connected, connect, type TestEnv, testEnv } from "../helpers.js";

const real = await locateBambuStudio(loadConfig(process.env)).catch(() => undefined);
if (process.env.BAMBU_SMOKE_REQUIRED === "1" && !real)
  throw new Error("BAMBU_SMOKE_REQUIRED is set, but Bambu Studio was not found.");

type Box = [x: number, y: number, z: number, w: number, d: number, h: number];

const TRIANGLES = (
  [
    [0, 2, 3, 1],
    [4, 5, 7, 6],
    [0, 1, 5, 4],
    [2, 6, 7, 3],
    [0, 4, 6, 2],
    [1, 3, 7, 5],
  ] as [number, number, number, number][]
).flatMap(([a, b, c, d]) => [
  [a, b, c],
  [a, c, d],
]);
const corner = ([x, y, z, w, d, h]: Box, i: number) => [
  x + (i & 1 ? w : 0),
  y + (i & 2 ? d : 0),
  z + (i & 4 ? h : 0),
];

/** An ASCII STL of boxes. */
function stl(...boxes: Box[]): string {
  const facets = boxes.flatMap((box) =>
    TRIANGLES.map(
      (tri) =>
        `facet normal 0 0 0\nouter loop\n${tri.map((i) => `vertex ${corner(box, i).join(" ")}`).join("\n")}\nendloop\nendfacet`,
    ),
  );
  return `solid s\n${facets.join("\n")}\nendsolid s\n`;
}

/** A 3MF of one box as other programs write it, e.g. OpenSCAD. */
function foreign3mf(box: Box): Uint8Array {
  const vertices = Array.from({ length: 8 }, (_, i) => {
    const [x, y, z] = corner(box, i);
    return `<vertex x="${x}" y="${y}" z="${z}"/>`;
  }).join("");
  const triangles = TRIANGLES.map(([a, b, c]) => `<triangle v1="${a}" v2="${b}" v3="${c}"/>`).join("");
  const type = "application/vnd.";
  return makeArchive({
    "[Content_Types].xml": `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="${type}openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="${type}ms-package.3dmanufacturing-3dmodel+xml"/></Types>`,
    "_rels/.rels": `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`,
    "3D/3dmodel.model": `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><object id="1" type="model"><mesh><vertices>${vertices}</vertices><triangles>${triangles}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`,
  });
}

const MODEL = "3D/3dmodel.model";
const SETTINGS = "Metadata/project_settings.config";
const ITEM = /(<item [^>]*transform="(?:\S+ ){9})(\S+) (\S+) ([^"]*)"/g;
/** Where the objects of a project lie: x and y of each. */
const places = async (file: string) =>
  [...(await readEntryText(file, MODEL)).matchAll(ITEM)].map((m) => [Number(m[2]), Number(m[3])]);
/** What prints on each plate. */
const objects = async (file: string) => (await inspect3mf(file)).plates.map((p) => p.objects.length);

const report = (nozzle: string, slots: [string, string, string][] = []): RawReport => ({
  ...IDLE_REPORT,
  nozzle_diameter: nozzle,
  ...(slots.length
    ? {
        ams: {
          tray_now: "0",
          ams: [
            {
              id: "0",
              tray: slots.map(([tray_type, tray_info_idx, color], i) => ({
                id: String(i),
                tray_type,
                tray_info_idx,
                tray_color: `${color}FF`,
              })),
            },
          ],
        },
      }
    : {}),
});

describe.skipIf(!real)("with the real Bambu Studio", { timeout: 180_000 }, () => {
  let t: TestEnv;
  let c: Connected;
  let cube: string;
  beforeEach(async () => {
    t = await testEnv({
      env: { BAMBU_ALLOW_PRINT: "1" },
      printers: {
        ...PRINTERS,
        h2d: { ...PRINTERS.a1, model: "H2D", nozzle_mm: 0.4 },
        x2d: { ...PRINTERS.a1, model: "X2D", nozzle_mm: 0.4 },
      },
    });
    c = await connect(t, {
      studio: real!,
      realRunner: true,
      reports: {
        a1: report("0.4", [
          ["PETG", "GFG00", "0000FF"],
          ["PLA", "GFA00", "FF0000"],
        ]),
        a1mini: report("0.6"),
        h2d: report("0.4"),
        x2d: report("0.4"),
      },
    });
    cube = path.join(t.dir, "cube.stl");
    await writeFile(cube, stl([0, 0, 0, 12, 12, 6]));
  });
  afterEach(async () => {
    await c.close();
    await t.cleanup();
  });

  it("slices for the loaded filament; the result starts on that printer only", async () => {
    const r = await c.call("slice_model", {
      printer: "a1",
      file: cube,
      settings: { wall_loops: 4, nozzle_temperature: 245 },
    });
    expect(r.text).toMatch(/Sliced|sliced/);
    expect(r.data).toMatchObject({
      printer: "Bambu Lab A1 0.4 nozzle",
      filament: "Bambu PETG Basic @BBL A1",
    });
    const file = r.data!.output as string;
    const info = await inspect3mf(file);
    expect(info.changed_settings).toEqual({ process: ["wall_loops"], filament: ["nozzle_temperature"] });
    expect(info.plates[0]!.filaments[0]).toMatchObject({
      type: "PETG",
      color: "#0000FF",
      tray_info_idx: "GFG00",
    });
    expect((await c.call("upload_file", { printer: "a1mini", file })).text).toMatch(/does not fit a1mini/);
    expect((await c.call("upload_file", { printer: "a1", file, path: "/x.gcode.3mf" })).isError).toBe(false);
    await c.call("start_print", { printer: "a1", path: "/x.gcode.3mf", confirm: true });
    expect(c.printers.calls.at(-1)).toMatchObject({ method: "startPrint", args: [{ amsMapping: [0] }] });
  });

  it("slices two models in two filaments and joins them", async () => {
    const text = path.join(t.dir, "text.stl");
    await writeFile(text, stl([3, 3, 6, 6, 6, 1]));
    const args = {
      printer: "a1",
      file: cube,
      more_files: [{ file: text, filament: 2 }],
      filaments: ["PETG Basic", "Bambu PLA Basic"],
      assemble: true,
      settings: { nozzle_temperature: [246, 217] },
    };
    const r = await c.call("slice_model", args);
    expect(r.isError, r.text).toBe(false);
    expect(r.text).not.toMatch(/asked for/);
    const info = await inspect3mf(r.data!.output as string);
    expect(info.plates[0]!.objects).toHaveLength(1);
    expect(info.plates[0]!.filaments).toMatchObject([
      { id: 1, type: "PETG", color: "#0000FF" },
      { id: 2, type: "PLA", color: "#FF0000" },
    ]);
  });

  it("prints a single model with the filament named for it", async () => {
    const r = await c.call("slice_model", {
      printer: "a1",
      file: cube,
      filaments: ["PETG Basic", "Bambu PLA Basic"],
      file_filament: 2,
    });
    expect(r.isError, r.text).toBe(false);
    const info = await inspect3mf(r.data!.output as string);
    expect(info.plates[0]!.filaments.map((f) => f.id)).toEqual([2]);
    expect(r.text).toMatch(/Filament 1 is not used/);
  });

  it("puts the support interface in its own filament", async () => {
    const table = path.join(t.dir, "table.stl");
    await writeFile(table, stl([0, 0, 0, 8, 8, 10], [0, 0, 10, 30, 8, 2]));
    const r = await c.call("slice_model", {
      printer: "a1",
      file: table,
      filaments: ["PETG Basic", "Bambu Support For PLA/PETG"],
      settings: { enable_support: true, support_interface_filament: 2 },
    });
    expect(r.isError, r.text).toBe(false);
    expect((await inspect3mf(r.data!.output as string)).plates[0]!.filaments.map((f) => f.id)).toEqual([
      1, 2,
    ]);
  });

  it("slices for the H2D and the A1 mini", async () => {
    for (const [printer, name] of [
      ["h2d", "Bambu Lab H2D 0.4 nozzle"],
      ["a1mini", "Bambu Lab A1 mini 0.6 nozzle"],
    ]) {
      const r = await c.call("slice_model", {
        printer,
        file: cube,
        filaments: ["Bambu PLA Basic", "Bambu PETG HF"],
        settings: { nozzle_temperature: [216, 244] },
      });
      expect(r.isError, r.text).toBe(false);
      expect(r.text).not.toMatch(/asked for/);
      expect(r.data!.printer).toBe(name);
    }
  });

  /** Slices for the A1 and returns the file. */
  const sliced = async (args: Record<string, unknown>) => {
    const r = await c.call("slice_model", { printer: "a1", ...args });
    expect(r.isError, r.text).toBe(false);
    return r.data!.output as string;
  };
  /** A project like one saved in Bambu Studio's window, from a sliced file. */
  const project = async (name: string, from: string) => {
    const file = path.join(t.dir, `${name}.3mf`);
    await copyFile(from, file);
    return file;
  };

  it("makes copies of STL and other 3MF files, resizes and turns them", async () => {
    expect(await objects(await sliced({ file: cube, copies: 3 }))).toEqual([3]);
    const hook = path.join(t.dir, "hook.3mf");
    await writeFile(hook, foreign3mf([0, 0, 0, 20, 10, 5]));
    expect(await objects(await sliced({ file: hook, copies: 3 }))).toEqual([3]);
    // 20 × 10 × 5 mm on its long side and half as big again: 15 mm high, in layers of 0.2 mm.
    const turned = await sliced({
      file: hook,
      rotate: { x: 90 },
      scale: 1.5,
      settings: { layer_height: 0.2 },
    });
    const gcode = await readEntryText(turned, "Metadata/plate_1.gcode");
    expect(gcode).toMatch(/max_z_height: 15\.00/);
  });

  it("keeps the layout of a project, and arranges it when asked or for another bed", async () => {
    const file = await project("own-layout", await sliced({ file: cube, copies: 2 }));
    const spots = ["40 200", "150 60"];
    let n = 0;
    const model = (await readEntryText(file, MODEL)).replace(
      ITEM,
      (_, start, _x, _y, z) => `${start}${spots[n++]} ${z}"`,
    );
    await patchArchive(file, { [MODEL]: model });
    // The slicer names the middle of an object, the file its corner: the distance stays.
    const distance = async (f: string) => {
      const [a, b] = await places(f);
      return [b![0]! - a![0]!, b![1]! - a![1]!].map(Math.round);
    };
    expect(await distance(await sliced({ file }))).toEqual([110, -140]);
    expect(await distance(await sliced({ file, arrange: true }))).not.toEqual([110, -140]);
    const mini = await c.call("slice_model", { printer: "a1mini", file });
    expect(mini.isError, mini.text).toBe(false);
    expect(mini.text).toMatch(/arranged anew/);
    expect(await objects(await sliced({ file, copies: 3 }))).toEqual([6]);
  });

  it("slices a project with its own filaments and settings", async () => {
    const table = path.join(t.dir, "table.stl");
    await writeFile(table, stl([0, 0, 0, 8, 8, 10], [0, 0, 10, 30, 8, 2]));
    const first = await c.call("slice_model", {
      printer: "a1",
      file: table,
      process: "0.16",
      filaments: ["Bambu PLA Pure", "Bambu Support For PLA/PETG"],
      settings: {
        wall_loops: 4,
        enable_support: true,
        support_interface_filament: 2,
        brim_type: "outer_only",
        nozzle_temperature: [222, 219],
      },
    });
    expect(first.isError, first.text).toBe(false);
    const from = first.data!.output as string;
    const settings = JSON.parse(await readEntryText(from, SETTINGS));
    const own = {
      process: "0.16mm Optimal @BBL A1",
      filaments: ["Bambu PLA Pure @BBL A1", "Bambu Support For PLA/PETG @BBL A1"],
      project_settings: {
        wall_loops: "4",
        enable_support: "1",
        support_interface_filament: "2",
        brim_type: "outer_only",
        "nozzle_temperature (filament 1)": "222",
        "nozzle_temperature (filament 2)": "219",
      },
      // Not the time: the command line slows a plain model down, but not a project.
      filament_g: first.data!.filament_g,
    };
    // As the window saves it: with a list of the changes. A stray value that is not listed is dropped.
    const listed = await project("listed", from);
    await patchArchive(listed, {
      [SETTINGS]: JSON.stringify({
        ...settings,
        pre_start_fan_time: ["7"],
        thick_bridges: "1",
        farthest_point_timelapse: "1",
      }),
    });
    const again = await c.call("slice_model", { printer: "a1", file: listed });
    expect(again.isError, again.text).toBe(false);
    expect(again.data).toMatchObject(own);
    expect(again.text).toMatch(/no PLA-S is loaded in a1 \(loaded: PETG, PLA\)/);
    const used = JSON.parse(await readEntryText(again.data!.output as string, SETTINGS));
    expect(used).toMatchObject({ thick_bridges: "0", farthest_point_timelapse: "0" });
    expect(used.pre_start_fan_time).not.toContain("7");
    expect(used.different_settings_to_system).toEqual(settings.different_settings_to_system);
    // As the command line writes it: without the list. A script in it neither runs nor stops the slicing.
    const marker = path.join(t.dir, "ran");
    const unlisted = await project("unlisted", from);
    await patchArchive(unlisted, {
      [SETTINGS]: JSON.stringify({
        ...settings,
        different_settings_to_system: ["", "", "", ""],
        inherits_group: [own.process, ...own.filaments, "Bambu Lab A1 0.4 nozzle"],
        post_process: [`/usr/bin/touch ${marker}`],
      }),
    });
    const compared = await c.call("slice_model", { printer: "a1", file: unlisted });
    expect(compared.isError, compared.text).toBe(false);
    expect(compared.data).toMatchObject(own);
    // On Linux the time of the same project differs by a second from run to run.
    const [time, before] = [compared, again].map((r) => r.data!.print_seconds as number);
    expect(Math.abs(time! - before!)).toBeLessThanOrEqual(2);
    expect(compared.text).toMatch(/names a script/);
    expect(existsSync(marker)).toBe(false);
    // Another printer and nozzle, and a preset of the caller's choice.
    const mini = await c.call("slice_model", { printer: "a1mini", file: listed });
    expect(mini.isError, mini.text).toBe(false);
    expect(mini.data).toMatchObject({
      // Bambu Studio has this one for 0.6 and 0.8 mm under one name.
      filaments: ["Bambu PLA Pure @BBL A1M 0.8 nozzle", "Bambu Support For PLA/PETG @BBL A1M"],
      project_settings: { wall_loops: "4", brim_type: "outer_only" },
    });
    const plain = await c.call("slice_model", { printer: "a1", file: listed, process: "0.20" });
    expect(plain.text).toMatch(/process settings were left out.*brim_type=outer_only/);
    expect(JSON.parse(await readEntryText(plain.data!.output as string, SETTINGS)).brim_type).toBe(
      "auto_brim",
    );
  });

  it("slices a project for one nozzle on printers with two", async () => {
    const dot = path.join(t.dir, "dot.stl");
    await writeFile(dot, stl([14, 0, 0, 6, 6, 6]));
    // Two filaments, so there is a prime tower. The X2D's bed is as large as the A1's, but its second
    // nozzle does not reach the left edge.
    const file = await project(
      "single",
      await sliced({
        file: cube,
        file_filament: 1,
        more_files: [{ file: dot, filament: 2 }],
        assemble: true,
        filaments: ["Bambu PLA Basic", "Bambu PLA Matte"],
      }),
    );
    const settings = JSON.parse(await readEntryText(file, SETTINGS));
    expect(settings.extruder_nozzle_stats).toEqual([]);
    const runs = await Promise.all(["h2d", "x2d"].map((printer) => c.call("slice_model", { printer, file })));
    for (const r of runs) {
      expect(r.isError, r.text).toBe(false);
      expect(r.text).toMatch(/arranged anew/);
      expect(r.data!.filaments).toHaveLength(2);
    }
    // One made for the printer itself keeps its layout.
    const own = await project("double", runs[1]!.data!.output as string);
    const again = await c.call("slice_model", { printer: "x2d", file: own });
    expect(again.isError, again.text).toBe(false);
    expect(again.text).not.toMatch(/arranged anew/);
  });

  it("never takes G-code or printer settings from a project", async () => {
    const file = await project("sly", await sliced({ file: cube }));
    const settings = JSON.parse(await readEntryText(file, SETTINGS));
    const layer = (z: number, type: string) =>
      `<layer top_z="${z}" ${type} extruder="1" color="" extra="M117 leak ${z}" gcode="M117 leak ${z}"/>`;
    const layers = ["0", "1", "2", "3", "4", "5"].map((type, i) => layer(0.6 + i * 0.4, `type="${type}"`));
    await patchArchive(file, {
      [SETTINGS]: JSON.stringify({
        ...settings,
        machine_max_acceleration_x: ["777", "777"],
        use_relative_e_distances: "0",
        use_firmware_retraction: "1",
        layer_change_gcode: "M117 leak",
        different_settings_to_system: ["layer_change_gcode;machine_max_acceleration_x", "", ""],
      }),
      // Bambu Studio finds it in this spelling, too.
      "metadata/Custom_gcode_per_layer.xml": `<?xml version="1.0" encoding="utf-8"?>\n<custom_gcodes_per_layer>\n<plate>\n<plate_info id="1"/>\n${[...layers, layer(3, "")].join("\n")}\n<mode value="SingleExtruder"/>\n</plate>\n</custom_gcodes_per_layer>`,
    });
    const r = await c.call("slice_model", { printer: "a1", file });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/G-code of its own at 0\.6 mm, 2\.2 mm, 2\.6 mm, 3 mm/);
    expect(r.text).toMatch(
      /settings of the printer; its standard ones were used: machine_max_acceleration_x/,
    );
    const gcode = await readEntryText(r.data!.output as string, "Metadata/plate_1.gcode");
    expect(gcode).not.toMatch(/leak|X777|^M82|^G10/m);
    // The pause stays.
    expect(gcode).toMatch(/^; PAUSE_PRINTING$/m);
  });

  it("keeps the tree supports of a project from before 2.0", async () => {
    const table = path.join(t.dir, "table.stl");
    await writeFile(table, stl([0, 0, 0, 8, 8, 10], [0, 0, 10, 30, 8, 2]));
    const settings = { enable_support: true, support_type: "tree(auto)", support_style: "tree_slim" };
    const file = await project("old", await sliced({ file: table, settings }));
    const model = await readEntryText(file, MODEL);
    await patchArchive(file, { [MODEL]: model.replace(/BambuStudio-[\d.]+/, "BambuStudio-01.08.04.52") });
    const r = await c.call("slice_model", { printer: "a1", file });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).not.toMatch(/the project has/);
    expect(JSON.parse(await readEntryText(r.data!.output as string, SETTINGS))).toMatchObject({
      enable_support: "1",
      support_type: "tree(auto)",
      support_style: "tree_slim",
    });
  });

  it("slices one plate of a project, and says when copies do not fit", async () => {
    const wide = path.join(t.dir, "wide.stl");
    await writeFile(wide, stl([0, 0, 0, 200, 200, 0.4]));
    const file = await project("two-plates", await sliced({ file: wide, copies: 2 }));
    const second = await inspect3mf(await sliced({ file, plate_number: 2 }));
    expect(second.plates.map((p) => p.index)).toEqual([2]);
    const all = await inspect3mf(await sliced({ file }));
    expect(all.plates.map((p) => p.index)).toEqual([1, 2]);
    const crowded = await c.call("slice_model", { printer: "a1", file, plate_number: 2, copies: 2 });
    expect(crowded.text).toMatch(/Only 1 of 2 copies fit/);
  });

  it("keeps every object on its plate for another bed, and says when one is too large", async () => {
    const file = await project("two-beds", await sliced({ file: cube, copies: 2 }));
    // One object at the far end of the first plate, one on a second plate; the A1's beds are 307.2 mm apart.
    const model = await readEntryText(file, MODEL);
    const config = await readEntryText(file, "Metadata/model_settings.config");
    const at = (...spots: string[]) => {
      let n = 0;
      return model.replace(ITEM, (_, start, _x, _y, z) => `${start}${spots[n++]} ${z}"`);
    };
    await patchArchive(file, { [MODEL]: at("50 100", "230 200") });
    const one = await c.call("slice_model", { printer: "a1mini", file, plate_number: 1 });
    expect(one.isError, one.text).toBe(false);
    expect(await objects(one.data!.output as string)).toEqual([2]);
    const instances = config.match(/<model_instance>[\s\S]*?<\/model_instance>/g)!;
    expect(instances).toHaveLength(2);
    const plate = /<plate>[\s\S]*?<\/plate>/.exec(config)![0];
    const second = plate.replace(instances[0]!, "").replace(/(key="plater_id" value=)"1"/, '$1"2"');
    const two = await project("two-of-them", file);
    await patchArchive(two, {
      [MODEL]: at("50 100", "360 100"),
      "Metadata/model_settings.config": config.replace(
        plate,
        `${plate.replace(instances[1]!, "")}\n${second}`,
      ),
    });
    const other = await c.call("slice_model", { printer: "a1mini", file: two, plate_number: 2 });
    expect(other.isError, other.text).toBe(false);
    expect(await objects(other.data!.output as string)).toEqual([1]);

    const bar = path.join(t.dir, "bar.stl");
    await writeFile(bar, stl([0, 0, 0, 200, 90, 2]));
    const large = await project("large", await sliced({ file: cube, more_files: [{ file: bar }] }));
    const r = await c.call("slice_model", { printer: "a1mini", file: large });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/Incomplete: only 1 of the project's 2 objects/);
  });

  it("gives every filament its own values when there are more than in the project", async () => {
    const file = await project(
      "hot",
      await sliced({
        file: cube,
        filaments: ["Bambu PLA Basic", "Bambu PETG HF"],
        settings: { nozzle_temperature: [215, 250] },
      }),
    );
    const three = await c.call("slice_model", {
      printer: "a1",
      file,
      filaments: ["Bambu PLA Basic", "Bambu PETG HF", "Bambu PLA Basic"],
    });
    expect(three.isError, three.text).toBe(false);
    const used = JSON.parse(await readEntryText(three.data!.output as string, SETTINGS));
    expect(used.nozzle_temperature).toEqual(["215", "250", "220"]);
    expect(used.filament_type).toEqual(["PLA", "PETG", "PLA"]);
    expect(used.filament_flow_ratio[1]).not.toBe(used.filament_flow_ratio[0]);
    expect(used.filament_flow_ratio[2]).toBe(used.filament_flow_ratio[0]);
  });

  it("tells what a project says about the build plate and single objects", async () => {
    const file = await project("cool", await sliced({ file: cube }));
    const name = "Metadata/model_settings.config";
    const config = (await readEntryText(file, name)).replace(/\s*<metadata key="bed_type"[^>]*>/g, "");
    await patchArchive(file, {
      [SETTINGS]: JSON.stringify({
        ...JSON.parse(await readEntryText(file, SETTINGS)),
        curr_bed_type: "Cool Plate",
      }),
      [name]: config.replace(/<object [^>]*>/, '$&\n<metadata key="sparse_infill_density" value="0%"/>'),
    });
    const r = await c.call("slice_model", {
      printer: "a1",
      file,
      settings: { sparse_infill_density: "80%" },
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/saved for the Cool Plate, but sliced for the Textured PEI Plate/);
    expect(r.text).toMatch(/win over .*: sparse_infill_density=0%/);
  });

  it("heats the bed for the plate that is asked for, not the one the project names", async () => {
    const file = await project("other-plate", await sliced({ file: cube, plate: "Textured PEI Plate" }));
    const out = await sliced({ file, plate: "Supertack Plate", filament: "Bambu PLA Basic" });
    const gcode = await readEntryText(out, "Metadata/plate_1.gcode");
    expect(gcode).toMatch(/^; curr_bed_type = Supertack Plate$/m);
    expect((await inspect3mf(out)).plate_type).toBe("Supertack Plate");
  });

  it("slices with a filament the user created", async () => {
    const userPresets = path.join(t.dir, "user");
    const base = path.join(userPresets, "1", "filament", "base");
    await mkdir(base, { recursive: true });
    const name = "Acme PETG @Bambu Lab A1 0.4 nozzle";
    const {
      type: _,
      setting_id: _id,
      instantiation: _i,
      ...own
    } = new PresetLibrary(real!.systemPresets, userPresets).flatten("Bambu PETG HF @BBL A1");
    Object.assign(own, { name, inherits: "", from: "User", filament_id: "P1234567" });
    await writeFile(path.join(base, "acme.json"), JSON.stringify(own));
    await c.close();
    c = await connect(t, {
      studio: { ...real!, userPresets },
      realRunner: true,
      reports: { a1: report("0.4") },
    });
    const info = await inspect3mf(await sliced({ file: cube, filament: "Acme PETG" }));
    expect(info.filaments).toEqual([name]);
    expect(info.plates[0]!.filaments[0]!.tray_info_idx).toBe("P1234567");
  });

  it("refuses unknown settings and models that do not fit", async () => {
    const width = await c.call("slice_model", {
      printer: "a1",
      file: cube,
      settings: { outer_wall_line_width: 105 },
    });
    expect(width.text).toMatch(/invalid values.*outer_wall_line_width: too large/);
    const bad = await c.call("slice_model", { printer: "a1", file: cube, settings: { wall_loopz: 3 } });
    expect(bad.text).toMatch(/knows no setting "wall_loopz"/);
    const huge = path.join(t.dir, "huge.stl");
    await writeFile(huge, stl([0, 0, 0, 400, 400, 5]));
    const r = await c.call("slice_model", { printer: "a1", file: huge });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/could not slice/);
  });

  it("inserts M400 U1 before the requested 1-based layer and searches real settings", async () => {
    const r = await c.call("slice_model", {
      printer: "a1",
      file: cube,
      pause_at_layers: [6, 999],
    });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toMatch(/Pauses: before layer 6, 999\./);
    expect(r.text).toMatch(/Pause at layer 999 will not trigger: the print has only \d+ layers\./);
    const gcode = await readEntryText(r.data!.output as string, "Metadata/plate_1.gcode");
    expect(gcode).toMatch(/M73 L6[\s\S]{0,120}; pause before layer 6\nM400 U1/);
    const info = await inspect3mf(r.data!.output as string);
    expect(info.plates[0]!.object_ids?.length).toBeGreaterThan(0);

    const searched = await c.call("list_presets", { printer: "a1", settings_filter: "ironing" });
    expect(searched.isError, searched.text).toBe(false);
    expect(searched.text).toMatch(/ironing_type=/);
    const gcodeSearch = await c.call("list_presets", { printer: "a1", settings_filter: "gcode" });
    const keys = (gcodeSearch.data!.settings as { key: string }[]).map((s) => s.key);
    expect(keys.some((k) => /_gcode$|^post_process$/.test(k))).toBe(false);
  });

  it("finds texts for error codes", () => {
    const dir = path.join(real!.systemPresets, "..", "..", "hms");
    expect(existsSync(dir)).toBe(true);
    const files = readdirSync(dir).filter((f) => /^hms_en_[0-9A-Z]{3}\.json$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    const texts = parseHmsFile(readFileSync(path.join(dir, files[0]!), "utf8"));
    expect(texts.hms.size).toBeGreaterThan(100);
    expect(texts.print.size).toBeGreaterThan(20);
  });
});
