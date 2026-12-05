# CadQuery Viewer for VS Code

Run [CadQuery](https://github.com/CadQuery/cadquery) programs from VS Code, look at the resulting
workplanes, shapes, sketches and assemblies in an interactive 3D viewer, and keep working with the
objects in a live Python console.

## Features

- **Choose the Python interpreter.** Run **CadQuery: Select Python Interpreter**, or click the
  interpreter in the status bar or the viewer toolbar. The picker lists interpreters from the
  Python extension, workspace virtualenvs, conda, pyenv and `PATH`, and marks the ones that have
  CadQuery installed. If you don't choose one, the extension uses the Python extension's active
  interpreter.
- **Run and Run on save.** Use the ▶ button in the editor title bar, the viewer toolbar or the
  status bar (or press `Ctrl+Alt+Enter`). The toggle next to it turns on running every time you
  save. Saving a helper module that sits next to the program also re-runs the program.
- **Live console.** Each run executes inside one persistent interactive Python session in the
  **CadQuery** terminal. After a run, every variable from the program is available at the `>>>`
  prompt:
  ```python
  >>> result.faces(">Z").val().Area()
  >>> show_object(result.edges("|Z"), name="vertical edges")   # updates the viewer immediately
  >>> refresh()                                                  # push every CadQuery object in the namespace
  ```
- **Object list.** Every `Workplane`, `Assembly`, `Shape` and `Sketch` the program creates is
  listed, each with a visibility check box.
  - Objects passed to `show_object()` start visible. Everything else is listed but hidden, and is
    only tessellated the first time you show it. If the program never calls `show_object()`,
    everything is shown.
  - **Sort** by *Visible first* (the default) or *Program order*.
  - Assemblies expand into a sub-tree of their parts, and each part has its own check box.
  - Double-click a row to isolate it. Click `L12` to jump to the line that created the object.
  - Your visibility changes are remembered per file between runs. **Reset** goes back to what
    `show_object()` says.
- **Hide and show in the 3D view.** Right-click an object for *Hide part*, *Hide object*,
  *Isolate*, *Show all*, *Hide all* and *Reset*. Press `H` to hide the object under the cursor.
- **Hover inspection.** Faces, edges and vertices highlight under the cursor, and a floating box
  shows their geometry: type, area or length, centre, normal, radius, axis, bounds and so on. It
  also shows a **CadQuery selector** that picks exactly that item, for example `.faces(">Z")`,
  `.edges("|Z and >X and <Y")` or `.faces("%CYLINDER").faces("<X and >Y")`, together with the full
  expression, such as `result.faces(">Z")`. Every suggested selector is checked to select only that
  item. When no string selector can do it, you get a `NearestToPointSelector` instead.
  Click to pin the box and get *Copy* buttons. Press `Esc` to release it.
- **STEP files.** Right-click a `.step`/`.stp` file in the Explorer and choose **View STEP File
  in CadQuery Viewer**, use the button in the editor title bar, or press `Ctrl+Alt+Enter` while
  it is open. The file keeps its assembly tree, part names, colours and placements, and you get
  the same object list, hover inspection and *Open in Slicer / CAM* as for CadQuery models. The
  loaded model is a `cq.Assembly` in the console (named after the file, e.g. `bracket`), and
  `load_step(path)` loads any STEP file from the prompt. With *Run on save* on, the view reloads
  when the STEP file changes on disk, for example after re-exporting it from your CAD program.
- **Open in Slicer / CAM.** Right-click an object or assembly part in the object list (or in the
  3D view) and choose *Open in Slicer* or *Open in CAM*. The part is exported (STL, 3MF or STEP)
  and opened in the program you chose. If no program is set yet, you are asked to pick its
  executable. Set the programs, export formats and export folder in the viewer's **Settings** tab.
- **Errors.** Exceptions appear in the viewer with their traceback and as a diagnostic on the
  failing line. The last successful objects stay listed.

## The `show_object` API

This is compatible with CQ-editor:

```python
show_object(obj, name=None, options=None)   # options: {"color": ..., "alpha": 0..1}
debug(obj, name=None)                       # translucent red
```

`color` can be a CSS-like name (`"red"`), a `cq.Color`, `"#rrggbb"`, or an RGB tuple with values
from 0 to 1 or from 0 to 255. Assemblies use their own part colours.

## Requirements

- VS Code 1.82 or newer.
- A Python interpreter with CadQuery installed (`pip install cadquery`). If CadQuery is missing,
  the extension offers to install it with pip.

## Settings

| Setting | Default | |
|---|---|---|
| `cadqueryViewer.pythonPath` | `""` | Interpreter to use. Empty means the Python extension's interpreter. `${workspaceFolder}` is supported. |
| `cadqueryViewer.runOnSave` | `false` | Re-run on save. |
| `cadqueryViewer.showConsoleOnRun` | `true` | Reveal the console, without focusing it, when running. |
| `cadqueryViewer.tessellation.tolerance` | `0` | Linear deflection. `0` means automatic: 0.1% of the bounding-box diagonal. |
| `cadqueryViewer.tessellation.angularTolerance` | `0.2` | Angular deflection in radians. |
| `cadqueryViewer.slicer.path` | `""` | Slicer executable for *Open in Slicer*. |
| `cadqueryViewer.slicer.format` | `stl` | Export format for the slicer: `stl`, `3mf` or `step`. |
| `cadqueryViewer.cam.path` | `""` | CAM executable for *Open in CAM*. |
| `cadqueryViewer.cam.format` | `step` | Export format for the CAM program. |
| `cadqueryViewer.exportDirectory` | `""` | Where parts are exported. Empty means `<temp>/cadquery-viewer`. |

## How it works

`src/` holds the extension. It starts `python -i python/cqv_bootstrap.py` in a terminal, so you get
the interpreter's normal REPL with readline and history. The bridge (`python/cqv_bridge.py`)
connects back to the extension over a localhost socket that is protected by a random token.

When you run a program, the bridge:
1. clears `__main__`'s namespace,
2. drops cached modules imported from the program's folder, so edited helpers reload,
3. executes your code on a worker thread while the REPL stays usable,
4. collects the CadQuery objects, and
5. tessellates them with OCP, keeping face, edge and vertex indices.

Hover queries go back to the live session, which computes the geometric properties and searches
for a selector.

The viewer (`media/`) is a three.js webview with an orthographic camera and trackball controls, so it rotates freely about any axis. The Iso, Top, Front and Right buttons, and clicking a label on the corner axis indicator, return to a Z-up view. three.js r170
ships inside the extension, so it works offline.

Notes:
- Programs run on a worker thread. Use **Stop** to interrupt a long Python loop; it can't
  interrupt a single long OCCT call. If something hangs, use **CadQuery: Restart Python Session**.
- Closing the terminal or typing `exit()` ends the session. The next run starts a new one.

## Development

Open this folder in VS Code and press `F5` (*Run CadQuery Viewer extension*). There is no build
step: the extension is plain JavaScript. To make an installable package:

```sh
python3 tools/build_vsix.py            # writes cadquery-viewer-0.1.0.vsix
code --install-extension cadquery-viewer-0.1.0.vsix
```
