"""Bridge between a live CadQuery Python session and the VS Code CadQuery Viewer.

The extension starts ``python -i cqv_bootstrap.py`` in a VS Code terminal.  This
module connects back to the extension over a localhost TCP socket and then the
interpreter drops into its normal interactive prompt.  Programs sent from VS Code
are executed in ``__main__``'s namespace, so every variable they create is
available at the prompt afterwards.

Wire protocol: newline-delimited JSON in both directions.
"""

import array
import ast
import base64
import builtins
import ctypes
import itertools
import json
import linecache
import math
import os
import socket
import sys
import threading
import time
import traceback

_sock = None
_send_lock = threading.Lock()
_run_lock = threading.Lock()
_run_thread = None
_running = False
_current_file = None
_shown = []  # show_object() calls since the last run started
_seq = itertools.count()
_registry = {}  # node id -> {"shape", "local", "expr", "name"}
_config = {"tolerance": 0.0, "angularTolerance": 0.2}
_cq_mod = None


# --------------------------------------------------------------------------- utils


def _cq():
    global _cq_mod
    if _cq_mod is None:
        import cadquery

        _cq_mod = cadquery
    return _cq_mod


def _send(obj):
    if _sock is None:
        return
    data = (json.dumps(obj, separators=(",", ":"), default=str) + "\n").encode("utf-8")
    with _send_lock:
        try:
            _sock.sendall(data)
        except OSError:
            pass


def _console_note(text):
    """Print a note in the console without wrecking the prompt too badly."""
    try:
        sys.stdout.write("\n" + text + "\n")
        if hasattr(sys, "ps1") and not _in_console_thread():
            sys.stdout.write(str(sys.ps1))
        sys.stdout.flush()
    except Exception:
        pass


def _in_console_thread():
    return threading.current_thread() is threading.main_thread()


def _b64(arr):
    return base64.b64encode(arr.tobytes()).decode("ascii")


def _fmt(x):
    if isinstance(x, float):
        if math.isnan(x) or math.isinf(x):
            return str(x)
        s = "%.4f" % x
        s = s.rstrip("0").rstrip(".")
        return "0" if s in ("-0", "") else s
    return str(x)


def _vec(v):
    if hasattr(v, "toTuple"):
        v = v.toTuple()
    elif hasattr(v, "X") and callable(v.X):
        v = (v.X(), v.Y(), v.Z())
    return "(" + ", ".join(_fmt(float(c)) for c in v) + ")"


# ----------------------------------------------------------------- user-facing API


def show_object(obj, name=None, options=None, **kwargs):
    """Show ``obj`` in the CadQuery Viewer (CQ-editor compatible).

    options / kwargs: ``color`` (name, '#rrggbb', (r, g, b) 0-1 or 0-255) and
    ``alpha`` (0-1).
    """
    opts = dict(options or {})
    opts.update(kwargs)
    line = None
    try:
        frame = sys._getframe(1)
        if _current_file and os.path.abspath(frame.f_code.co_filename) == _current_file:
            line = frame.f_lineno
    except Exception:
        pass
    _shown.append({"obj": obj, "name": name, "options": opts, "line": line, "seq": next(_seq)})
    if not _running:
        # Called from the interactive console: refresh the viewer right away.
        _publish(None, 0.0, from_console=True)


def debug(obj, name=None, options=None, **kwargs):
    """Like show_object() but rendered as a translucent red debug object."""
    opts = {"color": (1.0, 0.1, 0.1), "alpha": 0.5}
    opts.update(options or {})
    opts.update(kwargs)
    opts["debug"] = True
    show_object(obj, name=name, options=opts)


def load_step(path, name=None):
    """Load a STEP file as a ``cq.Assembly`` that keeps its part tree, names,
    colours and placements (falls back to a flat ``cq.Workplane``)."""
    cq = _cq()
    path = os.path.abspath(path)
    stem = name or os.path.splitext(os.path.basename(path))[0]
    try:
        assy = _read_step_xcaf(path, stem)
        if assy is not None:
            return assy
    except Exception:
        traceback.print_exc()
        sys.stderr.write("[CadQuery Viewer] reading STEP structure failed, loading plain geometry\n")
    return cq.importers.importStep(path)


