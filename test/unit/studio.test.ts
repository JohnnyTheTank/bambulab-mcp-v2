import { chmod, mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { strFromU8 } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeArchive, patchArchive, readArchive, readEntryText } from "../../src/studio/archive.js";
import {
  describeInspection,
  inspect3mf,
  parseModelObjects,
  parseSliceInfo,
} from "../../src/studio/inspect.js";
import {
  defaultUserPresets,
  findSystemPresets,
  installHint,
  locateBambuStudio,
} from "../../src/studio/locate.js";
import { decodeXml, exitReason, sliceWarnings } from "../../src/studio/messages.js";
import { listPresets, PresetLibrary } from "../../src/studio/presets.js";
import { ofFilament, oneLine, sameSetting, withoutLayerCode } from "../../src/studio/project-settings.js";
import {
  moveToPlates,
  plateObjects,
  printDuration,
  replacePlateType,
  withPlateType,
} from "../../src/studio/slicer.js";
import { PNG, projectFile, writePresets } from "../fakes.js";

let dir: string;
let lib: PresetLibrary;
beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "bambulab-studio-"));
  const p = await writePresets(path.join(dir, "studio"));
  lib = new PresetLibrary(p.systemPresets, p.userPresets);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe("presets", () => {
  it("merges inherited and included presets", () => {
    const m = lib.flatten("Bambu Lab A1 0.4 nozzle");
    expect(m.printable_height).toBe("250");
    expect(m.machine_start_gcode).toBe("; start A1");
    expect(m.name).toBe("Bambu Lab A1 0.4 nozzle");
    expect(m.include).toBeUndefined();
  });

  it("finds machine, process and filament presets", () => {
    const machineName = lib.machinePreset("A1", 0.4);
    const machine = lib.flatten(machineName);
    expect(lib.processPreset(undefined, machineName, machine)).toBe("0.20mm Standard @BBL A1");
    expect(lib.processPreset("0.16", machineName, machine)).toBe("0.16mm Optimal @BBL A1");
    expect(lib.processPreset("My strong A1", machineName, machine)).toBe("My strong A1");
    expect(() => lib.processPreset("0.12", machineName, machine)).toThrow(/No process preset "0.12"/);
    expect(lib.filamentPreset("PETG HF", undefined, machineName, machine).name).toBe("Bambu PETG HF @BBL A1");
    expect(lib.filamentPreset("PETG-CF", undefined, machineName, machine).name).toBe(
      "Generic PETG-CF @BBL A1",
    );
    expect(lib.filamentPreset(undefined, "GFG02", machineName, machine)).toEqual({
      name: "Bambu PETG HF @BBL A1",
      source: "loaded in the printer",
    });
    expect(lib.filamentPreset(undefined, "UNKNOWN", machineName, machine).source).toBe(
      "the printer preset's default",
    );
    expect(() => lib.filamentPreset("Wood", undefined, machineName, machine)).toThrow(
      /Available: Bambu PETG HF/,
    );
  });

  it("explains unknown models and nozzles", () => {
    expect(() => lib.machinePreset("A1", 0.8)).toThrow(
      /For this model it has: Bambu Lab A1 0.4 nozzle, Bambu Lab A1 0.6 nozzle/,
    );
    expect(() => lib.machinePreset("Q9", 0.4)).toThrow(/Set "model".*A1, A1 mini/);
    expect(lib.models()).toEqual(["A1", "A1 mini"]);
  });

  it("knows user presets and what they change", () => {
    expect(lib.isUser("My strong A1")).toBe(true);
    expect(lib.systemName("My strong A1")).toBe("0.20mm Standard @BBL A1");
    expect(lib.userChanges("My strong A1").sort()).toEqual(["sparse_infill_density", "wall_loops"]);
    const cli = lib.forCommandLine(lib.flatten("My strong A1"), "My strong A1");
    expect(cli).toMatchObject({ from: "User", inherits: "0.20mm Standard @BBL A1", name: "My strong A1" });
  });

  it("lists presets for a printer", () => {
    const listing = listPresets(lib, "A1", 0.4);
    expect(listing.printer).toBe("Bambu Lab A1 0.4 nozzle");
    expect(listing.default_process).toBe("0.20mm Standard @BBL A1");
    expect(listing.processes.map((p) => p.name)).toEqual([
      "0.16mm Optimal @BBL A1",
      "0.20mm Standard @BBL A1",
      "My strong A1",
    ]);
    expect(listing.processes[2]).toMatchObject({ user: true, layer_height: 0.2 });
    expect(listing.filaments.map((f) => f.family)).toEqual([
      "Bambu PETG HF",
      "Bambu PLA Basic",
      "Generic PETG-CF",
    ]);
    expect(listPresets(lib, "A1", 0.4, "petg").filaments).toHaveLength(2);
  });

  it("sees presets the user saves, changes and deletes while the server runs", async () => {
    const p = await writePresets(path.join(dir, "changing"));
    const before = new PresetLibrary(p.systemPresets, p.userPresets);
    before.flatten("0.20mm Standard @BBL A1");
    expect(before.current()).toBe(before);
    const file = path.join(p.userPresets, "12345", "process", "New one.json");
    const preset = { name: "New one", inherits: "0.20mm Standard @BBL A1", wall_loops: "5" };
    await writeFile(file, JSON.stringify(preset));
    const added = before.current();
    expect(added).not.toBe(before);
    expect(added.flatten("New one").wall_loops).toBe("5");
    // A slice that is under way keeps what it began with.
    expect(before.has("New one")).toBe(false);
    await writeFile(file, JSON.stringify({ ...preset, wall_loops: "12" }));
    const changed = added.current();
    expect(changed.flatten("New one").wall_loops).toBe("12");
    await unlink(file);
    expect(changed.current().has("New one")).toBe(false);
    expect(changed.current().has("My strong A1")).toBe(true);
  });

  it("finds filaments the user created", async () => {
    const p = await writePresets(path.join(dir, "created"));
    const base = path.join(p.userPresets, "12345", "filament", "base");
    await mkdir(base, { recursive: true });
    const own = {
      name: "Acme PLA Silk @BBL A1",
      from: "User",
      inherits: "",
      filament_id: "P1234567",
      filament_type: ["PLA"],
      compatible_printers: ["Bambu Lab A1 0.4 nozzle"],
    };
    await writeFile(path.join(base, `${own.name}.json`), JSON.stringify(own));
    const listing = listPresets(new PresetLibrary(p.systemPresets, p.userPresets), "A1", 0.4, "acme");
    expect(listing.filaments).toEqual([{ family: "Acme PLA Silk", type: "PLA", user: true }]);
    // The command line refuses a settings file that does not say what it is.
    const library = new PresetLibrary(p.systemPresets, p.userPresets);
    expect(library.forCommandLine(library.flatten(own.name), own.name).type).toBe("filament");
  });

  it("explains a missing preset folder", () => {
    expect(() => new PresetLibrary(path.join(dir, "none"), dir).presets()).toThrow(/presets were not found/);
  });
});

