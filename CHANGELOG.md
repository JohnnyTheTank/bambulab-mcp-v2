# Changelog — bambulab-mcp-v2

## 1.7.0 — 2026-12-31

- **New:** `skip_objects` skips one or more failed objects in a running print by their numeric `identify_id` (behind `BAMBU_ALLOW_CONTROL=true`, with approval). `inspect_3mf` now includes `object_ids` per plate, and `printer_status` reports `skipped_objects`. ([#18](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/18))
- **New:** `slice_model` supports `pause_at_layers` to insert standard `M400 U1` pauses before the given 1-based layer numbers (for magnets, nuts or manual colour changes), and warns when a layer exceeds the print's height. ([#18](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/18))
- **New:** `list_presets` accepts `settings_filter` to search editable process and filament setting keys and their default values (cached per printer preset, excluding G-code, scripts and printer settings). ([#18](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/18))
- **New:** `wait_for_print` accepts `snapshot_with_light: true` to switch the chamber light on briefly for the picture and put it back afterwards, and notes when `snapshot: true` runs with the light off. ([#18](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/18))
- **Changed:** MQTT calls now reuse one warm TLS+MQTT session per printer configuration with a 45 s idle timeout (`MqttPool`), reducing handshake overhead and printer connection churn. ([#18](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/18))
- **Changed:** The live dashboard prevents overlapping auto-refreshes, pauses polling while hidden, adds a **Camera + light** button, shows nozzle, speed, active fans, skipped objects, `moved_to` notices, clickable Bambu Wiki links for HMS error codes, and—when `BAMBU_ALLOW_CONTROL=true`—Pause/Resume and speed controls. ([#18](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/18))
- **Changed:** `--init` now discovers printers on the network first, suggests a short name from the discovered printer, and masks the access code in interactive terminals. ([#18](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/18))
- **Fixed:** `inspect_3mf` collects changed filament settings across all filaments of a multi-filament 3MF instead of only the first, and `patchArchive` uses unique temporary filenames with cleanup on failure. ([#18](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/18))

## 1.6.0 — 2026-12-29

- **New:** `open_in_bambu_connect` opens a sliced `.gcode.3mf` in Bambu Connect (Windows and macOS). You choose printer and filament there and press Send, also with a printer in cloud mode. Contributed by midhunmonachan. ([#15](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/15), for [#11](https://github.com/JohnnyTheTank/bambulab-mcp-v2/issues/11))

## 1.5.0 — 2026-12-29

- **New:** `"strictTls": true` for a printer in the printer list checks its Bambu Lab certificate and serial number at the configured address, too, before the access code is sent. Off by default. For RTSP cameras the check runs just before ffmpeg connects and does not cover ffmpeg's own connection. Contributed by HansDaigle. ([#13](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/13))
- **New:** `inspect_3mf` shows which extruders print each filament, when the sliced file names them. Contributed by midhunmonachan. ([#12](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/12))
- A printer with `strictTls` that got a new address is found again when another device now has the old one. ([#14](https://github.com/JohnnyTheTank/bambulab-mcp-v2/pull/14))
- Updated `mqtt` to 5.18.1, which has security fixes of the library.

## 1.4.1 — 2026-12-27

- **Security:** a project with a very long list of what is inserted at layers got past the check for G-code of its own. Such a list is now left out. ([#6](https://github.com/JohnnyTheTank/bambulab-mcp-v2/issues/6))
- **Fixed:** a project made for another bed size lost objects without a word, or a plate was called empty: the objects are now put on the same plate of the new bed before they are arranged.
- The result warns when Bambu Studio leaves out objects of a project, because they are too large for the bed.
- **Fixed:** more filaments than the project has (`filaments`) could not be sliced on the same bed.
- **Fixed:** for a printer with several kinds of nozzle (X2D, H2D Pro, …) a project's speeds and temperatures are matched by the kind of nozzle. Before, a value for a direct drive also went to the Bowden nozzle.
- **Fixed:** in a project with different build plates, a plate without a type was sliced for the type of the first plate.
- The result says when objects of a project have settings of their own that win over `settings` and `process`, when the project was saved for another build plate than it is sliced for, and when the objects of several plates are put on plates anew.
- The warning about nozzle wear no longer names filaments of a project that nothing is printed with.
- A preset of Bambu Studio is preferred over one of the user with a similar name when a project's filament is replaced by the one for your printer.

## 1.4.0 — 2026-12-27

- **Changed:** `slice_model` slices a project saved in Bambu Studio with the project's own filaments, process and changed settings (walls, supports, support material, prime tower, …) and lists them in the result. Before, it took the loaded filament and the standard process and dropped the changes. `process`, `filaments` and `settings` still win; `process`, by name or by layer height, gives the preset without the project's changes. Presets for another printer are replaced by the ones for yours.
- Files written by Bambu Studio's command line do not say what was changed; they are compared with their presets.
- The result says when none of the loaded spools is of a material the project prints with, and when the filament you named is not the one the project prints with.
- **Security:** G-code a project inserts at a layer is left out, and the result names the heights. Pauses and filament changes stay. Until now it went into the sliced file without a word. A 3MF that cannot be read for this check is an error.
- A failed slice names the setting Bambu Studio refused.
- **Fixed:** settings no preset names (`brim_type`, `thick_bridges`, `seam_gap`, …) came from the project without a word, even when the project did not list them as changed. The same went for some of the printer's (`farthest_point_timelapse`, `use_relative_e_distances`).
- **Fixed:** projects from before Bambu Studio 2.0 got normal supports instead of tree supports, whatever was asked for: the command line puts old values over the given ones.
- **Fixed:** a project with several filaments made for a larger bed could not be sliced for a smaller one, because its prime tower stayed outside.
- **Fixed:** a project for a printer with one nozzle (A1, A1 mini, P1S, …) could not be sliced for one with two (H2D, H2C, X2D): "No valid nozzle found". Bambu Studio's reason is now part of the error, too. ([#4](https://github.com/JohnnyTheTank/bambulab-mcp-v2/issues/4))
- **Fixed:** a project for the X2D lost its layout on the X2D.
- **Fixed:** projects with a post-processing script could not be sliced. The script is left out and never runs.

## 1.3.0 — 2026-12-22

### Slicing

- `slice_model` makes `copies`, resizes (`scale`) and turns (`rotate`) models, and slices one plate of a project (`plate_number`).
- **Changed:** a project saved in Bambu Studio keeps its layout. Before, its objects were always arranged anew; `arrange: true` still does that, and a project for another bed size is arranged anew by itself.
- **Fixed:** a project saved for another build plate was sliced with the bed temperature of that plate, although the printer list or the call named a different one.
- **Fixed:** filaments you created in Bambu Studio were missing in `list_presets` and could not be sliced with. Presets saved while the server runs are found without a restart.
- The result says when the loaded spool holds less than the print needs, or about as much (spools with a Bambu tag). So does the question before `start_print`.
- Warnings and errors of Bambu Studio in plain words. `inspect_3mf` shows the thumbnail of any plate.

### Printers

- `wait_for_print` runs in the background in clients that support MCP tasks: one call covers a whole print, up to 24 hours. Short breaks of the network do not end it.
- `set_light` with `picture: true` switches the light on for one camera picture and then back. `camera_snapshot` says when the light is off.
- New tool `download_file`: copies a file from the SD card to this computer, e.g. a timelapse.
- A running calibration is called one, with its step, instead of a print with a wrong finish time. All stages Bambu Studio knows are named.
- **Fixed:** transparent filament was shown, and matched, as black. Printers without a chamber sensor reported 5 °C. Messages about the software were listed as errors.
- **Fixed:** `delete_file` could delete the file that is being printed. It also shows size and date before you confirm.
- **Fixed:** cancelling a call did not stop a file transfer. Transfers and slicing report progress to clients that show it.

### Project

- MQTT, the camera port and FTPS are tested over real TLS sockets.

## 1.2.0 — 2026-12-22

- Printers with a new IP address are found again. When a printer does not answer, the server listens for its announcement on the network and goes on at the new address, after the device there has proved with its Bambu Lab certificate that it is this printer.
- `--init` lists the printers on the network: pick one, enter a name and the access code. `check_setup` with `probe_printers` names printers that are not in the list yet.
- New tool `wait_for_print`: waits until a print is finished, fails, pauses or reports a new error, or reaches a layer or a percentage; with a camera picture on request. Messages about the software instead of the print ("Studio / Suite is not compatible with this device") do not end the wait.
- **Fixed:** a command the printer refused was reported as done. Newer firmware refuses `start_print`, and other commands, from software other than Bambu Lab's unless Developer mode is on; the server now says so. An answer without a result no longer counts as success either.
- A printer that is off is reported as such ("does not announce itself on this network"). The first call takes up to 6.5 seconds longer for that, further ones within a minute do not.

## 1.1.0 — 2026-12-21

### Safer printing

- `start_print` reads the file on the SD card before it starts it. A file for another printer model or nozzle is refused, and so is one whose materials are not loaded (`accept_filament_mismatch` accepts another material, nothing accepts another printer). Before, any file was started, from the active or the first slot.
- An approval holds only for what was shown: if the job, the file or the spools changed meanwhile, the user is asked again.
- Every filament gets the AMS slot with the same material and the closest colour. Without `confirm` the call says what would be printed, for how long and from which slots.
- Stopping, deleting and starting ask with the client's own dialog when it has one and `confirm` is missing. `BAMBU_REQUIRE_DIALOG=true` accepts only the dialog.
- `upload_file` refuses files for another printer, never replaces the file being printed, replaces others only with `overwrite: true`, and checks the size after the upload.
- `start_print` is refused on printers with several nozzles (H2D, H2D Pro, H2C, X2D, H3C, P3C) and announced as a destructive tool to the client.

### Slicing

- Several filaments: `filaments`, `file_filament`, `more_files` and `assemble` in `slice_model`; a 3MF keeps its own assignment and colours. Supports in another material through `settings`.
- `slice_model` no longer replaces files: the default name gets a number, a given `output` needs `overwrite: true`.
- The sliced file carries the colour of the loaded spool instead of always green.
- Learnings: `record_learning`, `list_learnings`, `forget_learning`; `list_presets` shows the ones for a printer.

### Status

- Error codes with their meaning, from the files Bambu Studio brings along.
- Humidity and temperature of an AMS with sensors, slots of an AMS HT, both nozzles of an H2D, in the status and the dashboard.

### Project

- Smoke test with the real Bambu Studio, on every pull request on Linux.

## 1.0.0 — 2026-12-21

First release under the new name, on npm as `bambulab-mcp-v2` and in the MCP Registry as `io.github.JohnnyTheTank/bambulab-mcp-v2`. It replaces `bambu-status-mcp` (a single `server.js`): TypeScript, MCP SDK v2, tests through a real MCP client.

### Printers

- `printer_status` for one printer or all: state, job, stage, progress, layer, remaining and finish time, temperatures, nozzle, fans, AMS spools with colour and remaining amount, HMS errors; the last job when idle.
- `camera_snapshot` for A1 and P1 series (port 6000) and, new, X1, H2 and P2 series over RTSP with ffmpeg.
- `list_files`, `set_light`.
- Live dashboard as an MCP App (`show_dashboard`, also opened by `printer_status`): cards per printer with progress, temperatures, spools, errors, camera picture and light switch, refreshed every 15 s.

### Bambu Studio

- `slice_model` as before (nozzle from the printer, loaded filament, verified `settings`, settings kept when the file is opened in the window), plus a note when no filament was found and the default was used.
- New: `list_presets`, `inspect_3mf` (time, filament, objects, warnings, changed settings, plate thumbnail), `open_in_bambu_studio`.
- Bambu Studio is found on macOS, Windows and Linux (`BAMBU_STUDIO_PATH`; `BAMBU_STUDIO_APP` still works).

### Control, behind opt-in switches

- `BAMBU_ALLOW_CONTROL=true`: `control_print` (pause, resume, stop), `set_speed`, `set_fan`, `delete_file`.
- `BAMBU_ALLOW_PRINT=true`: `upload_file`, `start_print`.
- Without the switches these tools are not registered. Stopping, deleting and starting need `confirm: true`; `start_print` is refused while the printer is busy.

### Setup

- `npx -y bambulab-mcp-v2 --init` adds a printer step by step with a connection test and writes the list with permissions 600.
- `--check` and the tool `check_setup` report printers, Bambu Studio, presets, ffmpeg and the switches, and test every printer.
- The printer list moved to `~/.config/bambulab-mcp-v2/printers.json`; `~/.config/bambu-status-mcp/printers.json` is still read when the new file does not exist.
- Resources `bambu://printers`, `bambu://printer/{name}`, `bambu://presets/{name}`; prompts `check_printers`, `prepare_print`, `watch_print`.
- One-click bundle for Claude Desktop (`.mcpb`).

### Security

- Access codes never appear in results, errors or logs; RTSP addresses are redacted.