def _read_step_xcaf(path, root_name):
    cq = _cq()
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.Quantity import Quantity_ColorRGBA
    from OCP.STEPCAFControl import STEPCAFControl_Reader
    from OCP.TCollection import TCollection_ExtendedString
    from OCP.TDataStd import TDataStd_Name
    from OCP.TDF import TDF_Label, TDF_LabelSequence
    from OCP.TDocStd import TDocStd_Document
    from OCP.XCAFDoc import XCAFDoc_ColorType, XCAFDoc_DocumentTool

    doc = TDocStd_Document(TCollection_ExtendedString("XmlOcaf"))
    reader = STEPCAFControl_Reader()
    reader.SetColorMode(True)
    reader.SetNameMode(True)
    if reader.ReadFile(path) != IFSelect_RetDone:
        raise ValueError("STEP file could not be read: %s" % path)
    if not reader.Transfer(doc):
        raise ValueError("STEP file could not be transferred: %s" % path)
    shapes = XCAFDoc_DocumentTool.ShapeTool_s(doc.Main())
    colors = XCAFDoc_DocumentTool.ColorTool_s(doc.Main())
    used = set()

    def seq_list(fill):
        seq = TDF_LabelSequence()
        fill(seq)
        return [seq.Value(i + 1) for i in range(seq.Length())]

    def label_name(label):
        attr = TDataStd_Name()
        if label.FindAttribute(TDataStd_Name.GetID_s(), attr):
            n = attr.Get().ToExtString().strip()
            if n:
                return n
        return None

    def unique(n):
        base = (n or "part").replace('"', "'").replace("\\", "/")
        n, k = base, 2
        while n in used:
            n, k = "%s (%d)" % (base, k), k + 1
        used.add(n)
        return n

    def label_color(label):
        c = Quantity_ColorRGBA()
        for t in (XCAFDoc_ColorType.XCAFDoc_ColorSurf, XCAFDoc_ColorType.XCAFDoc_ColorGen):
            if colors.GetColor_s(label, t, c):
                col = cq.Color()
                col.wrapped = c
                return col
        return None

    def body_color(label):
        col = label_color(label)
        if col is None:  # many exporters colour the solid sub-shape instead
            for sub in seq_list(lambda q: shapes.GetSubShapes_s(label, q)):
                col = label_color(sub)
                if col is not None:
                    break
        return col

    # 1. read the label tree into plain dicts
    def build(label, name, loc, color):
        node = {"name": name, "loc": loc, "color": color, "shape": None, "children": []}
        if shapes.IsAssembly_s(label):
            node["color"] = color or label_color(label)
            for comp in seq_list(lambda q: shapes.GetComponents_s(label, q, False)):
                ref = TDF_Label()
                if not shapes.GetReferredShape_s(comp, ref):
                    ref = comp
                inst = label_name(comp)
                child = build(
                    ref,
                    inst if not _generic_step_name(inst) else label_name(ref),
                    cq.Location(shapes.GetLocation_s(comp)),
                    label_color(comp),
                )
                if child is not None:
                    node["children"].append(child)
            return node
        topo = shapes.GetShape_s(label)
        if topo is None or topo.IsNull():
            return None
        node["shape"] = cq.Shape.cast(topo)
        node["color"] = color or body_color(label)
        return node

    # 2. drop wrapper levels (an assembly holding exactly one unplaced child)
    def simplify(node):
        node["children"] = [simplify(c) for c in node["children"]]
        while len(node["children"]) == 1 and node["shape"] is None and _is_identity(node["children"][0]["loc"]):
            only = node["children"][0]
            node["shape"] = only["shape"]
            node["color"] = node["color"] or only["color"]
            node["children"] = only["children"]
            if _generic_step_name(node["name"]):
                node["name"] = only["name"]
        return node

    # 3. turn the tree into a cq.Assembly with unique names
    def to_assy(node):
        a = cq.Assembly(node["shape"], name=unique(node["name"]), loc=node["loc"], color=node["color"])
        for c in node["children"]:
            a.add(to_assy(c))
        return a

    roots = [l for l in seq_list(shapes.GetFreeShapes) if not l.IsNull()]
    tree = [t for t in (build(r, label_name(r), cq.Location(), None) for r in roots) if t is not None]
    if not tree:
        return None
    if len(tree) == 1:
        top = tree[0]
    else:
        top = {"name": root_name, "loc": cq.Location(), "color": None, "shape": None, "children": tree}
    top = simplify(top)
    if _generic_step_name(top["name"]):
        top["name"] = root_name
    return to_assy(top)


def _generic_step_name(n):
    """Names exporters write when the user gave none (instance ids, translator banners)."""
    if not n or not n.strip():
        return True
    n = n.strip()
    return bool(
        n.isdigit()
        or n.upper().startswith(("NAUO", "OPEN CASCADE STEP TRANSLATOR"))
        or n.upper() in ("SOLID", "PART", "COMPOUND", "SHELL", "UNKNOWN", "NONE")
    )


def _is_identity(loc):
    (x, y, z), (rx, ry, rz) = loc.toTuple()
    return max(abs(x), abs(y), abs(z), abs(rx), abs(ry), abs(rz)) < 1e-9


def refresh():
    """Re-scan the console namespace and push every CadQuery object to the viewer."""
    _publish(None, 0.0, from_console=True)


def log(*args):
    print(*args)


# ------------------------------------------------------------------------ start up


def start():
    global _sock
    port = int(os.environ["CQV_PORT"])
    token = os.environ.get("CQV_TOKEN", "")
    _sock = socket.create_connection(("127.0.0.1", port))
    _sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
    _send(
        {
            "type": "hello",
            "token": token,
            "pid": os.getpid(),
            "python": sys.version.split()[0],
            "executable": sys.executable,
        }
    )
    for fn in (show_object, debug, refresh, load_step):
        setattr(builtins, fn.__name__, fn)
    # Do the heavy imports now, on the main thread, before the interactive
    # prompt starts: importing the same modules concurrently from the REPL
    # start-up and from a worker thread can fail with circular-import errors.
    for mod in ("typing", "dataclasses", "readline", "rlcompleter", "_pyrepl.main", "_pyrepl.readline"):
        try:
            __import__(mod)
        except Exception:
            pass
    print("Loading CadQuery...", end="", flush=True)
    _warmup()
    print("\r" + " " * 20 + "\r", end="", flush=True)
    threading.Thread(target=_reader, name="cqv-reader", daemon=True).start()
    print(
        "CadQuery Viewer console - the variables of the last run live here.\n"
        "  show_object(obj, name=None, options=None)  add an object to the viewer\n"
        "  debug(obj)                                 show a translucent red debug object\n"
        "  refresh()                                  push all CadQuery objects in this namespace\n"
        "  load_step(path)                            load a STEP file as a cq.Assembly\n"
    )


def _warmup():
    try:
        cq = _cq()
        _send({"type": "ready", "cadquery": getattr(cq, "__version__", "?")})
    except Exception as e:  # cadquery missing / broken
        _send({"type": "ready", "cadquery": None, "error": "%s: %s" % (type(e).__name__, e)})