describe("slicer helpers", () => {
  it("compares settings like Bambu Studio writes them", () => {
    expect(sameSetting("25%", "25 %")).toBe(true);
    expect(sameSetting("3", 3)).toBe(true);
    expect(sameSetting("25%", "25")).toBe(false);
    expect(sameSetting("outer_only", "no_brim")).toBe(false);
  });
  it("finds the values of one filament when some have one per kind of nozzle", () => {
    const mixed = {
      filament_settings_id: ["A", "B"],
      filament_self_index: ["1", "1", "2"],
      nozzle_temperature: ["220", "225", "248"],
      filament_type: ["PLA", "PETG"],
      hot_plate_temp: ["60"],
    };
    expect(ofFilament(mixed, "nozzle_temperature", 0)).toEqual(["220", "225"]);
    expect(ofFilament(mixed, "nozzle_temperature", 1)).toEqual(["248"]);
    expect(ofFilament(mixed, "filament_type", 1)).toEqual(["PETG"]);
    expect(ofFilament(mixed, "hot_plate_temp", 1)).toEqual(["60"]);
    expect(ofFilament(mixed, "filament_type", 2)).toEqual([]);
  });
  it("puts text of a file on one line", () => {
    expect(oneLine("a\n\n b\u2028\u202Ec\t")).toBe("a b c");
    expect(oneLine("x".repeat(300))).toHaveLength(200 + "… (shortened)".length);
  });
  it("takes only filament changes and pauses at a layer from a project", () => {
    const layer = (rest: string) => `<layer top_z="0.60000002384185791" ${rest}/>`;
    const file = (...layers: string[]) =>
      `<?xml version="1.0" encoding="utf-8"?>\n<custom_gcodes_per_layer><plate>${layers.join("\n")}<mode value="SingleExtruder"/></plate></custom_gcodes_per_layer>`;
    const fine = file(
      layer('type="2" extruder="2" extra="" gcode="tool_change"'),
      layer('type="1" extra="" gcode="M400 U1"'),
      layer('type="0" extra=""'),
      layer('type="3"'),
    );
    expect(withoutLayerCode(fine)).toEqual({ xml: fine, heights: [] });
    for (const own of [
      'type="4" extra="M104 S299"',
      'type="5" extra="M104 S299"',
      'type="0" extra="M104 S299"',
      'gcode="M104 S299"',
      'type="4" type="2" extra="M104 S299"',
      'type="4" TYPE="2" extra="M104 S299"',
      'type="4" extra="> type=2"',
      'type="&#52;" extra="M104 S299"',
      'type="14" extra="M104 S299"',
    ])
      expect(withoutLayerCode(file(layer(own), layer('type="1"')))).toEqual({
        xml: file("", layer('type="1"')),
        heights: ["0.6 mm"],
      });
    // What Bambu Studio would not write could hide an entry from this check, but not from its parser.
    for (const odd of [
      file(layer('type="4" $type="2" extra="M112"')),
      file(layer(`type='4' extra="M112"`)),
      file('<layer top_z="1" type="4" extra="M112"></layer>'),
      file('<!-- <layer type="1" --><layer top_z="1" type="4" extra="M112"/>'),
      fine.replace("utf-8", "utf-16"),
      `<!DOCTYPE x [<!ENTITY e "M112">]>${fine}`,
      new TextDecoder().decode(new Uint8Array([0xff, 0xfe, 0x3c, 0, 0x6c, 0])),
    ])
      expect(withoutLayerCode(odd)).toEqual({
        xml: expect.stringMatching(/<custom_gcodes_per_layer\/>\n$/),
        heights: [],
        unreadable: true,
      });
    const many = file(...Array.from({ length: 20_000 }, () => layer('type="4" extra="M112"')));
    expect(withoutLayerCode(many).xml).not.toContain("<layer");
    // Too long for the check: nothing of it stays.
    const long = file(layer('type="4" extra="M112"'), "\n".repeat(10_000_000));
    expect(withoutLayerCode(long)).toMatchObject({ heights: [], unreadable: true });
    expect(withoutLayerCode(long).xml).not.toContain("M112");
  });
  it("explains exit codes and durations", () => {
    expect(exitReason(-50)).toMatch(/does not fit/);
    expect(exitReason(-50 & 0xff)).toMatch(/does not fit/);
    expect(exitReason(-101 & 0xff)).toMatch(/prime tower/);
    expect(exitReason(7)).toBeUndefined();
    expect(printDuration(4867)).toBe("1 h 21 min");
    expect(printDuration(600)).toBe("10 min");
    expect(printDuration(0)).toBeUndefined();
  });
  it("tells warnings in words and leaves out the ones that say nothing", () => {
    const xml = (...keys: string[]) => keys.map((k) => `<warning msg="${k}" level="2" />`).join("");
    expect(sliceWarnings(xml("not_support_traditional_timelapse", "not_generate_timelapse"))).toEqual([]);
    expect(
      sliceWarnings(xml("the_actual_nozzle_hrc_smaller_than_the_required_nozzle_hrc", "new_one", "new_one")),
    ).toEqual([expect.stringMatching(/needs a harder nozzle/), "new_one"]);
  });
  it("decodes names from XML", () => {
    expect(decodeXml("a &amp; b &lt;1&gt; &quot;x&quot; &#228;&#x20AC; &amp;lt; &nope;")).toBe(
      'a & b <1> "x" ä€ &lt; &nope;',
    );
    const [plate] = parseSliceInfo(
      '<plate><metadata key="index" value="1"/><object identify_id="1" name="Nut &amp; bolt" skipped="false"/></plate>',
    );
    expect(plate!.objects).toEqual(["Nut & bolt"]);
    expect(parseModelObjects('<object id="1" name="Nut &amp; bolt">')).toEqual(["Nut & bolt"]);
  });
  it("writes the plate type into the plate once", () => {
    const xml = '<config>\n  <plate>\n    <metadata key="plater_name" value=""/>\n  </plate>\n</config>';
    const out = withPlateType(xml, "High Temp Plate");
    expect(out).toContain('<metadata key="bed_type" value="High Temp Plate"/>');
    expect(withPlateType(out, "Cool Plate")).toBe(out);
    expect(() => withPlateType("<config/>", "Cool Plate")).toThrow(/no plate/);
  });
  it("puts the objects of a project on the plates of another bed", () => {
    const instance = (object: number, n: number) =>
      `<model_instance><metadata key="object_id" value="${object}"/><metadata key="instance_id" value="${n}"/></model_instance>`;
    const plates = [[instance(2, 0)], [instance(2, 1), instance(5, 0)], [instance(7, 0)]]
      .map((instances) => `<plate>${instances.join("")}</plate>`)
      .join("");
    const item = (id: number, x: number, y: number) =>
      `<item objectid="${id}" transform="1 0 0 0 1 0 0 0 1 ${x} ${y} 3" printable="1"/>`;
    const model = [item(2, 50, 60), item(2, 400, 10), item(5, 330, 250), item(7, 20, -100), item(9, -80, 0)];
    const moved = moveToPlates(model.join("\n"), plates, "0x0,180x0,180x180,0x180");
    // Two plates in a row, 1.2 beds apart; what lies beside the plates stays off them.
    expect(moved.split("\n")).toEqual([
      item(2, 90, 90),
      item(2, 306, 90),
      item(5, 306, 90),
      item(7, 90, -126),
      item(9, -1800, 0),
    ]);
    expect(moveToPlates(model.join("\n"), plates, "")).toBe(model.join("\n"));
  });
  it("counts what a project prints per plate and replaces its plate types", async () => {
    const file = path.join(dir, "project.3mf");
    await writeFile(
      file,
      projectFile([{ objects: 2, bed: "Cool Plate" }, { objects: 1, hidden: 1 }, { objects: 0 }]),
    );
    const xml = await readEntryText(file, "Metadata/model_settings.config");
    expect(plateObjects(xml, await readEntryText(file, "3D/3dmodel.model"))).toEqual([2, 1, 0]);
    const out = replacePlateType(xml, "High Temp Plate");
    expect(out.match(/key="bed_type" value="[^"]*"/g)).toEqual(
      Array(3).fill('key="bed_type" value="High Temp Plate"'),
    );
    expect(out.match(/<model_instance>/g)).toHaveLength(4);
  });
});

