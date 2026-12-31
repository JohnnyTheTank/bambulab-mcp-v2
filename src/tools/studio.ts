/** Bambu Studio tools: slicing, the presets that fit a printer, reading a 3MF, opening a file in the window. */
import { Buffer } from "node:buffer";
import path from "node:path";
import * as z from "zod/v4";
import { UserError } from "../errors.js";
import { learningsFor } from "../learnings.js";
import { planSlots, spoolNotes } from "../printer/match.js";
import {
  type LoadedSpool,
  loadedSpools,
  type RawReport,
  type SlicingFacts,
  slicingFacts,
} from "../printer/status.js";
import { getPrinter, PLATES, studioModel } from "../printers.js";
import { OPENABLE, openInBambuConnect, openInBambuStudio } from "../studio/gui.js";
import { describeInspection, inspect3mf, type PlateInfo } from "../studio/inspect.js";
import { listPresets } from "../studio/presets.js";
import { MAX_COPIES, MAX_FILAMENTS, MODEL_EXTENSIONS, searchSettings, slice } from "../studio/slicer.js";
import {
  type Image,
  localPath,
  printerArg,
  READ,
  result,
  safe,
  type ToolEnv,
  WRITE,
  withHeartbeat,
} from "./util.js";

/** Short wait for the printer before slicing: its nozzle and loaded spool are nice to have, not needed. */
const PROBE_TIMEOUT_MS = 5000;

/** Spools that are too empty for a plate. Slots are planned as start_print does; what does not fit it reports. */
function supplyNotes(plates: PlateInfo[], report: RawReport): string[] {
  const useAms = (report.ams?.ams ?? []).length > 0;
  return plates.flatMap((plate) =>
    spoolNotes(plate.filaments, planSlots(plate.filaments, report, { useAms }).mapping, report).map((note) =>
      plates.length > 1 ? `Plate ${plate.index}: ${note}` : note,
    ),
  );
}

/** Materials the plates print with that no spool in the printer has, without the first `given` filaments. */
function missingMaterials(plates: PlateInfo[], given: number, spools: LoadedSpool[]): string[] {
  if (!spools.length) return [];
  const used = plates.flatMap((p) => p.filaments).filter((f) => f.id > given && f.type);
  const missing = used.filter(
    (f) => !spools.some((s) => s.type === f.type || (s.filamentId && s.filamentId === f.tray_info_idx)),
  );
  return [...new Set(missing.map((f) => f.type!))];
}

const settingValue = z.union([z.string().max(500), z.number(), z.boolean()]);

