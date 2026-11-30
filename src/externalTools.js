'use strict';
// "Open in Slicer" / "Open in CAM": export a part from the live session and
// hand the file to an external program chosen by the user.

const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TOOLS = {
  slicer: { label: 'slicer', title: 'Slicer', defaultFormat: 'stl' },
  cam: { label: 'CAM program', title: 'CAM', defaultFormat: 'step' },
};
const FORMATS = ['stl', '3mf', 'step'];

const cfg = () => vscode.workspace.getConfiguration('cadqueryViewer');

/** Current external-tool settings, as shown in the viewer's Settings tab. */
function toolSettings() {
  const c = cfg();
  const out = { exportDirectory: c.get('exportDirectory') || '', defaultExportDirectory: defaultExportDir() };
  for (const id of Object.keys(TOOLS)) {
    out[id] = {
      path: c.get(`${id}.path`) || '',
      format: c.get(`${id}.format`) || TOOLS[id].defaultFormat,
    };
    out[id].exists = !!out[id].path && fs.existsSync(out[id].path);
  }
  return out;
}

function defaultExportDir() {
  return path.join(os.tmpdir(), 'cadquery-viewer');
}

/** Save one setting. Returns false (after telling the user) when VS Code refuses the write. */
async function setToolSetting(key, value) {
  const allowed = ['slicer.path', 'slicer.format', 'cam.path', 'cam.format', 'exportDirectory'];
  if (!allowed.includes(key)) return false;
  if (key.endsWith('.format') && !FORMATS.includes(value)) return false;
  try {
    await cfg().update(key, value ? String(value).trim() : undefined, vscode.ConfigurationTarget.Global);
    return true;
  } catch (e) {
    // Typically "not a registered configuration": the extension was updated but the
    // window still has the old settings schema until it is reloaded.
    const stale = /not a registered configuration/i.test(e.message);
    const msg = stale
      ? `Could not save cadqueryViewer.${key}: VS Code needs a window reload to finish updating CadQuery Viewer.`
      : `Could not save cadqueryViewer.${key}: ${e.message}`;
    vscode.window.showErrorMessage(msg, ...(stale ? ['Reload Window'] : [])).then((c) => {
      if (c) vscode.commands.executeCommand('workbench.action.reloadWindow');
    });
    return false;
  }
}

/** Ask the user for the slicer / CAM executable and store it. Returns the path or undefined. */
async function browseTool(id) {
  const tool = TOOLS[id];
  if (!tool) return undefined;
  const current = cfg().get(`${id}.path`);
  const filters = process.platform === 'win32' ? { Programs: ['exe', 'bat', 'cmd'], 'All files': ['*'] } : undefined;
  const picked = await vscode.window.showOpenDialog({
    title: `Select the ${tool.label} executable`,
    openLabel: `Use as ${tool.title}`,
    canSelectFiles: true,
    // macOS: .app bundles are folders.
    canSelectFolders: process.platform === 'darwin',
    canSelectMany: false,
    defaultUri: current ? vscode.Uri.file(path.dirname(current)) : undefined,
    filters,
  });
  if (!picked || !picked.length) return undefined;
  const p = picked[0].fsPath;
  await setToolSetting(`${id}.path`, p); // even if saving fails, use it this time
  return p;
}

/** The configured executable, prompting for one when none is set (or it vanished). */
async function resolveExecutable(id) {
  const tool = TOOLS[id];
  const p = cfg().get(`${id}.path`);
  if (p && fs.existsSync(p)) return p;
  const msg = p
    ? `The ${tool.label} "${p}" was not found. Choose the ${tool.label} executable to open parts in.`
    : `No ${tool.label} executable is set. Choose the program to open parts in.`;
  const choice = await vscode.window.showWarningMessage(msg, { modal: true }, 'Browse…');
  if (choice !== 'Browse…') return undefined;
  return browseTool(id);
}

function safeName(name) {
  return String(name || 'part').replace(/[^\w.\- ]+/g, '_').replace(/\s+/g, '_').slice(0, 80) || 'part';
}

/** Start `exe` with `file` and don't wait for it. Resolves once spawned, rejects if it can't start. */
function launch(exe, file) {
  let cmd = exe;
  let args = [file];
  if (process.platform === 'darwin' && /\.app\/?$/i.test(exe)) {
    cmd = 'open';
    args = ['-a', exe, file];
  }
  const shell = process.platform === 'win32' && /\.(bat|cmd)$/i.test(exe);
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = cp.spawn(cmd, args, { detached: true, stdio: 'ignore', cwd: path.dirname(file), shell });
    } catch (e) {
      return reject(e);
    }
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * Export node `objId` from the session and open it in the slicer or CAM program.
 * @param {'slicer'|'cam'} id
 */
async function openInTool(id, session, out, objId, name) {
  const tool = TOOLS[id];
  if (!tool) return;
  if (!session.alive) {
    vscode.window.showErrorMessage('The Python session is not running - run the program again first.');
    return;
  }
  const exe = await resolveExecutable(id);
  if (!exe) return;
  const format = cfg().get(`${id}.format`) || tool.defaultFormat;
  const dir = cfg().get('exportDirectory') || defaultExportDir();
  const file = path.join(dir, `${safeName(name)}.${format}`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Exporting “${name}” to ${format.toUpperCase()}…` },
      () => session.exportNode(objId, file, format)
    );
  } catch (e) {
    vscode.window.showErrorMessage(`Could not export “${name}”: ${e.message}`);
    return;
  }
  out.appendLine(`Opening ${file} in ${exe}`);
  try {
    await launch(exe, file);
    vscode.window.setStatusBarMessage(`$(link-external) Opened “${name}” in ${path.basename(exe)}`, 4000);
  } catch (e) {
    const choice = await vscode.window.showErrorMessage(`Could not start ${exe}: ${e.message}`, 'Choose Another…');
    if (choice) {
      const again = await browseTool(id);
      if (again) await launch(again, file).catch((err) => vscode.window.showErrorMessage(`Could not start ${again}: ${err.message}`));
    }
  }
}

module.exports = { TOOLS, FORMATS, toolSettings, setToolSetting, browseTool, openInTool };