describe("archive and inspect", () => {
  it("patches entries and keeps the rest", async () => {
    const file = path.join(dir, "a.3mf");
    await writeFile(file, makeArchive({ "a.txt": "one", "img.png": PNG }));
    await patchArchive(file, { "a.txt": "two", "b/c.txt": "three" });
    const entries = await readArchive(file);
    expect(Object.keys(entries).sort()).toEqual(["a.txt", "b/c.txt", "img.png"]);
    expect(strFromU8(entries["a.txt"]!)).toBe("two");
    expect(Buffer.from(entries["img.png"]!).equals(PNG)).toBe(true);
    expect(await readEntryText(file, "missing")).toBe("");
  });

  it("reads an unsliced 3MF", async () => {
    const file = path.join(dir, "model.3mf");
    await writeFile(
      file,
      makeArchive({
        "3D/3dmodel.model":
          '<model><resources><object id="1" name="bracket" type="model"/><object id="2" name="lid"/></resources></model>',
        "Metadata/thumbnail.png": PNG,
      }),
    );
    const info = await inspect3mf(file);
    expect(info.sliced).toBe(false);
    expect(info.objects).toEqual(["bracket", "lid"]);
    expect(info.thumbnail?.entry).toBe("Metadata/thumbnail.png");
    expect(describeInspection(info)).toMatch(/not sliced.*\nObjects: bracket, lid/s);
    expect(parseModelObjects("<model/>")).toEqual([]);
  });

  it("collects changed settings across all filaments in a multi-filament 3MF", async () => {
    const file = path.join(dir, "multi.gcode.3mf");
    await writeFile(
      file,
      makeArchive({
        "Metadata/project_settings.config": JSON.stringify({
          filament_settings_id: ["PLA", "PETG", "Support"],
          different_settings_to_system: [
            "wall_loops;brim_type",
            "nozzle_temperature",
            "fan_min_speed;nozzle_temperature",
            "hot_plate_temp",
            "machine_setting_ignored",
          ],
        }),
      }),
    );
    const info = await inspect3mf(file);
    expect(info.changed_settings).toEqual({
      process: ["wall_loops", "brim_type"],
      filament: ["nozzle_temperature", "fan_min_speed", "hot_plate_temp"],
    });
  });

  it("refuses what it cannot read", async () => {
    await expect(inspect3mf("relative.3mf")).rejects.toThrow(/absolute/);
    await expect(inspect3mf(path.join(dir, "none.3mf"))).rejects.toThrow(/no file/);
    const stl = path.join(dir, "x.stl");
    await writeFile(stl, "solid");
    await expect(inspect3mf(stl)).rejects.toThrow(/Only .3mf/);
    const broken = path.join(dir, "broken.3mf");
    await writeFile(broken, "not a zip");
    await expect(inspect3mf(broken)).rejects.toThrow(/not a readable 3MF/);
  });
});