def _reader():
    f = _sock.makefile("rb")
    for raw in f:
        try:
            msg = json.loads(raw.decode("utf-8"))
        except ValueError:
            continue
        t = msg.get("type")
        if t == "run":
            _start_run(msg)
        elif t == "info":
            threading.Thread(target=_handle_info, args=(msg,), daemon=True).start()
        elif t == "mesh":
            threading.Thread(target=_handle_mesh, args=(msg,), daemon=True).start()
        elif t == "export":
            threading.Thread(target=_handle_export, args=(msg,), daemon=True).start()
        elif t == "stop":
            _stop()
        elif t == "config":
            _config.update(msg.get("config") or {})
        elif t == "ping":
            _send({"type": "response", "id": msg.get("id"), "ok": True})
    # VS Code went away: leave the console usable on its own.
    _console_note("[CadQuery Viewer] lost connection to VS Code.")


# ------------------------------------------------------------------------- running


def _start_run(msg):
    global _run_thread
    if _run_thread is not None and _run_thread.is_alive():
        _send({"type": "response", "id": msg.get("id"), "ok": False, "error": "A run is already in progress."})
        return
    _run_thread = threading.Thread(target=_run, args=(msg,), name="cqv-run", daemon=True)
    _run_thread.start()


def _stop():
    t = _run_thread
    if t is not None and t.is_alive():
        ctypes.pythonapi.PyThreadState_SetAsyncExc(ctypes.c_ulong(t.ident), ctypes.py_object(KeyboardInterrupt))


def _purge_modules(directory):
    """Forget the user's own modules imported from the program's directory so
    edits are picked up on the next run.

    Installed packages are never purged, even when the environment lives inside
    the project folder (e.g. ./.venv): re-importing compiled extensions such as
    OCP or VTK crashes the interpreter.
    """
    def norm(p):
        return os.path.normcase(os.path.realpath(p))

    directory = norm(directory)
    protected = {norm(p) for p in (sys.prefix, sys.base_prefix, sys.exec_prefix) if p}
    for name, mod in list(sys.modules.items()):
        f = getattr(mod, "__file__", None)
        if not f or name in ("__main__", "cqv_bridge", "cqv_bootstrap"):
            continue
        try:
            path = norm(f)
            if not path.startswith(directory + os.sep):
                continue
            if not path.endswith((".py", ".pyc")):
                continue  # compiled extension module
            parts = path.split(os.sep)
            if "site-packages" in parts or "dist-packages" in parts:
                continue
            if any(path.startswith(pp + os.sep) for pp in protected):
                continue
            del sys.modules[name]
        except Exception:
            pass


def _run(msg):
    global _running, _current_file
    with _run_lock:
        _config.update(msg.get("config") or {})
        path = os.path.abspath(msg.get("file") or "<cadquery>")
        code = msg.get("code") or ""
        _send({"type": "status", "state": "running", "file": path})
        _send({"type": "response", "id": msg.get("id"), "ok": True})

        main = sys.modules["__main__"]
        ns = main.__dict__
        keep = {k: ns[k] for k in ("__builtins__", "__loader__", "__spec__", "__package__") if k in ns}
        ns.clear()
        ns.update(keep)
        ns.update(
            {
                "__name__": "__main__",
                "__file__": path,
                "__doc__": None,
                "show_object": show_object,
                "debug": debug,
                "load_step": load_step,
                "log": log,
                "refresh": refresh,
            }
        )
        directory = os.path.dirname(path)
        if os.path.isdir(directory):
            if directory not in sys.path:
                sys.path.insert(0, directory)
            _purge_modules(directory)
            try:
                os.chdir(directory)
            except OSError:
                pass

        linecache.cache[path] = (len(code), None, code.splitlines(True), path)
        _shown.clear()
        _current_file = path
        _running = True
        error = None
        t0 = time.perf_counter()
        try:
            exec(compile(code, path, "exec"), ns)
        except SystemExit:
            pass
        except BaseException as e:  # includes KeyboardInterrupt from Stop
            error = _format_error(e, path)
            sys.stderr.write(error["traceback"])
        finally:
            _running = False
        elapsed = time.perf_counter() - t0
        n = _publish(error, elapsed, code=code)
        status = "error" if error else "ok"
        _console_note(
            "[CadQuery Viewer] ran %s in %.2fs - %s, %d object(s)" % (os.path.basename(path), elapsed, status, n)
        )


def _format_error(e, path):
    line = getattr(e, "lineno", None) if isinstance(e, SyntaxError) else None
    tb = e.__traceback__
    for fr, ln in traceback.walk_tb(tb):
        if os.path.abspath(fr.f_code.co_filename) == path:
            line = ln
    # Drop the bridge's own frames from the top of the traceback.
    while tb is not None and os.path.basename(tb.tb_frame.f_code.co_filename) == "cqv_bridge.py":
        tb = tb.tb_next
    lines = traceback.format_exception(type(e), e, tb)
    return {
        "type": type(e).__name__,
        "message": str(e) or type(e).__name__,
        "line": line,
        "file": path,
        "traceback": "".join(lines),
    }


# ---------------------------------------------------------------------- collecting


def _renderable(v):
    try:
        cq = _cq()
    except Exception:
        return False
    if isinstance(v, (cq.Workplane, cq.Assembly, cq.Shape, cq.Sketch)):
        return True
    try:
        from OCP.TopoDS import TopoDS_Shape

        return isinstance(v, TopoDS_Shape)
    except Exception:
        return False


def _assign_lines(code):
    lines = {}
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return lines
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store):
            if n.id not in lines or n.lineno < lines[n.id]:
                lines[n.id] = n.lineno
    return lines


_last_code = ""


