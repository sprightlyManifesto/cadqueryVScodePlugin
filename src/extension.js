'use strict';

const vscode = require('vscode');
const path = require('path');
const { InterpreterManager, offerInstall } = require('./interpreter');
const { Session } = require('./session');
const { ViewerPanel } = require('./viewerPanel');
const tools = require('./externalTools');

function activate(context) {
  const out = vscode.window.createOutputChannel('CadQuery Viewer');
  const interpreters = new InterpreterManager(context, out);
  const session = new Session(context, interpreters, out);
  const diagnostics = vscode.languages.createDiagnosticCollection('cadquery');
  context.subscriptions.push(out, diagnostics);

  /** Last Python document or STEP file the user ran or worked on: the run target. */
  let target = vscode.window.activeTextEditor && isRunnable(vscode.window.activeTextEditor.document)
    ? vscode.window.activeTextEditor.document.uri
    : undefined;
  let lastRun; // uri of the last program that was run

  const cfg = () => vscode.workspace.getConfiguration('cadqueryViewer');

  // ------------------------------------------------------------------ viewer
  const viewer = new ViewerPanel(context, async (msg, panel) => {
    switch (msg.type) {
      case 'run':
        return vscode.commands.executeCommand('cadqueryViewer.run');
      case 'stop':
        return session.stopRun();
      case 'setRunOnSave':
        return setRunOnSave(!!msg.value);
      case 'selectInterpreter':
        return vscode.commands.executeCommand('cadqueryViewer.selectInterpreter');
      case 'showConsole':
        return session.terminal ? session.showConsole(false) : vscode.commands.executeCommand('cadqueryViewer.showConsole');
      case 'copy':
        await vscode.env.clipboard.writeText(String(msg.text || ''));
        // Don't echo the text: the status bar would truncate it and look like a partial copy.
        vscode.window.setStatusBarMessage(`$(clippy) Copied ${msg.label || 'selector'} to the clipboard (${String(msg.text || '').length} characters)`, 3000);
        return;
      case 'reveal':
        return revealLine(msg.file, msg.line);
      case 'openInTool':
        return tools.openInTool(msg.tool, session, out, msg.objId, msg.name);
      case 'browseTool':
        await tools.browseTool(msg.tool);
        return viewer.setState({ tools: tools.toolSettings() });
      case 'setToolSetting':
        await tools.setToolSetting(msg.key, msg.value);
        // Re-sync the page: shows the stored value if the write was refused.
        return viewer.setState({ tools: tools.toolSettings() });
      case 'mesh': {
        let reply;
        try {
          reply = { type: 'mesh', reqId: msg.reqId, ok: true, meshes: await session.queryMeshes(msg.objId) };
        } catch (e) {
          reply = { type: 'mesh', reqId: msg.reqId, ok: false, error: e.message };
        }
        return panel.post(reply);
      }
      case 'info': {
        let reply;
        try {
          reply = { type: 'info', reqId: msg.reqId, ok: true, info: await session.queryInfo(msg.objId, msg.kind, msg.index) };
        } catch (e) {
          reply = { type: 'info', reqId: msg.reqId, ok: false, error: e.message };
        }
        return panel.post(reply);
      }
      default:
        return undefined;
    }
  });

  // -------------------------------------------------------------- status bar
  const sbRun = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  sbRun.command = 'cadqueryViewer.run';
  const sbSave = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);
  sbSave.command = 'cadqueryViewer.toggleRunOnSave';
  const sbInterp = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 48);
  sbInterp.command = 'cadqueryViewer.selectInterpreter';
  context.subscriptions.push(sbRun, sbSave, sbInterp);

  function updateStatusBar() {
    const on = !!cfg().get('runOnSave');
    vscode.commands.executeCommand('setContext', 'cadqueryViewer.runOnSave', on);
    sbRun.text = session.running ? '$(loading~spin) CadQuery' : '$(play) CadQuery';
    sbRun.tooltip = session.running ? 'CadQuery program is running…' : 'Run in CadQuery Viewer (Ctrl+Alt+Enter)';
    sbSave.text = on ? '$(sync) on save' : '$(sync-ignored) on save';
    sbSave.tooltip = on ? 'CadQuery: run on save is ON (click to turn off)' : 'CadQuery: run on save is OFF (click to turn on)';
    const ed = vscode.window.activeTextEditor;
    const show = viewer.visible || (ed && isRunnable(ed.document));
    for (const i of [sbRun, sbSave, sbInterp]) show ? i.show() : i.hide();
    viewer.setState({ runOnSave: on, running: session.running });
  }

  async function updateInterpreterLabel() {
    const py = await interpreters.getPythonPath();
    const info = await interpreters.probe(py);
    let label;
    if (info.error) label = `${path.basename(py)} (not found)`;
    else label = `Python ${info.version}${envName(info)}`;
    const cqText = info.cadquery ? `cadquery ${info.cadquery}` : 'cadquery not installed';
    sbInterp.text = `$(symbol-namespace) ${label}`;
    sbInterp.tooltip = `CadQuery interpreter: ${py}\n${info.error ? info.error : cqText}\nClick to change`;
    viewer.setState({ interpreter: label, interpreterPath: py, cadquery: info.cadquery || null });
  }

  async function setRunOnSave(on) {
    await cfg().update('runOnSave', on, vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global);
    updateStatusBar();
  }

  // ------------------------------------------------------------------ running
  async function runDocument(doc) {
    const file = doc.uri.scheme === 'file' ? doc.uri.fsPath : path.join(workspaceRoot() || process.cwd(), path.basename(doc.fileName || 'untitled.py'));
    return runCode(doc.uri, file, doc.getText());
  }

  /** Show a STEP file: run a small generated program that loads it with load_step(). */
  async function runStep(uri) {
    if (uri.scheme !== 'file') {
      vscode.window.showErrorMessage('Only STEP files on disk can be shown in the CadQuery Viewer.');
      return;
    }
    return runCode(uri, uri.fsPath, stepProgram(uri.fsPath));
  }

  async function runCode(uri, file, code) {
    target = uri;
    lastRun = uri;
    viewer.show(true);
    diagnostics.delete(uri);
    viewer.setState({ running: true, file: path.basename(file) });
    try {
      await session.run(file, code);
    } catch (e) {
      viewer.setState({ running: false });
      updateStatusBar();
      const choice = await vscode.window.showErrorMessage(e.message, 'Select Interpreter', 'Show Console');
      if (choice === 'Select Interpreter') vscode.commands.executeCommand('cadqueryViewer.selectInterpreter');
      if (choice === 'Show Console') session.showConsole(false);
    }
  }

  /** -> a Uri for a STEP file, a TextDocument for a program, or undefined. */
  async function resolveTarget(uri) {
    if (uri instanceof vscode.Uri) return isStepUri(uri) ? uri : vscode.workspace.openTextDocument(uri);
    const ed = vscode.window.activeTextEditor;
    if (ed && isStepUri(ed.document.uri)) return ed.document.uri;
    if (ed && isPython(ed.document)) return ed.document;
    const t = target || lastRun;
    if (t) return isStepUri(t) ? t : vscode.workspace.openTextDocument(t);
    return undefined;
  }

  session.on('status', () => updateStatusBar());
  session.on('exit', (reason) => {
    out.appendLine(reason);
    viewer.setState({ running: false, session: 'stopped' });
    updateStatusBar();
  });
  session.on('started', () => viewer.setState({ session: 'live' }));
  session.on('ready', (msg) => {
    if (!msg.cadquery) {
      const py = session.python;
      interpreters.probe(py, true).then((info) => {
        if (!info.error && !info.cadquery) offerInstall(py, info);
        else vscode.window.showErrorMessage(`CadQuery could not be imported in ${py}: ${msg.error}`);
      });
    }
  });
  session.on('scene', (scene) => {
    viewer.setScene(scene);
    updateStatusBar();
    const err = scene.error;
    if (err && err.file && err.line && !isStepUri(vscode.Uri.file(err.file))) {
      const uri = vscode.Uri.file(err.file);
      const line = Math.max(0, err.line - 1);
      const d = new vscode.Diagnostic(new vscode.Range(line, 0, line, Number.MAX_SAFE_INTEGER), `${err.type}: ${err.message}`, vscode.DiagnosticSeverity.Error);
      d.source = 'CadQuery';
      diagnostics.set(uri, [d]);
    }
  });

  // ----------------------------------------------------------------- commands
  const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

  reg('cadqueryViewer.run', async (uri) => {
    const doc = await resolveTarget(uri);
    if (!doc) {
      vscode.window.showInformationMessage('Open a CadQuery (Python) or STEP file to run it.');
      return;
    }
    await (doc instanceof vscode.Uri ? runStep(doc) : runDocument(doc));
  });
  reg('cadqueryViewer.viewStep', async (uri) => {
    if (!(uri instanceof vscode.Uri)) {
      const ed = vscode.window.activeTextEditor;
      if (ed && isStepUri(ed.document.uri)) {
        uri = ed.document.uri;
      } else {
        const picked = await vscode.window.showOpenDialog({
          title: 'View STEP file in the CadQuery Viewer',
          openLabel: 'View',
          canSelectMany: false,
          filters: { 'STEP files': ['step', 'stp', 'STEP', 'STP'] },
        });
        if (!picked || !picked.length) return;
        uri = picked[0];
      }
    }
    await runStep(uri);
  });
  reg('cadqueryViewer.stop', () => session.stopRun());
  reg('cadqueryViewer.enableRunOnSave', () => setRunOnSave(true));
  reg('cadqueryViewer.disableRunOnSave', () => setRunOnSave(false));
  reg('cadqueryViewer.toggleRunOnSave', () => setRunOnSave(!cfg().get('runOnSave')));
  reg('cadqueryViewer.selectInterpreter', async () => {
    const before = session.python;
    const py = await interpreters.select();
    await updateInterpreterLabel();
    if (py && session.alive && py !== before) {
      session.stopSession();
      if (lastRun) vscode.commands.executeCommand('cadqueryViewer.run', lastRun);
    }
  });
  reg('cadqueryViewer.openViewer', () => {
    viewer.show(false);
    updateStatusBar();
  });
  reg('cadqueryViewer.showConsole', async () => {
    try {
      await session.ensure();
      session.showConsole(false);
    } catch (e) {
      vscode.window.showErrorMessage(e.message);
    }
  });
  reg('cadqueryViewer.restartSession', async () => {
    try {
      await session.restart();
      if (lastRun) vscode.commands.executeCommand('cadqueryViewer.run', lastRun);
    } catch (e) {
      vscode.window.showErrorMessage(e.message);
    }
  });

  // ------------------------------------------------------------------- events
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor((ed) => {
      if (ed && isRunnable(ed.document)) target = ed.document.uri;
      updateStatusBar();
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (!cfg().get('runOnSave') || !isPython(doc)) return;
      if (lastRun && isStepUri(lastRun)) {
        // Viewing a STEP file: only Python files that look like CadQuery programs take over.
        if (looksLikeCadQuery(doc)) runDocument(doc);
        return;
      }
      if (lastRun && doc.uri.toString() !== lastRun.toString()) {
        // A helper module next to the program changed: re-run the program.
        if (path.dirname(doc.uri.fsPath) === path.dirname(lastRun.fsPath)) {
          vscode.workspace.openTextDocument(lastRun).then(runDocument);
          return;
        }
        if (!looksLikeCadQuery(doc)) return;
      } else if (!lastRun && !looksLikeCadQuery(doc)) {
        return;
      }
      runDocument(doc);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('cadqueryViewer.runOnSave')) updateStatusBar();
      if (['slicer', 'cam', 'exportDirectory'].some((k) => e.affectsConfiguration(`cadqueryViewer.${k}`))) {
        viewer.setState({ tools: tools.toolSettings() });
      }
    }),
    interpreters.onDidChange(async () => {
      await updateInterpreterLabel();
      if (session.alive && (await interpreters.getPythonPath()) !== session.python) {
        session.stopSession();
      }
    })
  );

  reg('cadqueryViewer.selectSlicer', () => tools.browseTool('slicer'));
  reg('cadqueryViewer.selectCam', () => tools.browseTool('cam'));

  viewer.setState({ tools: tools.toolSettings(), platform: process.platform });
  const stepWatcher = vscode.workspace.createFileSystemWatcher('**/*.{step,stp,STEP,STP,Step,Stp}');
  let stepTimer;
  const onStepChanged = (uri) => {
    if (!cfg().get('runOnSave') || !lastRun || uri.toString() !== lastRun.toString()) return;
    clearTimeout(stepTimer); // exporters often write the file in several steps
    stepTimer = setTimeout(() => runStep(uri), 700);
  };
  context.subscriptions.push(stepWatcher, stepWatcher.onDidChange(onStepChanged), stepWatcher.onDidCreate(onStepChanged));

  updateStatusBar();
  updateInterpreterLabel();
}