describe("locate Bambu Studio", () => {
  it("finds an explicit executable, its folder, or an app bundle", async () => {
    if (process.platform === "win32") return;
    const root = path.join(dir, "BambuStudio.app");
    const bin = path.join(root, "Contents", "MacOS", "BambuStudio");
    await mkdir(path.dirname(bin), { recursive: true });
    await mkdir(path.join(root, "Contents", "Resources", "profiles", "BBL"), { recursive: true });
    await writeFile(bin, "#!/bin/sh\n");
    await chmod(bin, 0o755);
    const ctx = { platform: "darwin" as const, home: dir, env: { PATH: "" } };
    const viaApp = await locateBambuStudio({ studioPath: root }, ctx);
    expect(viaApp).toMatchObject({ bin, appBundle: root, source: "BAMBU_STUDIO_PATH" });
    expect(viaApp?.systemPresets).toBe(path.join(root, "Contents", "Resources", "profiles", "BBL"));
    expect(viaApp?.userPresets).toBe(path.join(dir, "Library", "Application Support", "BambuStudio", "user"));
    expect((await locateBambuStudio({ studioPath: bin }, ctx))?.bin).toBe(bin);
    expect((await locateBambuStudio({ studioPath: path.dirname(bin) }, ctx))?.bin).toBe(bin);
    await expect(locateBambuStudio({ studioPath: path.join(dir, "nothing") }, ctx)).rejects.toThrow(
      /BAMBU_STUDIO_PATH/,
    );
    expect(await locateBambuStudio({}, { platform: "linux", home: dir, env: { PATH: "" } })).toBeUndefined();
    expect(
      (await locateBambuStudio({}, { platform: "linux", home: dir, env: { PATH: path.dirname(bin) } }))
        ?.source,
    ).toBe("PATH");
  });

  it("knows each system's user preset folder and install hint", () => {
    expect(
      defaultUserPresets({
        platform: "win32",
        env: { APPDATA: "C:\\Users\\u\\AppData\\Roaming" },
        home: "C:\\Users\\u",
      }),
    ).toContain("BambuStudio");
    expect(defaultUserPresets({ platform: "linux", env: {}, home: "/home/u" })).toBe(
      path.join("/home/u", ".config", "BambuStudio", "user"),
    );
    expect(installHint("darwin")).toMatch(/brew install --cask bambu-studio/);
    expect(installHint("win32")).toMatch(/winget/);
    expect(installHint("linux")).toMatch(/Flatpak/);
    expect(findSystemPresets("/nowhere/bin/bambu-studio")).toMatch(/profiles[/\\]BBL$/);
  });
});