def _collect(code):
    ns = sys.modules["__main__"].__dict__
    lines = _assign_lines(code)
    entries = []
    by_id = {}
    for i, (k, v) in enumerate(list(ns.items())):
        if k.startswith("_") or not _renderable(v) or id(v) in by_id:
            continue
        if _to_shape(v) is None and not isinstance(v, _cq().Assembly):
            continue  # e.g. an empty cq.Workplane("XY")
        e = {"name": k, "var": k, "obj": v, "shown": False, "options": {}, "line": lines.get(k), "seq": -100000 + i}
        entries.append(e)
        by_id[id(v)] = e
    for s in _shown:
        e = by_id.get(id(s["obj"]))
        if e is None:
            e = {"name": s["name"], "var": None, "obj": s["obj"], "shown": True, "options": {}, "line": s["line"], "seq": s["seq"]}
            entries.append(e)
            by_id[id(s["obj"])] = e
        e["shown"] = True
        if s["name"]:
            e["name"] = s["name"]
        e["options"].update(s["options"])
    auto = False
    if entries and not any(e["shown"] for e in entries):
        auto = True  # nothing passed to show_object(): show everything
        for e in entries:
            e["shown"] = True
    entries.sort(key=lambda e: (e["line"] if e["line"] is not None else 10**9, e["seq"]))
    used = set()
    for n, e in enumerate(entries):
        base = e["name"] or ("Object %d" % (n + 1))
        name, k = base, 2
        while name in used:
            name, k = "%s (%d)" % (base, k), k + 1
        used.add(name)
        e["name"] = name
    return entries, auto


def _to_shape(v):
    """Convert anything showable (except Assembly) into a cq.Shape, or None."""
    cq = _cq()
    if v is None:
        return None
    if isinstance(v, cq.Shape):
        return v
    if isinstance(v, cq.Workplane):
        shapes = []
        for x in v.vals():
            if isinstance(x, cq.Shape):
                shapes.append(x)
            elif isinstance(x, cq.Sketch):
                s = _to_shape(x)
                if s is not None:
                    shapes.append(s)
            elif isinstance(x, cq.Vector):
                shapes.append(cq.Vertex.makeVertex(*x.toTuple()))
        if not shapes:
            return None
        return shapes[0] if len(shapes) == 1 else cq.Compound.makeCompound(shapes)
    if isinstance(v, cq.Sketch):
        faces = getattr(v, "_faces", None)
        if faces is not None and faces.Faces():
            return faces
        edges = getattr(v, "_edges", None) or []
        return cq.Compound.makeCompound(edges) if edges else None
    if isinstance(v, (list, tuple)):
        shapes = [s for s in (_to_shape(x) for x in v) if s is not None]
        if not shapes:
            return None
        return shapes[0] if len(shapes) == 1 else cq.Compound.makeCompound(shapes)
    try:
        from OCP.TopoDS import TopoDS_Shape

        if isinstance(v, TopoDS_Shape):
            return cq.Shape.cast(v)
    except Exception:
        pass
    return None


_NAMED_COLORS = {
    "red": (1, 0, 0), "green": (0, 0.6, 0), "blue": (0, 0.3, 1), "yellow": (1, 0.85, 0),
    "orange": (1, 0.55, 0), "purple": (0.55, 0.2, 0.8), "cyan": (0, 0.8, 0.9), "magenta": (0.9, 0, 0.9),
    "white": (1, 1, 1), "black": (0.1, 0.1, 0.1), "gray": (0.6, 0.6, 0.6), "grey": (0.6, 0.6, 0.6),
    "silver": (0.75, 0.75, 0.78), "gold": (0.9, 0.7, 0.2), "brown": (0.55, 0.35, 0.15), "pink": (1, 0.6, 0.75),
}


def _color(c):
    """-> ([r, g, b] 0-1, alpha or None)"""
    if c is None:
        return None, None
    cq = _cq()
    try:
        if isinstance(c, cq.Color):
            t = c.toTuple()
            return [t[0], t[1], t[2]], (t[3] if len(t) > 3 else None)
        if isinstance(c, str):
            s = c.strip()
            if s.startswith("#") and len(s) in (7, 9):
                vals = [int(s[i : i + 2], 16) / 255.0 for i in range(1, len(s), 2)]
                return vals[:3], (vals[3] if len(vals) > 3 else None)
            if s.lower() in _NAMED_COLORS:
                return list(_NAMED_COLORS[s.lower()]), None
            t = cq.Color(s).toTuple()
            return [t[0], t[1], t[2]], None
        c = list(c)
        if any(x > 1 for x in c):
            c = [x / 255.0 for x in c]
        return c[:3], (c[3] if len(c) > 3 else None)
    except Exception:
        return None, None


# --------------------------------------------------------------------- tessellation


def _tolerances(shape):
    tol = float(_config.get("tolerance") or 0)
    ang = float(_config.get("angularTolerance") or 0.2)
    if tol <= 0:
        try:
            diag = shape.BoundingBox().DiagonalLength
        except Exception:
            diag = 100.0
        tol = max(diag * 1e-3, 1e-4)
    return tol, ang