function isPython(doc) {
  return doc && doc.languageId === 'python';
}

function isStepUri(uri) {
  return !!uri && /\.(step|stp)$/i.test(uri.path);
}

/** A document the Run command can show: a Python program or a STEP file. */
function isRunnable(doc) {
  return !!doc && (isPython(doc) || isStepUri(doc.uri));
}

/** The program run to show a STEP file; its variable stays available in the console. */
function stepProgram(file) {
  let v = path.basename(file).replace(/\.[^.]*$/, '').replace(/\W+/g, '_').replace(/^_+|_+$/g, '');
  if (!/^[A-Za-z]\w*$/.test(v) || PY_KEYWORDS.has(v) || /^(cq|load_step|show_object|debug|log|refresh)$/.test(v)) v = 'model';
  return [
    `# STEP file shown by CadQuery Viewer: ${path.basename(file)}`,
    'import cadquery as cq',
    `${v} = load_step(${JSON.stringify(file)})`,
    `show_object(${v}, name=${JSON.stringify(path.basename(file))})`,
    '',
  ].join('\n');
}

const PY_KEYWORDS = new Set(
  'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield'.split(' ')
);

function looksLikeCadQuery(doc) {
  return /\bcadquery\b|\bshow_object\s*\(/.test(doc.getText());
}

function envName(info) {
  if (!info.prefix) return '';
  const base = path.basename(info.prefix);
  return base && !/^(usr|local|python\d*|Python\d*)$/i.test(base) ? ` (${base})` : '';
}

function workspaceRoot() {
  const f = vscode.workspace.workspaceFolders;
  return f && f.length ? f[0].uri.fsPath : undefined;
}

async function revealLine(file, line) {
  if (!file || isStepUri(vscode.Uri.file(file))) return; // generated loader: nothing to show
  try {
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const ed = await vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
    if (line) {
      const pos = new vscode.Position(Math.max(0, line - 1), 0);
      ed.selection = new vscode.Selection(pos, pos);
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  } catch {
    /* ignore */
  }
}

function deactivate() {}

module.exports = { activate, deactivate };