export function registerStudioTools(env: ToolEnv, known: string[]) {
  const { server, config } = env;

  /** The printer's model and nozzle for slicing: the live report wins over the printer list. */
  async function machineFor(name: string, signal?: AbortSignal, nozzleOverride?: number) {
    const printer = getPrinter(config, name);
    if (!printer.model) {
      throw new UserError(
        `Add "model" for ${name} in ${config.printersFile}, as Bambu Studio names it, e.g. "A1", "A1 mini", "P1S" or "X1 Carbon".`,
      );
    }
    const notes: string[] = [];
    let facts: SlicingFacts = {};
    let spools: LoadedSpool[] = [];
    let live: RawReport | undefined;
    if (nozzleOverride === undefined) {
      try {
        const { report } = await env.printers.report(printer, { timeoutMs: PROBE_TIMEOUT_MS, signal });
        facts = slicingFacts(report);
        spools = loadedSpools(report);
        live = report;
      } catch (e) {
        if ((e as Error)?.name === "AbortError") throw e;
        notes.push(
          `${name} did not answer, so the nozzle comes from the printer list and its loaded filament is unknown.`,
        );
      }
    }
    if (facts.mixedNozzles)
      notes.push(
        `The hotends hold different nozzles (${facts.mixedNozzles.join(" and ")} mm). Sliced for ${facts.nozzle} mm on both; for a mix use Bambu Studio's window.`,
      );
    if (facts.nozzle && printer.nozzle_mm && facts.nozzle !== printer.nozzle_mm) {
      notes.push(
        `The printer reports a ${facts.nozzle} mm nozzle, the printer list says ${printer.nozzle_mm} mm. Using ${facts.nozzle} mm.`,
      );
    }
    const nozzle = nozzleOverride ?? facts.nozzle ?? printer.nozzle_mm;
    if (!nozzle) {
      throw new UserError(
        `${name} did not answer and has no "nozzle_mm" in ${config.printersFile}, so its nozzle is unknown.`,
      );
    }
    return { printer, model: studioModel(printer.model), nozzle, facts, spools, live, notes };
  }

  server.registerTool(
    "slice_model",
    {
      title: "Slice a model",
      description: `Bambu Studio: slices a model (STL, 3MF, STEP or OBJ) for one printer with Bambu Studio's command line and writes a .gcode.3mf (by default next to the model). It slices for the nozzle the printer reports and, unless told otherwise, for its loaded filament, its plate and the standard process of that nozzle; \`settings\` changes single process or filament settings, each checked against the result. A project saved by Bambu Studio keeps its plates and layout and brings its own filaments, process and changed settings (walls, supports, prime tower, …), which the result lists; \`process\` and \`filaments\` replace them, \`settings\` changes single ones, and presets made for another printer are replaced by the ones for this printer. Several filaments: \`filaments\` lists them; a 3MF keeps its own assignment of objects and colours to filament 1, 2, …, \`more_files\` adds STL, STEP or OBJ models with their own filament to the plate, and \`assemble\` joins them into one multi-colour object. \`copies\`, \`scale\` and \`rotate\` multiply, resize and turn the model. \`plate_number\` slices one plate of a project; other models are arranged on the plate. An existing file is not replaced: the default name gets a number. The file keeps its settings when opened in Bambu Studio's window. Returns the presets used, print time and filament. Nothing is sent to the printer. list_presets shows what \`process\` and \`filament\` accept.`,
      inputSchema: z.object({
        printer: printerArg(known).describe("Which printer to slice for."),
        file: localPath(`model (${MODEL_EXTENSIONS.join(", ")})`),
        process: z
          .string()
          .max(200)
          .optional()
          .describe(
            'Process preset by name, or a layer height in mm such as "0.16". Default: the process of a project saved by Bambu Studio with its changed settings, else the standard preset of the nozzle. When given, by name or by layer height, the project\'s own process settings are left out; {"layer_height": 0.2} in `settings` changes only the height.',
          ),
        filament: z
          .string()
          .max(200)
          .optional()
          .describe(
            'Filament preset, product or material, e.g. "Bambu PETG HF" or "PETG". Default: the filaments of a project saved by Bambu Studio, else the filament loaded in the printer. In a project it replaces filament 1 together with the settings the project has for it; the same filament keeps them.',
          ),
        filaments: z
          .array(z.string().min(1).max(200))
          .min(1)
          .max(MAX_FILAMENTS)
          .optional()
          .describe(
            'Several filaments instead of `filament`: filament 1, 2, … of the print, e.g. ["Bambu PETG HF", "Support for PLA/PETG"]. In a project they replace its filaments with these numbers; one that stays the same keeps the settings the project has for it. For supports in another material set support_filament or support_interface_filament to the number in `settings`.',
          ),
        file_filament: z
          .number()
          .int()
          .min(1)
          .max(MAX_FILAMENTS)
          .optional()
          .describe("Which filament prints `file`. Default 1; a 3MF keeps its own assignment."),
        more_files: z
          .array(
            z.object({
              file: localPath("model (.stl, .step, .stp, .obj)"),
              filament: z
                .number()
                .int()
                .min(1)
                .max(MAX_FILAMENTS)
                .optional()
                .describe("Its filament. Default 1."),
            }),
          )
          .max(50)
          .optional()
          .describe("Further models for the same plate, e.g. the lid of a box in another colour."),
        assemble: z
          .boolean()
          .optional()
          .describe(
            "Join `file` and `more_files` into one object, each part where it was modelled, e.g. a sign and its raised letters. Default false: arranged side by side.",
          ),
        plate: z
          .enum(PLATES)
          .optional()
          .describe(
            "Build plate. Default: the printer's plate from the printer list, else the one a plate of the project names, else the model's default.",
          ),
        settings: z
          .record(
            z.string().max(100),
            z.union([settingValue, z.array(settingValue).min(1).max(MAX_FILAMENTS)]),
          )
          .refine((r) => Object.keys(r).length <= 100, "at most 100 settings")
          .optional()
          .describe(
            'Process or filament settings to change, by Bambu Studio key, e.g. {"sparse_infill_density": "25%", "enable_support": true, "wall_loops": 3, "brim_type": "outer_only", "nozzle_temperature": 215}. With several filaments a filament setting takes a list with one value per filament, e.g. "nozzle_temperature": [220, 245].',
          ),
        pause_at_layers: z
          .array(z.number().int().min(2).max(10_000))
          .min(1)
          .max(50)
          .optional()
          .describe(
            "Pause the print before these 1-based layer numbers (e.g. [15, 40] to insert magnets or nuts). Uses the printer's standard M400 U1 pause.",
          ),
        auto_orient: z
          .boolean()
          .optional()
          .describe("Let the slicer turn the model. Default false: it prints as modelled."),
        plate_number: z
          .number()
          .int()
          .min(1)
          .max(36)
          .optional()
          .describe("Slice only this plate of a project saved by Bambu Studio. Default: all plates."),
        copies: z
          .number()
          .int()
          .min(1)
          .max(MAX_COPIES)
          .optional()
          .describe(
            "How often to print the model (with `more_files`: every one of them). Copies that do not fit on one plate go on further plates; those of a project have to fit on its plate. Default 1.",
          ),
        scale: z
          .number()
          .min(0.01)
          .max(100)
          .optional()
          .describe("Size factor in all directions, e.g. 1.5 for 150 % or 25.4 for a model in inches."),
        rotate: z
          .object({
            x: z.number().min(-360).max(360).optional(),
            y: z.number().min(-360).max(360).optional(),
            z: z.number().min(-360).max(360).optional(),
          })
          .optional()
          .describe(
            'Turn every object before slicing, in degrees around the x axis, then y, then z (up), e.g. {"x": 90} to lay a standing part on its back.',
          ),
        arrange: z
          .boolean()
          .optional()
          .describe(
            "Arrange the objects anew. Default: only where the file brings no layout, and when a project was made for another bed size.",
          ),
        output: z
          .string()
          .max(4096)
          .optional()
          .describe("Where to write the result; has to end in .gcode.3mf. Default: next to the model."),
        overwrite: z.boolean().optional().describe("Replace an existing output file. Default false."),
      }),
      annotations: WRITE,
    },
    safe(async (args, ctx) => {
      const signal = ctx.mcpReq.signal;
      if (args.filament && args.filaments) throw new UserError("Pass either `filament` or `filaments`.");
      if (args.assemble && !args.more_files?.length)
        throw new UserError("`assemble` joins `file` with `more_files`; name those.");
      const [location, presets, machine] = await Promise.all([
        env.studio(),
        env.presets(),
        machineFor(args.printer, signal),
      ]);
      const work = slice(
        {
          printerName: args.printer,
          model: machine.model,
          nozzle: machine.nozzle,
          nozzleType: machine.facts.nozzleType,
          loadedFilamentId: machine.facts.loadedFilamentId,
          file: args.file,
          process: args.process,
          filaments: args.filaments ?? (args.filament ? [args.filament] : undefined),
          fileFilament: args.file_filament ?? (args.more_files?.length ? 1 : undefined),
          moreFiles: args.more_files,
          assemble: args.assemble,
          spools: machine.spools,
          plate: args.plate ?? machine.printer.plate,
          settings: args.settings,
          pauseAtLayers: args.pause_at_layers,
          autoOrient: args.auto_orient,
          plateNumber: args.plate_number,
          copies: args.copies,
          scale: args.scale,
          rotate: args.rotate,
          arrange: args.arrange,
          output: args.output,
          overwrite: args.overwrite,
        },
        {
          bin: location.bin,
          version: location.version,
          presets,
          timeoutMs: config.sliceTimeoutMs,
          run: env.runStudio,
          signal,
        },
      );
      const summary = await withHeartbeat(ctx, `Slicing ${path.basename(args.file)}`, work);
      const notes = [...machine.notes, ...(summary.notes ?? [])];
      if (!args.filament && !args.filaments && summary.filament_source === "the printer preset's default") {
        notes.push(
          "The printer did not say which spool it would print with, so the preset's default filament was used; name `filament` to choose (printer_status lists the loaded spools).",
        );
      }
      const lines = [
        `Sliced for ${args.printer}: ${summary.output}`,
        `Presets: ${summary.printer} · ${summary.process} · ${summary.filaments ? summary.filaments.map((f, i) => `${i + 1}: ${f}`).join(", ") : `${summary.filament} (${summary.filament_source})`} · ${summary.plate}.`,
      ];
      const plates = (await inspect3mf(summary.output)).plates.filter((p) => p.print_seconds !== undefined);
      if (plates.length > 1 && (args.copies ?? 1) > 1)
        notes.push(`The copies need ${plates.length} plates, each of them a print of its own.`);
      if (machine.live) notes.push(...supplyNotes(plates, machine.live));
      const missing = missingMaterials(
        plates,
        args.filaments?.length ?? (args.filament ? 1 : 0),
        machine.spools,
      );
      if (missing.length && summary.from_project)
        notes.push(
          `The project's filaments were used, but no ${missing.join(" and no ")} is loaded in ${args.printer} (loaded: ${[...new Set(machine.spools.map((s) => s.type))].join(", ")}). \`filaments\` slices for other ones.`,
        );
      const several = plates.length > 1 || plates.some((p) => p.filaments.length > 1);
      if (several) {
        for (const p of plates)
          lines.push(
            `Plate ${p.index}: ${[p.print_time, p.weight_g && `${p.weight_g} g`].filter(Boolean).join(", ")}; ${p.filaments
              .map(
                (f) => `filament ${f.id} ${[f.type, f.color].filter(Boolean).join(" ")} ${f.used_g ?? 0} g`,
              )
              .join(", ")} (with the waste of filament changes).`,
          );
      } else {
        const facts = [
          summary.print_time && `print time ${summary.print_time}`,
          summary.filament_g && `${summary.filament_g} g`,
          summary.filament_m && `${summary.filament_m} m`,
        ].filter(Boolean);
        if (facts.length) lines.push(`${facts.join(", ")}.`);
      }
      // Filaments a project brings along without using them are no mistake.
      const printing = [...new Set(plates.flatMap((p) => p.filaments).map((f) => f.id))].sort(
        (a, b) => a - b,
      );
      const unused = (args.filaments ?? (args.filament ? [args.filament] : []))
        .map((_, i) => i + 1)
        .filter((id) => !printing.includes(id));
      if (unused.length && printing.length)
        notes.push(
          `Filament ${unused.join(", ")} is not used by the model, which prints with filament ${printing.join(", ")}. ${
            summary.from_project
              ? "`filaments` replaces the project's filaments by their number."
              : "`file_filament`, `more_files` or settings such as support_interface_filament assign it."
          }`,
        );
      if (summary.project_settings)
        lines.push(
          `From the project: ${Object.entries(summary.project_settings)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ")}.`,
        );
      if (summary.changed_settings)
        lines.push(
          `Changed: ${Object.entries(summary.changed_settings)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ")}.`,
        );
      if (summary.pause_at_layers?.length)
        lines.push(`Pauses: before layer ${summary.pause_at_layers.join(", ")}.`);
      if (summary.warnings?.length) lines.push(`Warnings: ${summary.warnings.join(" ")}`);
      if (notes.length) lines.push(`Notes: ${notes.join(" ")}`);
      lines.push(
        config.allowPrint
          ? "Next: open_in_bambu_studio (or open_in_bambu_connect) for the user to check it, or upload_file and start_print once the user agreed."
          : "Next: open_in_bambu_studio (or open_in_bambu_connect), where the user checks it and sends it to the printer.",
      );
      return result(lines.join("\n"), {
        ...summary,
        ...(several ? { plates } : {}),
        ...(notes.length ? { notes } : {}),
      });
    }),
  );

  server.registerTool(
    "list_presets",
    {
      title: "List slicing presets",
      description:
        "Bambu Studio: the process presets (layer heights) and filament presets that fit a printer and its nozzle, Bambu Studio's own and the user's saved ones ([user]), and the learnings recorded for the printer. Use it to pick `process` and `filament` for slice_model, or pass `settings_filter` to search slicing setting keys and their default values.",
      inputSchema: z.object({
        printer: printerArg(known),
        filter: z
          .string()
          .max(100)
          .optional()
          .describe('Only preset names containing this text, e.g. "PETG" or "0.16".'),
        settings_filter: z
          .string()
          .max(100)
          .optional()
          .describe(
            'Search Bambu Studio slicing setting keys and default values for slice_model `settings`, e.g. "brim", "ironing", "support", "infill".',
          ),
        nozzle: z
          .number()
          .positive()
          .max(2)
          .optional()
          .describe(
            "Nozzle diameter in mm. Default: what the printer reports, else nozzle_mm from the list.",
          ),
      }),
      annotations: READ,
    },
    safe(async ({ printer, filter, settings_filter, nozzle }, ctx) => {
      const [location, presets, machine] = await Promise.all([
        env.studio(),
        env.presets(),
        machineFor(printer, ctx.mcpReq.signal, nozzle),
      ]);
      const listing = listPresets(presets, machine.model, machine.nozzle, filter);
      const lines = [
        `Presets for ${listing.printer}${filter ? ` matching "${filter}"` : ""}:`,
        `Process (${listing.processes.length}): ${listing.processes.map((p) => `${p.name}${p.user ? " [user]" : ""}${p.name === listing.default_process ? " (default)" : ""}`).join("; ") || "none"}`,
        `Filament (${listing.filaments.length}): ${listing.filaments.map((f) => `${f.family}${f.type ? ` (${f.type})` : ""}${f.user ? " [user]" : ""}`).join("; ") || "none"}`,
      ];
      let searched:
        | { total: number; matches: { key: string; kind: "process" | "filament"; default: string }[] }
        | undefined;
      if (settings_filter !== undefined) {
        searched = await searchSettings(
          settings_filter,
          { model: machine.model, nozzle: machine.nozzle },
          {
            bin: location.bin,
            version: location.version,
            presets,
            timeoutMs: config.sliceTimeoutMs,
            run: env.runStudio,
            signal: ctx.mcpReq.signal,
            cache: env.settingsCache,
          },
        );
        const list = searched.matches.map((m) => `${m.key}=${m.default} [${m.kind}]`).join("; ");
        const more =
          searched.total > searched.matches.length
            ? ` (showing ${searched.matches.length} of ${searched.total}; narrow \`settings_filter\`)`
            : "";
        lines.push(`Settings matching "${settings_filter}" (${searched.total})${more}: ${list || "none"}`);
      }
      const learnings = await learningsFor(env.config, printer);
      if (learnings) lines.push(learnings);
      return result(lines.join("\n"), {
        ...listing,
        ...(searched ? { settings: searched.matches, settings_total: searched.total } : {}),
      });
    }),
  );

  server.registerTool(
    "inspect_3mf",
    {
      title: "Inspect a 3MF",
      description:
        "Bambu Studio: reads a .gcode.3mf or .3mf without opening it: per plate the print time, filament (type, colour, grams, and the extruders that print it when the slice names them), objects and slicer warnings; the presets, layer height, infill, walls, supports and the settings changed from the presets. `include_preview` adds the plate thumbnail.",
      inputSchema: z.object({
        file: localPath(".3mf or .gcode.3mf"),
        include_preview: z
          .boolean()
          .optional()
          .describe("Add the plate's thumbnail image (PNG). Default false."),
        plate_number: z
          .number()
          .int()
          .min(1)
          .max(36)
          .optional()
          .describe("Which plate's thumbnail to show. Default: the first one the file holds."),
      }),
      annotations: READ,
    },
    safe(async ({ file, include_preview, plate_number }) => {
      const info = await inspect3mf(file, include_preview ? plate_number : undefined);
      const { thumbnail, ...data } = info;
      const message = describeInspection(info);
      const images: Image[] =
        include_preview && thumbnail
          ? [{ data: Buffer.from(thumbnail.png).toString("base64"), mimeType: "image/png" }]
          : [];
      const tail =
        include_preview && !thumbnail
          ? `\nThe file holds no thumbnail${plate_number ? ` of plate ${plate_number}` : ""}.`
          : "";
      return result(
        message + tail,
        { ...data, ...(thumbnail ? { thumbnail: thumbnail.entry } : {}) },
        images,
      );
    }),
  );

  server.registerTool(
    "open_in_bambu_connect",
    {
      title: "Open in Bambu Connect",
      description:
        "Bambu Lab: opens a sliced .gcode.3mf (e.g. from slice_model) for review in Bambu Connect on Windows or macOS, where Bambu Connect has to be installed. The user confirms the import and starts the print there.",
      inputSchema: z.object({ file: localPath(".gcode.3mf") }),
      annotations: WRITE,
    },
    safe(async ({ file }) => {
      if (!/\.gcode\.3mf$/i.test(file) || !(await inspect3mf(file)).sliced)
        throw new UserError("Bambu Connect takes a sliced .gcode.3mf, e.g. from slice_model.");
      await openInBambuConnect(file, env.guiSystem);
      return result(
        "Import requested. Check the printer and filament in Bambu Connect before starting the print.",
        { file },
      );
    }),
  );

  server.registerTool(
    "open_in_bambu_studio",
    {
      title: "Open in Bambu Studio",
      description: `Bambu Studio: opens a file (${OPENABLE.join(", ")}) in Bambu Studio's window on the user's screen, starting it when needed, e.g. a .gcode.3mf from slice_model for the user to check and send to the printer.`,
      inputSchema: z.object({ file: localPath("file") }),
      annotations: WRITE,
    },
    safe(async ({ file }) => {
      const location = await env.studio();
      const r = await openInBambuStudio(file, location, env.guiSystem);
      return result(`Opened ${file} in Bambu Studio.`, { file, how: r.how });
    }),
  );
}
