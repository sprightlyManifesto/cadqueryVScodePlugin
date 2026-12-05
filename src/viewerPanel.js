'use strict';
// The webview panel hosting the three.js viewer.

const vscode = require('vscode');
const crypto = require('crypto');

const VIEW_TYPE = 'cadqueryViewer';

class ViewerPanel {
  /**
   * @param {vscode.ExtensionContext} context
   * @param {(msg: any, panel: ViewerPanel) => void} onMessage  messages from the webview
   */
  constructor(context, onMessage) {
    this.context = context;
    this.onMessage = onMessage;
    this.panel = undefined;
    this.lastScene = undefined;
    this.lastState = {};
    context.subscriptions.push(
      vscode.window.registerWebviewPanelSerializer(VIEW_TYPE, {
        deserializeWebviewPanel: async (panel) => this._attach(panel),
      })
    );
  }

  get title() {
    const pkg = (this.context.extension && this.context.extension.packageJSON) || {};
    return pkg.version ? `CadQuery Viewer v${pkg.version}` : 'CadQuery Viewer';
  }

  get visible() {
    return !!this.panel;
  }

  show(preserveFocus = true) {
    if (this.panel) {
      if (!this.panel.visible) this.panel.reveal(undefined, preserveFocus);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      this.title,
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus },
      this._options()
    );
    this._attach(panel);
  }

  _options() {
    return {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media')],
    };
  }

  _attach(panel) {
    this.panel = panel;
    panel.title = this.title; // also refreshes panels restored after an upgrade
    panel.webview.options = this._options();
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'icon.svg');
    panel.webview.html = this._html(panel.webview);
    panel.onDidDispose(() => {
      if (this.panel === panel) this.panel = undefined;
    });
    panel.webview.onDidReceiveMessage((msg) => {
      if (msg && msg.type === 'ready') {
        this.post(Object.assign({ type: 'state' }, this.lastState));
        if (this.lastScene) this.post(this.lastScene);
      }
      // Don't let a failed request vanish silently (unhandled rejection).
      Promise.resolve()
        .then(() => this.onMessage(msg, this))
        .catch((e) => vscode.window.showErrorMessage(`CadQuery Viewer: ${(e && e.message) || e}`));
    });
  }

  post(msg) {
    if (this.panel) this.panel.webview.postMessage(msg);
  }

  setScene(scene) {
    this.lastScene = Object.assign({}, scene, { type: 'scene' });
    this.post(this.lastScene);
  }

  /** Toolbar state: runOnSave, interpreter label, running, ... (merged). */
  setState(partial) {
    Object.assign(this.lastState, partial);
    this.post(Object.assign({ type: 'state' }, partial));
  }

  _html(webview) {
    const media = (...p) => webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', ...p));
    const nonce = crypto.randomBytes(16).toString('base64');
    const csp = [
      "default-src 'none'",
      `img-src ${webview.cspSource} data: blob:`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
      `font-src ${webview.cspSource}`,
    ].join('; ');
    const importMap = {
      imports: {
        three: String(media('vendor', 'three', 'three.module.js')),
        'three/addons/': String(media('vendor', 'three')) + '/',
      },
    };
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('viewer.css')}">
<title>CadQuery Viewer</title>
<script type="importmap" nonce="${nonce}">${JSON.stringify(importMap)}</script>
</head>
<body>
<div id="app">
  <nav id="tabs" role="tablist">
    <button role="tab" class="tab active" data-tab="view" aria-selected="true">3D View</button>
    <button role="tab" class="tab" data-tab="settings" aria-selected="false">Settings</button>
  </nav>
  <header id="toolbar">
    <button id="btn-run" class="primary" title="Run the program (Ctrl+Alt+Enter)"><span class="ico">▶</span> Run</button>
    <button id="btn-stop" title="Interrupt the running program" hidden><span class="ico">■</span> Stop</button>
    <label class="toggle" title="Re-run the program every time it is saved"><input type="checkbox" id="chk-runonsave"> Run on save</label>
    <span class="sep"></span>
    <button id="btn-interp" class="link" title="Select the Python interpreter"><span id="interp-label">Python: …</span></button>
    <button id="btn-console" class="link" title="Show the interactive Python console">Console</button>
    <span class="spacer"></span>
    <span id="status" class="status"></span>
    <span class="sep"></span>
    <div class="group" role="group" aria-label="Views">
      <button data-view="iso" title="Isometric view">Iso</button>
      <button data-view="top" title="Top (+Z)">Top</button>
      <button data-view="front" title="Front (-Y)">Front</button>
      <button data-view="right" title="Right (+X)">Right</button>
      <button id="btn-fit" title="Zoom to fit visible objects (F)">Fit</button>
    </div>
    <label class="toggle" title="Show edges"><input type="checkbox" id="chk-edges" checked> Edges</label>
    <label class="toggle" title="Show axes at the origin"><input type="checkbox" id="chk-axes"> Axes</label>
  </header>
  <div id="main">
    <aside id="sidebar">
      <div class="side-head">
        <span class="title">Objects</span>
        <select id="sel-sort" title="Sort order">
          <option value="visible">Visible first</option>
          <option value="program">Program order</option>
        </select>
      </div>
      <div class="side-actions">
        <button id="btn-showall" class="link">Show all</button>
        <button id="btn-hideall" class="link">Hide all</button>
        <button id="btn-reset" class="link" title="Back to the visibility given by show_object()">Reset</button>
      </div>
      <ul id="tree" class="tree" role="tree"></ul>
      <div id="empty" class="empty">Run a CadQuery program, or open a STEP file, to see its objects here.</div>
    </aside>
    <div id="resizer" title="Drag to resize"></div>
    <section id="viewport">
      <div id="error" class="error" hidden>
        <div class="error-head"><strong id="error-title"></strong><button id="error-close" class="link" title="Dismiss">✕</button></div>
        <pre id="error-trace"></pre>
      </div>
      <div id="tooltip" class="tooltip" hidden></div>
      <div id="hint" class="hint">Hover faces, edges and vertices for details · click to pin · right-click for visibility</div>
    </section>
  </div>
  <section id="settings" class="settings" role="tabpanel" hidden>
    <h2>External programs</h2>
    <p class="muted">Right-click a part in the object list and choose <b>Open in Slicer</b> or <b>Open in CAM</b>. The part is exported and the file is passed to the program below.</p>
    <div class="card" data-tool="slicer">
      <h3>Slicer</h3>
      <label class="field"><span>Executable</span>
        <div class="path-row"><input type="text" class="tool-path" spellcheck="false" placeholder="e.g. /usr/bin/prusa-slicer"><button class="tool-browse">Browse…</button></div>
      </label>
      <div class="tool-status"></div>
      <label class="field inline"><span>Export format</span>
        <select class="tool-format"><option value="stl">STL</option><option value="3mf">3MF</option><option value="step">STEP</option></select>
      </label>
    </div>
    <div class="card" data-tool="cam">
      <h3>CAM</h3>
      <label class="field"><span>Executable</span>
        <div class="path-row"><input type="text" class="tool-path" spellcheck="false" placeholder="e.g. /usr/bin/freecad"><button class="tool-browse">Browse…</button></div>
      </label>
      <div class="tool-status"></div>
      <label class="field inline"><span>Export format</span>
        <select class="tool-format"><option value="step">STEP</option><option value="stl">STL</option><option value="3mf">3MF</option></select>
      </label>
    </div>
    <div class="card">
      <h3>Export folder</h3>
      <label class="field"><span>Folder for exported parts</span>
        <input type="text" id="export-dir" spellcheck="false">
      </label>
    </div>
    <p class="muted">Saved in your VS Code user settings (<code>cadqueryViewer.slicer.*</code>, <code>cadqueryViewer.cam.*</code>, <code>cadqueryViewer.exportDirectory</code>).</p>
  </section>
  <div id="menu" class="menu" hidden></div>
</div>
<script type="module" nonce="${nonce}" src="${media('viewer.js')}"></script>
</body>
</html>`;
  }
}

module.exports = { ViewerPanel, VIEW_TYPE };