def _mesh(shape):
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Curve
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.GCPnts import GCPnts_TangentialDeflection
    from OCP.TopAbs import TopAbs_REVERSED
    from OCP.TopLoc import TopLoc_Location

    try:
        from OCP.BRepLib import BRepLib_ToolTriangulatedShape
    except Exception:
        BRepLib_ToolTriangulatedShape = None

    tol, ang = _tolerances(shape)
    faces = shape.Faces()
    edges = shape.Edges()
    verts = shape.Vertices()

    pos, nrm, idx, franges = array.array("f"), array.array("f"), array.array("I"), array.array("I")
    have_normals = BRepLib_ToolTriangulatedShape is not None
    if faces:
        BRepMesh_IncrementalMesh(shape.wrapped, tol, False, ang, True)
    for f in faces:
        start = len(idx)
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(f.wrapped, loc)
        if tri is not None:
            trsf = loc.Transformation()
            rev = f.wrapped.Orientation() == TopAbs_REVERSED
            base = len(pos) // 3
            nn = tri.NbNodes()
            for i in range(1, nn + 1):
                p = tri.Node(i).Transformed(trsf)
                pos.extend((p.X(), p.Y(), p.Z()))
            if have_normals:
                try:
                    if not tri.HasNormals():
                        BRepLib_ToolTriangulatedShape.ComputeNormals_s(f.wrapped, tri)
                    s = -1.0 if rev else 1.0
                    for i in range(1, nn + 1):
                        d = tri.Normal(i).Transformed(trsf)
                        nrm.extend((s * d.X(), s * d.Y(), s * d.Z()))
                except Exception:
                    have_normals = False
            for i in range(1, tri.NbTriangles() + 1):
                t = tri.Triangle(i)
                a, b, c = t.Value(1), t.Value(2), t.Value(3)
                if rev:
                    b, c = c, b
                idx.extend((base + a - 1, base + b - 1, base + c - 1))
        franges.extend((start, len(idx) - start))

    epos, ecount = array.array("f"), array.array("I")
    for e in edges:
        pts = []
        try:
            if not BRep_Tool.Degenerated_s(e.wrapped):
                curve = BRepAdaptor_Curve(e.wrapped)
                d = GCPnts_TangentialDeflection(curve, ang, tol)
                for i in range(1, d.NbPoints() + 1):
                    p = d.Value(i)
                    pts.append((p.X(), p.Y(), p.Z()))
        except Exception:
            try:
                n = 2 if e.geomType() == "LINE" else 48
                pts = [e.positionAt(i / (n - 1)).toTuple() for i in range(n)]
            except Exception:
                pts = []
        ecount.append(len(pts))
        for p in pts:
            epos.extend(p)

    vpos = array.array("f")
    for v in verts:
        vpos.extend((v.X, v.Y, v.Z))

    out = {
        "pos": _b64(pos),
        "idx": _b64(idx),
        "franges": _b64(franges),
        "epos": _b64(epos),
        "ecount": _b64(ecount),
        "vpos": _b64(vpos),
        "counts": [len(faces), len(edges), len(verts)],
    }
    if have_normals and len(nrm) == len(pos):
        out["nrm"] = _b64(nrm)
    return out


def _shape_kind(v):
    cq = _cq()
    if isinstance(v, cq.Assembly):
        return "Assembly"
    if isinstance(v, cq.Workplane):
        return "Workplane"
    if isinstance(v, cq.Sketch):
        return "Sketch"
    if isinstance(v, cq.Shape):
        return type(v).__name__
    return type(v).__name__


def _node_for_shape(node_id, name, obj, shape, local, expr, color, alpha, lazy=False):
    _registry[node_id] = {"shape": shape, "local": local, "expr": expr, "name": name}
    has = shape is not None
    return {
        "id": node_id,
        "name": name,
        "kind": _shape_kind(obj),
        "color": color,
        "alpha": alpha,
        # Hidden objects are tessellated on demand (see _handle_mesh).
        "mesh": _mesh(shape) if has and not lazy else None,
        "pending": bool(has and lazy),
        "children": [],
    }


def _assembly_node(assy, node_id, parent_loc, parent_color, root_expr, lazy=False, keys=None):
    cq = _cq()
    if keys is None:
        # Key of every sub-assembly in root.objects: plain names in older CadQuery,
        # "parent/child" paths in newer versions.
        try:
            keys = {id(v): k for k, v in assy.objects.items()}
        except Exception:
            keys = {}
    loc = assy.loc if parent_loc is None else parent_loc * assy.loc
    color, alpha = _color(assy.color) if assy.color is not None else (None, None)
    if color is None and parent_color is not None:
        color, alpha = parent_color
    local = _to_shape(assy.obj)
    shapes = getattr(assy, "shapes", None)
    if local is None and shapes:
        ss = [s for s in shapes if isinstance(s, cq.Shape)]
        if ss:
            local = ss[0] if len(ss) == 1 else cq.Compound.makeCompound(ss)
    moved = local.moved(loc) if local is not None else None
    key = keys.get(id(assy), assy.name)
    expr = "%s.objects[%r].obj" % (root_expr, key) if root_expr else None
    if isinstance(assy.obj, cq.Shape) and expr:
        expr = "cq.Workplane().add(%s)" % expr
    node = _node_for_shape(node_id, assy.name, assy if local is None else assy.obj, moved, local, expr, color, alpha, lazy)
    node["kind"] = "Assembly" if assy.children else ("Part" if local is not None else "Empty")
    for i, ch in enumerate(assy.children):
        node["children"].append(
            _assembly_node(ch, "%s/%d" % (node_id, i), loc, (color, alpha) if color else None, root_expr, lazy, keys)
        )
    return node


def _publish(error, elapsed, code=None, from_console=False):
    global _last_code
    if code is not None:
        _last_code = code
    objects = []
    try:
        cq = _cq()
        entries, auto = _collect(_last_code)
        _registry.clear()
        for n, e in enumerate(entries):
            oid = "o%d" % n
            obj = e["obj"]
            color, alpha = _color(e["options"].get("color"))
            if e["options"].get("alpha") is not None:
                alpha = float(e["options"]["alpha"])
            elif e["options"].get("transparency") is not None:
                alpha = 1.0 - float(e["options"]["transparency"])
            try:
                if isinstance(obj, cq.Assembly):
                    root = _assembly_node(obj, oid, None, (color, alpha) if color else None, e["var"], not e["shown"])
                else:
                    shape = _to_shape(obj)
                    if e["var"] is None:
                        expr = None
                    elif isinstance(obj, cq.Workplane):
                        expr = e["var"]
                    else:
                        expr = "cq.Workplane().add(%s)" % e["var"]
                    root = _node_for_shape(oid, e["name"], obj, shape, shape, expr, color, alpha, not e["shown"])
            except Exception as ex:
                root = {"id": oid, "name": e["name"], "kind": "Error", "mesh": None, "children": [], "error": str(ex)}
                traceback.print_exc()
            root["name"] = e["name"]
            objects.append(
                {
                    "id": oid,
                    "name": e["name"],
                    "kind": _shape_kind(obj),
                    "shown": bool(e["shown"]),
                    "debug": bool(e["options"].get("debug")),
                    "order": n,
                    "line": e["line"],
                    "root": root,
                }
            )
    except Exception as ex:
        traceback.print_exc()
        if error is None:
            error = _format_error(ex, _current_file or "")
        auto = False
    _send(
        {
            "type": "scene",
            "file": _current_file,
            "objects": objects,
            "error": error,
            "elapsed": elapsed,
            "autoShown": auto,
            "fromConsole": from_console,
        }
    )
    return len(objects)


