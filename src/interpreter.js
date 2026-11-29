'use strict';
// Python interpreter discovery and selection.

const vscode = require('vscode');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const IS_WIN = process.platform === 'win32';
const PROBE = [
  'import sys, json',
  'try:',
  '    import importlib.metadata as m; v = m.version("cadquery")',
  'except Exception:',
  '    v = None',
  'print(json.dumps({"version": sys.version.split()[0], "cadquery": v, "executable": sys.executable, "prefix": sys.prefix}))',
].join('\n');

class InterpreterManager {
  constructor(context, out) {
    this.out = out;
    this._probeCache = new Map();
    this._onDidChange = new vscode.EventEmitter();
    /** Fires when the interpreter that should be used may have changed. */
    this.onDidChange = this._onDidChange.event;
    context.subscriptions.push(
      this._onDidChange,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('cadqueryViewer.pythonPath')) this._onDidChange.fire();
      })
    );
    this._hookPythonExtension(context);
  }

  async _pythonApi() {
    const ext = vscode.extensions.getExtension('ms-python.python');
    if (!ext) return undefined;
    try {
      return ext.isActive ? ext.exports : await ext.activate();
    } catch {
      return undefined;
    }
  }

  async _hookPythonExtension(context) {
    const api = await this._pythonApi();
    const ev = api && api.environments && api.environments.onDidChangeActiveEnvironmentPath;
    if (ev) {
      context.subscriptions.push(
        ev(() => {
          if (!this._configuredPath()) this._onDidChange.fire();
        })
      );
    }
  }

  _resource() {
    const ed = vscode.window.activeTextEditor;
    if (ed) return ed.document.uri;
    const f = vscode.workspace.workspaceFolders;
    return f && f.length ? f[0].uri : undefined;
  }

  _configuredPath() {
    const res = this._resource();
    let p = vscode.workspace.getConfiguration('cadqueryViewer', res).get('pythonPath') || '';
    if (!p) return '';
    const folder = (res && vscode.workspace.getWorkspaceFolder(res)) || (vscode.workspace.workspaceFolders || [])[0];
    if (folder) p = p.replace(/\$\{workspaceFolder\}/g, folder.uri.fsPath);
    p = p.replace(/^~(?=$|[\\/])/, os.homedir());
    return p;
  }

  /** The interpreter to use: explicit setting > Python extension > python3/python on PATH. */
  async getPythonPath() {
    const configured = this._configuredPath();
    if (configured) return configured;
    const api = await this._pythonApi();
    const res = this._resource();
    if (api) {
      try {
        const envs = api.environments;
        if (envs && envs.getActiveEnvironmentPath) {
          const active = envs.getActiveEnvironmentPath(res);
          const resolved = envs.resolveEnvironment ? await envs.resolveEnvironment(active) : undefined;
          const exe = resolved && resolved.executable && resolved.executable.uri;
          if (exe) return exe.fsPath;
          if (active && active.path) return active.path;
        }
      } catch (e) {
        this.out.appendLine(`Python extension environments API failed: ${e}`);
      }
      try {
        const details = api.settings && api.settings.getExecutionDetails && api.settings.getExecutionDetails(res);
        if (details && details.execCommand && details.execCommand[0]) return details.execCommand[0];
      } catch {
        /* ignore */
      }
    }
    return IS_WIN ? 'python' : 'python3';
  }

  /** Run a tiny probe script: { version, cadquery, executable } or { error }. */
  probe(py, force) {
    if (!force && this._probeCache.has(py)) return this._probeCache.get(py);
    const p = new Promise((resolve) => {
      cp.execFile(py, ['-c', PROBE], { timeout: 20000, windowsHide: true }, (err, stdout) => {
        if (err) return resolve({ error: err.message.split('\n')[0] });
        try {
          resolve(JSON.parse(String(stdout).trim().split('\n').pop()));
        } catch {
          resolve({ error: 'unexpected output' });
        }
      });
    });
    this._probeCache.set(py, p);
    return p;
  }

  async _candidates() {
    const found = new Map(); // path -> label hint
    const add = (p, hint) => {
      if (!p) return;
      const key = path.normalize(p);
      if (!found.has(key) && isFile(key)) found.set(key, hint || '');
    };

    const api = await this._pythonApi();
    try {
      const known = (api && api.environments && api.environments.known) || [];
      for (const env of known) {
        const exe = (env.executable && env.executable.uri && env.executable.uri.fsPath) || env.path;
        const name = env.environment && env.environment.name;
        add(exe, name ? `${name}` : 'Python extension');
      }
    } catch {
      /* ignore */
    }

    const venvExe = (dir) => (IS_WIN ? path.join(dir, 'Scripts', 'python.exe') : path.join(dir, 'bin', 'python'));

    for (const folder of vscode.workspace.workspaceFolders || []) {
      for (const d of safeReaddir(folder.uri.fsPath)) {
        const full = path.join(folder.uri.fsPath, d);
        if (isFile(path.join(full, 'pyvenv.cfg'))) add(venvExe(full), `workspace: ${d}`);
      }
    }

    const home = os.homedir();
    const condaRoots = ['miniconda3', 'miniforge3', 'mambaforge', 'anaconda3', 'micromamba', '.conda', 'opt/conda', 'conda']
      .map((r) => path.join(home, r))
      .concat(IS_WIN ? [] : ['/opt/conda', '/opt/miniconda3', '/opt/miniforge3']);
    for (const root of condaRoots) {
      add(IS_WIN ? path.join(root, 'python.exe') : path.join(root, 'bin', 'python'), `conda: base (${path.basename(root)})`);
      for (const env of safeReaddir(path.join(root, 'envs'))) {
        const dir = path.join(root, 'envs', env);
        add(IS_WIN ? path.join(dir, 'python.exe') : path.join(dir, 'bin', 'python'), `conda: ${env}`);
      }
    }
    for (const v of safeReaddir(path.join(home, '.pyenv', 'versions'))) {
      add(path.join(home, '.pyenv', 'versions', v, 'bin', 'python'), `pyenv: ${v}`);
    }
    for (const v of safeReaddir(path.join(home, '.virtualenvs'))) {
      add(venvExe(path.join(home, '.virtualenvs', v)), `virtualenv: ${v}`);
    }

    const names = IS_WIN ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
    for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      if (!dir || (IS_WIN && /WindowsApps/i.test(dir))) continue;
      for (const n of names) add(path.join(dir, n), 'PATH');
    }
    return found;
  }

  /** Show a quick pick of interpreters; stores the choice in cadqueryViewer.pythonPath. */
  async select() {
    const current = await this.getPythonPath();
    const qp = vscode.window.createQuickPick();
    qp.title = 'Select the Python interpreter for CadQuery';
    qp.placeholder = `Current: ${current}`;
    qp.matchOnDescription = true;
    qp.matchOnDetail = true;
    qp.busy = true;
    qp.show();

    const browse = { label: '$(folder-opened) Enter or browse for an interpreter path…', action: 'browse', alwaysShow: true };
    const useExt = { label: '$(extensions) Use the Python extension\'s interpreter', action: 'clear', alwaysShow: true };
    const fixed = [browse, useExt, { label: 'Discovered', kind: vscode.QuickPickItemKind.Separator }];
    const items = new Map();
    const render = () => {
      const list = [...items.values()].sort((a, b) => (b._cq ? 1 : 0) - (a._cq ? 1 : 0) || a.label.localeCompare(b.label));
      qp.items = fixed.concat(list);
    };

    const candidates = await this._candidates();
    for (const [p, hint] of candidates) {
      items.set(p, { label: `$(loading~spin) ${hint || path.basename(p)}`, description: p, detail: 'checking…', _path: p });
    }
    render();
    let pending = candidates.size;
    if (!pending) qp.busy = false;
    for (const [p, hint] of candidates) {
      this.probe(p).then((info) => {
        const item = items.get(p);
        if (info.error) {
          items.delete(p);
        } else {
          const active = path.normalize(p) === path.normalize(current) ? '$(check) ' : '';
          item.label = `${active}Python ${info.version}${hint ? `  (${hint})` : ''}`;
          item.detail = info.cadquery ? `$(pass-filled) cadquery ${info.cadquery}` : '$(warning) cadquery is not installed';
          item._cq = !!info.cadquery;
        }
        render();
        if (--pending === 0) qp.busy = false;
      });
    }

    const picked = await new Promise((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]));
      qp.onDidHide(() => resolve(undefined));
    });
    qp.dispose();
    if (!picked) return undefined;

    let chosen;
    if (picked.action === 'clear') {
      chosen = '';
    } else if (picked.action === 'browse') {
      const typed = await vscode.window.showInputBox({
        prompt: 'Path to a Python executable (leave empty to browse)',
        value: current,
      });
      if (typed === undefined) return undefined;
      if (typed.trim()) chosen = typed.trim();
      else {
        const uris = await vscode.window.showOpenDialog({
          canSelectMany: false,
          openLabel: 'Use this interpreter',
          filters: IS_WIN ? { Python: ['exe'] } : undefined,
        });
        if (!uris || !uris.length) return undefined;
        chosen = uris[0].fsPath;
      }
    } else {
      chosen = picked._path;
    }

    const target = vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await vscode.workspace.getConfiguration('cadqueryViewer').update('pythonPath', chosen || undefined, target);
    const now = await this.getPythonPath();
    const info = await this.probe(now, true);
    if (info.error) {
      vscode.window.showErrorMessage(`Could not run ${now}: ${info.error}`);
    } else if (!info.cadquery) {
      offerInstall(now, info);
    }
    return now;
  }
}

function offerInstall(py, info) {
  vscode.window
    .showWarningMessage(`CadQuery is not installed in Python ${info.version} (${py}).`, 'Install with pip', 'Select Another Interpreter')
    .then((choice) => {
      if (choice === 'Install with pip') {
        const t = vscode.window.createTerminal({ name: 'Install CadQuery' });
        t.show();
        const q = /\s/.test(py) ? `& "${py}"` : py;
        t.sendText(`${IS_WIN ? q : JSON.stringify(py)} -m pip install cadquery`);
      } else if (choice) {
        vscode.commands.executeCommand('cadqueryViewer.selectInterpreter');
      }
    });
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function safeReaddir(d) {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
}

module.exports = { InterpreterManager, offerInstall };
