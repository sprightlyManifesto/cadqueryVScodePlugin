'use strict';
// A live Python session: an interactive console in a VS Code terminal that is
// connected back to the extension over a localhost socket.

const vscode = require('vscode');
const net = require('net');
const crypto = require('crypto');
const path = require('path');
const { EventEmitter } = require('events');

class Session extends EventEmitter {
  constructor(context, interpreters, out) {
    super();
    this.context = context;
    this.interpreters = interpreters;
    this.out = out;
    this.terminal = undefined;
    this.socket = undefined;
    this.python = undefined;
    this.info = undefined; // { python, executable, cadquery }
    this.running = false;
    this._server = undefined;
    this._port = undefined;
    this._pendingHello = undefined; // { token, resolve, reject }
    this._starting = undefined;
    this._reqId = 1;
    this._requests = new Map();
    this._buffer = '';

    context.subscriptions.push(
      vscode.window.onDidCloseTerminal((t) => {
        if (t === this.terminal) this._onExit('The CadQuery console was closed.');
      }),
      { dispose: () => this.dispose() }
    );
  }

  get alive() {
    return !!(this.terminal && this.socket && !this.socket.destroyed);
  }

  async _listen() {
    if (this._server) return;
    this._server = net.createServer((sock) => this._onConnection(sock));
    await new Promise((resolve, reject) => {
      this._server.once('error', reject);
      this._server.listen(0, '127.0.0.1', () => resolve());
    });
    this._port = this._server.address().port;
  }

  _onConnection(sock) {
    sock.setNoDelay(true);
    let buf = '';
    let authed = false;
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (!authed) {
          const pending = this._pendingHello;
          if (msg.type !== 'hello' || !pending || msg.token !== pending.token) {
            sock.destroy();
            return;
          }
          authed = true;
          this._pendingHello = undefined;
          if (this.socket && this.socket !== sock) this.socket.destroy();
          this.socket = sock;
          this.info = { python: msg.python, executable: msg.executable, pid: msg.pid };
          sock.on('close', () => {
            if (this.socket === sock) this._onExit('The Python session disconnected.');
          });
          pending.resolve();
          this.emit('info', this.info);
          continue;
        }
        this._onMessage(msg);
      }
    };
    sock.on('data', onData);
    sock.on('error', (e) => this.out.appendLine(`socket error: ${e.message}`));
  }

  _onMessage(msg) {
    switch (msg.type) {
      case 'response': {
        const r = this._requests.get(msg.id);
        if (r) {
          this._requests.delete(msg.id);
          msg.ok ? r.resolve(msg.result) : r.reject(new Error(msg.error || 'request failed'));
        }
        break;
      }
      case 'ready':
        this.info = Object.assign({}, this.info, { cadquery: msg.cadquery, cadqueryError: msg.error });
        this.emit('info', this.info);
        this.emit('ready', msg);
        break;
      case 'status':
        this.running = msg.state === 'running';
        this.emit('status', msg);
        break;
      case 'scene':
        this.running = false;
        this.emit('status', { state: 'idle' });
        this.emit('scene', msg);
        break;
      default:
        break;
    }
  }

  _onExit(reason) {
    const wasAlive = !!this.socket || !!this.terminal;
    if (this.socket) this.socket.destroy();
    this.socket = undefined;
    this.terminal = undefined;
    this.running = false;
    if (this._pendingHello) {
      this._pendingHello.reject(new Error(reason));
      this._pendingHello = undefined;
    }
    for (const r of this._requests.values()) r.reject(new Error(reason));
    this._requests.clear();
    if (wasAlive) this.emit('exit', reason);
  }

  /** Start (or restart, if the interpreter changed) the Python session. */
  async ensure() {
    if (this._starting) return this._starting;
    const py = await this.interpreters.getPythonPath();
    if (this.alive && this.python === py) return;
    this._starting = this._start(py).finally(() => (this._starting = undefined));
    return this._starting;
  }

  async _start(py) {
    this.stopSession();
    await this._listen();
    const token = crypto.randomBytes(16).toString('hex');
    const bootstrap = path.join(this.context.extensionPath, 'python', 'cqv_bootstrap.py');
    const folder = (vscode.workspace.workspaceFolders || [])[0];
    this.python = py;
    this.out.appendLine(`Starting CadQuery session: ${py}`);
    const hello = new Promise((resolve, reject) => {
      this._pendingHello = { token, resolve, reject };
    });
    this.terminal = vscode.window.createTerminal({
      name: 'CadQuery',
      shellPath: py,
      shellArgs: ['-i', bootstrap],
      cwd: folder ? folder.uri.fsPath : undefined,
      env: { CQV_PORT: String(this._port), CQV_TOKEN: token, PYTHONIOENCODING: 'utf-8' },
      iconPath: new vscode.ThemeIcon('symbol-misc'),
      isTransient: true,
    });
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out waiting for ${py} to start. See the CadQuery terminal.`)), 45000);
    });
    try {
      await Promise.race([hello, timeout]);
    } catch (e) {
      this.terminal && this.terminal.show();
      this._pendingHello = undefined;
      throw new Error(`Could not start the Python session with "${py}": ${e.message}`);
    } finally {
      clearTimeout(timer);
    }
    this.emit('started', this.info);
  }

  /** Kill the current session (if any). */
  stopSession() {
    const t = this.terminal;
    this._onExit('Session stopped.');
    if (t) t.dispose();
  }

  async restart() {
    this.stopSession();
    await this.ensure();
  }

  showConsole(preserveFocus) {
    if (this.terminal) this.terminal.show(preserveFocus);
  }

  _write(msg) {
    if (!this.alive) throw new Error('The Python session is not running.');
    this.socket.write(JSON.stringify(msg) + '\n');
  }

  request(msg, timeoutMs = 60000) {
    const id = this._reqId++;
    return new Promise((resolve, reject) => {
      try {
        this._write(Object.assign({ id }, msg));
      } catch (e) {
        return reject(e);
      }
      const timer = setTimeout(() => {
        if (this._requests.delete(id)) reject(new Error('request timed out'));
      }, timeoutMs);
      this._requests.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
    });
  }

  /** Execute `code` as file `file` inside the live session. */
  async run(file, code) {
    await this.ensure();
    const cfg = vscode.workspace.getConfiguration('cadqueryViewer');
    if (cfg.get('showConsoleOnRun')) this.showConsole(true);
    await this.request({
      type: 'run',
      file,
      code,
      config: {
        tolerance: cfg.get('tessellation.tolerance'),
        angularTolerance: cfg.get('tessellation.angularTolerance'),
      },
    });
  }

  stopRun() {
    if (this.alive) this._write({ type: 'stop' });
  }

  queryMeshes(objId) {
    return this.request({ type: 'mesh', objId }, 120000);
  }

  queryInfo(objId, kind, index) {
    return this.request({ type: 'info', objId, kind, index }, 30000);
  }

  /** Write object/part `objId` to `file` (stl, 3mf or step). */
  exportNode(objId, file, format) {
    return this.request({ type: 'export', objId, path: file, format }, 300000);
  }

  dispose() {
    this.stopSession();
    if (this._server) this._server.close();
    this._server = undefined;
  }
}

module.exports = { Session };