# ------------------------------------------------------------- hover information


def _handle_info(msg):
    try:
        result = _info(msg["objId"], msg["kind"], int(msg["index"]))
        _send({"type": "response", "id": msg.get("id"), "ok": True, "result": result})
    except Exception as e:
        _send({"type": "response", "id": msg.get("id"), "ok": False, "error": "%s: %s" % (type(e).__name__, e)})


def _handle_mesh(msg):
    """Tessellate every node of object ``objId`` (used for initially hidden objects)."""
    try:
        oid = msg["objId"]
        meshes = {}
        for nid, reg in list(_registry.items()):
            if (nid == oid or nid.startswith(oid + "/")) and reg["shape"] is not None:
                meshes[nid] = _mesh(reg["shape"])
        _send({"type": "response", "id": msg.get("id"), "ok": True, "result": meshes})
    except Exception as e:
        _send({"type": "response", "id": msg.get("id"), "ok": False, "error": "%s: %s" % (type(e).__name__, e)})


def _handle_export(msg):
    """Write node ``objId`` (and everything below it) to ``path`` as STL, STEP or 3MF."""
    try:
        _send({"type": "response", "id": msg.get("id"), "ok": True, "result": _export(msg["objId"], msg["path"], msg.get("format") or "stl")})
    except Exception as e:
        traceback.print_exc()
        _send({"type": "response", "id": msg.get("id"), "ok": False, "error": "%s: %s" % (type(e).__name__, e)})


def _export(node_id, path, fmt):
    cq = _cq()
    shapes = [
        reg["shape"]
        for nid, reg in sorted(_registry.items())
        if (nid == node_id or nid.startswith(node_id + "/")) and reg["shape"] is not None
    ]
    if not shapes:
        raise ValueError("this object has no exportable geometry - run again")
    shape = shapes[0] if len(shapes) == 1 else cq.Compound.makeCompound(shapes)
    fmt = fmt.lower()
    d = os.path.dirname(path)
    if d:
        os.makedirs(d, exist_ok=True)
    if fmt in ("step", "stp"):
        cq.exporters.export(shape, path, cq.exporters.ExportTypes.STEP)
    elif fmt in ("stl", "3mf"):
        tol, ang = _tolerances(shape)
        kind = cq.exporters.ExportTypes.STL if fmt == "stl" else getattr(cq.exporters.ExportTypes, "THREEMF", None)
        if kind is None:
            raise ValueError("3MF export needs a newer CadQuery - choose STL instead")
        cq.exporters.export(shape, path, kind, tolerance=tol, angularTolerance=min(ang, 0.1))
    else:
        raise ValueError("unsupported export format: %s" % fmt)
    return {"path": path, "bytes": os.path.getsize(path)}


def _lists(reg, which):
    key = "lists_" + which
    if key not in reg:
        s = reg[which]
        reg[key] = {"faces": s.Faces(), "edges": s.Edges(), "vertices": s.Vertices()}
    return reg[key]


def _info(node_id, kind, index):
    reg = _registry.get(node_id)
    if reg is None or reg["shape"] is None:
        raise KeyError("object is no longer available - run again")
    items = _lists(reg, "shape")[kind]
    item = items[index]
    props = []
    gtype = "VERTEX" if kind == "vertices" else item.geomType()
    if kind == "faces":
        props += _face_props(item)
    elif kind == "edges":
        props += _edge_props(item)
    else:
        props.append(("Position", _vec((item.X, item.Y, item.Z))))
    if kind != "vertices":
        bb = item.BoundingBox()
        props.append(("Bounds min", _vec((bb.xmin, bb.ymin, bb.zmin))))
        props.append(("Bounds max", _vec((bb.xmax, bb.ymax, bb.zmax))))

    local_items = _lists(reg, "local")[kind]
    sel, found = _find_selector(kind, local_items, index)
    if found:
        call = "".join(
            '.%s("%s")' % (kind, x) if isinstance(x, str) else ".%s(%s)" % (kind, x["py"]) for x in sel
        ) if sel else ".%s()" % kind
        sel = sel[0] if len(sel) == 1 and isinstance(sel[0], str) else None
    else:
        call = ".%s().vals()[%d]" % (kind, sel)
        sel = None
    expr = (reg["expr"] + call) if reg.get("expr") else None
    return {
        "type": gtype,
        "props": props,
        "selector": sel,  # single string selector, if any
        "call": call,
        "expr": expr,
        "objectName": reg["name"],
    }


