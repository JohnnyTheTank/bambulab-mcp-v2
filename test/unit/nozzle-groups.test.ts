import { expect, it } from "vitest";
import { parseSliceInfo } from "../../src/studio/inspect.js";

it("maps each plate's nozzle groups to the extruders used by each filament", () => {
  const plates = parseSliceInfo(`
    <plate>
      <filament id="1" group_id="0"/><filament id="2" group_id="2,0,3"/>
      <nozzle id="0" extruder_id="1"/><nozzle id="2" extruder_id="2"/><nozzle id="3" extruder_id="2"/>
    </plate>
    <plate><filament id="1" group_id="0"/><nozzle id="0" extruder_id="2"/></plate>`);
  expect(plates.map((plate) => plate.filaments.map((f) => f.extruder_ids))).toEqual([[[1], [2, 1]], [[2]]]);
});

it("omits missing, incomplete or ambiguous nozzle assignments", () => {
  const [plate] = parseSliceInfo(`<plate>
    <filament id="1"/><filament id="2" group_id="0,5"/><filament id="3" group_id="1"/>
    <filament id="4" group_id="2"/>
    <nozzle id="0" extruder_id="1"/><nozzle id="1" extruder_id="0"/>
    <nozzle id="2" extruder_id="1"/><nozzle id="2" extruder_id="2"/>
  </plate>`);
  expect(plate?.filaments).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
});