def _face_props(f):
    from OCP.BRepAdaptor import BRepAdaptor_Surface

    props = [("Area", _fmt(f.Area())), ("Center", _vec(f.Center()))]
    try:
        props.append(("Normal", _vec(f.normalAt())))
    except Exception:
        pass
    try:
        s = BRepAdaptor_Surface(f.wrapped)
        t = f.geomType()
        if t == "PLANE":
            pl = s.Plane()
            props.append(("Plane origin", _vec(pl.Location())))
        elif t == "CYLINDER":
            c = s.Cylinder()
            props += [("Radius", _fmt(c.Radius())), ("Diameter", _fmt(2 * c.Radius())),
                      ("Axis origin", _vec(c.Location())), ("Axis", _vec(c.Axis().Direction()))]
        elif t == "CONE":
            c = s.Cone()
            props += [("Ref. radius", _fmt(c.RefRadius())), ("Half angle", _fmt(math.degrees(c.SemiAngle())) + "°"),
                      ("Apex", _vec(c.Apex())), ("Axis", _vec(c.Axis().Direction()))]
        elif t == "SPHERE":
            c = s.Sphere()
            props += [("Radius", _fmt(c.Radius())), ("Sphere center", _vec(c.Location()))]
        elif t == "TORUS":
            c = s.Torus()
            props += [("Major radius", _fmt(c.MajorRadius())), ("Minor radius", _fmt(c.MinorRadius())),
                      ("Torus center", _vec(c.Location())), ("Axis", _vec(c.Axis().Direction()))]
        elif t in ("BSPLINE", "BEZIER"):
            props += [("U degree", str(s.UDegree())), ("V degree", str(s.VDegree()))]
    except Exception:
        pass
    return props


def _edge_props(e):
    from OCP.BRepAdaptor import BRepAdaptor_Curve

    props = [("Length", _fmt(e.Length()))]
    try:
        props += [("Start", _vec(e.startPoint())), ("End", _vec(e.endPoint()))]
    except Exception:
        pass
    try:
        c = BRepAdaptor_Curve(e.wrapped)
        t = e.geomType()
        if t == "LINE":
            props.append(("Direction", _vec((e.endPoint() - e.startPoint()).normalized())))
        elif t == "CIRCLE":
            ci = c.Circle()
            props += [("Radius", _fmt(ci.Radius())), ("Diameter", _fmt(2 * ci.Radius())),
                      ("Circle center", _vec(ci.Location())), ("Axis", _vec(ci.Axis().Direction()))]
            span = abs(c.LastParameter() - c.FirstParameter())
            if span < 2 * math.pi - 1e-6:
                props.append(("Arc angle", _fmt(math.degrees(span)) + "°"))
        elif t == "ELLIPSE":
            el = c.Ellipse()
            props += [("Major radius", _fmt(el.MajorRadius())), ("Minor radius", _fmt(el.MinorRadius())),
                      ("Ellipse center", _vec(el.Location()))]
        elif t in ("BSPLINE", "BEZIER"):
            props.append(("Degree", str(c.Degree())))
    except Exception:
        pass
    return props


# ------------------------------------------------------------ selector generation


def _exact_bounds(shape):
    """Tight bounding box from the exact geometry (not the display mesh)."""
    try:
        from OCP.Bnd import Bnd_Box
        from OCP.BRepBndLib import BRepBndLib

        box = Bnd_Box()
        BRepBndLib.AddOptimal_s(shape.wrapped, box, False, False)
        xmin, ymin, zmin, xmax, ymax, zmax = box.Get()
        return (xmin, ymin, zmin), (xmax, ymax, zmax)
    except Exception:
        bb = shape.BoundingBox()
        return (bb.xmin, bb.ymin, bb.zmin), (bb.xmax, bb.ymax, bb.zmax)


def _find_selector(kind, items, target):
    """Find short CadQuery string selector(s) that select exactly items[target].

    Returns (chain, True) where chain is a list of selectors applied one after
    the other (``[]`` means "the only one"); each entry is a selector string or
    ``{"py": expr}`` for a selector object.  Returns (index, False) when only
    positional indexing can identify the item.
    """
    cq = _cq()
    if len(items) == 1:
        return [], True
    Sel = cq.selectors.StringSyntaxSelector
    index = {}
    for i, s in enumerate(items):
        index.setdefault(s, i)
    all_idx = tuple(range(len(items)))

    def ev(sel, subset):
        try:
            res = Sel(sel).filter([items[j] for j in subset])
        except Exception:
            return None
        out = set()
        for r in res:
            j = index.get(r)
            if j is None:
                return None
            out.add(j)
        return frozenset(out)

    axes = "XYZ"
    base = ["%s%s" % (op, d) for d in axes for op in "><"]
    if kind != "vertices":
        base += ["|%s" % d for d in axes] + ["#%s" % d for d in axes]
        types = sorted({s.geomType() for s in items})
        if len(types) > 1:
            base += ["%" + t for t in types]
    nth = []
    if kind != "vertices":
        nth = ["%s%s[%d]" % (op, d, n) for d in axes for op in "><" for n in list(range(1, 8)) + [-2, -3]]

    def candidates(subset, cands):
        """{selector: set} for selectors whose result contains target (shortest per set)."""
        by_set = {}
        for c in cands:
            r = ev(c, subset)
            if not r or target not in r:
                continue
            prev = by_set.get(r)
            if prev is None or len(c) < len(prev):
                by_set[r] = c
        return {c: r for r, c in by_set.items()}

    def solve(subset, cands, max_terms):
        """Shortest 'a and b [and c]' selecting only target within subset."""
        res = candidates(subset, cands)
        best = None
        for c, r in res.items():
            if r == {target} and (best is None or len(c) < len(best)):
                best = c
        if best is not None or max_terms < 2:
            return best, res
        pool = sorted(res, key=lambda c: (len(res[c]), len(c)))[:30]
        for a, b in itertools.combinations(pool, 2):
            if res[a] & res[b] == {target}:
                s = "%s and %s" % (a, b)
                if best is None or len(s) < len(best):
                    best = s
        if best is not None or max_terms < 3:
            return best, res
        for a, b, c in itertools.combinations(pool[:16], 3):
            if res[a] & res[b] & res[c] == {target}:
                s = "%s and %s and %s" % (a, b, c)
                if best is None or len(s) < len(best):
                    best = s
        return best, res

    options = []  # (score, chain)
    best, res = solve(all_idx, base, 2)
    if best:
        return [best], True
    best, res = solve(all_idx, base + nth, 3)
    if best:
        options.append((len(best), [best]))
    # Chains: narrow down with a first selector, then select inside that subset
    # (min/max selectors are evaluated relative to the narrowed set).
    narrowing = dict(res)
    pool = sorted(res, key=lambda c: (len(res[c]), len(c)))[:24]
    for a, b in itertools.combinations(pool, 2):
        r = res[a] & res[b]
        if len(r) > 1:
            narrowing.setdefault("%s and %s" % (a, b), r)
    by_set = {}
    for c, r in narrowing.items():
        if r not in by_set or len(c) < len(by_set[r]):
            by_set[r] = c
    firsts = sorted(by_set.values(), key=lambda c: (len(narrowing[c]), len(c)))
    for first in firsts[:20]:
        subset = tuple(sorted(narrowing[first]))
        if len(subset) < 2 or len(subset) == len(items):
            continue
        second, _ = solve(subset, base, 2)
        if second:
            options.append((len(first) + len(second) + 12, [first, second]))
    if options:
        options.sort(key=lambda o: o[0])
        return options[0][1], True

    # No string selector works (typically concentric / symmetric geometry).
    # Try Python selector objects, optionally after a narrowing string
    # selector.  Each candidate is evaluated from the exact text shown to
    # the user, so what is copied is what was verified.
    def ev_expr(expr, subset):
        try:
            sel = eval(expr, {"cq": cq})
            res = sel.filter([items[j] for j in subset])
        except Exception:
            return None
        out = set()
        for r in res:
            j = index.get(r)
            if j is None:
                return None
            out.add(j)
        return frozenset(out)

    def nth_exprs(subset):
        """Radius/Area/Length Nth selector expressions worth trying on subset."""
        out = []
        measures = []
        if kind == "edges":
            if items[target].geomType() == "CIRCLE":
                measures.append(("RadiusNthSelector", lambda it: it.radius() if it.geomType() == "CIRCLE" else None))
            measures.append(("LengthNthSelector", lambda it: it.Length()))
        elif kind == "faces":
            measures.append(("AreaNthSelector", lambda it: it.Area()))
        for cls, f in measures:
            vals = set()
            for j in subset:
                try:
                    v = f(items[j])
                except Exception:
                    v = None
                if v is not None:
                    vals.add(round(v, 6))
            for n in range(min(len(vals), 12)):
                out.append("cq.selectors.%s(%d)" % (cls, n))
        return out

    def py_candidates(subset):
        item = items[target]
        out = nth_exprs(subset)
        try:
            # NearestToPointSelector always returns exactly one item (the first
            # on a tie), so only offer it when the target is strictly nearest.
            def centre(it):
                return cq.Vector(it.X, it.Y, it.Z) if kind == "vertices" else it.Center()

            c = centre(item)
            pt = cq.Vector(float(_fmt(c.x)), float(_fmt(c.y)), float(_fmt(c.z)))
            others = [(centre(items[j]) - pt).Length for j in subset if j != target]
            if not others or min(others) > (c - pt).Length + 1e-6:
                out.append("cq.selectors.NearestToPointSelector((%s, %s, %s))" % (_fmt(c.x), _fmt(c.y), _fmt(c.z)))
        except Exception:
            pass
        if kind != "vertices":
            try:
                lo, hi = _exact_bounds(item)
                diag = math.dist(lo, hi)
                eps = max(1e-3, diag * 1e-4)
                outer = ([v - eps for v in lo], [v + eps for v in hi])
                # Shrink only the dimensions that have extent, so flat items stay flat.
                inner = (
                    [l + eps if h - l > 4 * eps else l - eps for l, h in zip(lo, hi)],
                    [h - eps if h - l > 4 * eps else h + eps for l, h in zip(lo, hi)],
                )
                box = lambda a, b: "cq.selectors.BoxSelector((%s), (%s), boundingbox=True)" % (
                    ", ".join(_fmt(v) for v in a), ", ".join(_fmt(v) for v in b))
                out.append("%s - %s" % (box(*outer), box(*inner)))
            except Exception:
                pass
        return out

    narrowers = [None] + [f for f in firsts[:12] if 1 < len(narrowing[f]) < len(items)]
    if kind != "vertices":
        own_type = "%" + items[target].geomType()
        if own_type not in narrowers:
            r = ev(own_type, all_idx)
            if r and target in r and 1 < len(r) < len(items):
                narrowing[own_type] = r
                narrowers.insert(1, own_type)
    py_options = []
    for nar in narrowers:
        subset = all_idx if nar is None else tuple(sorted(narrowing[nar]))
        for expr in py_candidates(subset):
            if ev_expr(expr, subset) == {target}:
                chain = ([] if nar is None else [nar]) + [{"py": expr}]
                py_options.append((len(expr) + (len(nar) + 12 if nar else 0), chain))
        if py_options and nar is None:
            break
    # Radius/area/length first, then a string selector inside that group,
    # e.g. .edges(cq.selectors.RadiusNthSelector(0)).edges(">Z")
    if kind != "vertices":
        for expr in nth_exprs(all_idx):
            sub = ev_expr(expr, all_idx)
            if not sub or target not in sub or len(sub) < 2:
                continue
            second, _ = solve(tuple(sorted(sub)), base, 2)
            if second:
                py_options.append((len(expr) + len(second) + 12, [{"py": expr}, second]))
    if py_options:
        py_options.sort(key=lambda o: o[0])
        return py_options[0][1], True

    # Last resort: by index (valid, but depends on CadQuery's ordering).
    return target, False
