import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { AnalysisController } from './controller';
import { HostMessage, WebviewMessage } from './protocol';

interface ShowOptions {
  focusNodeId?: string;
}

export class GraphPanel implements vscode.Disposable {
  private static current: GraphPanel | undefined;

  static show(
    context: vscode.ExtensionContext,
    controller: AnalysisController,
    output: vscode.OutputChannel,
    options: ShowOptions = {}
  ): GraphPanel {
    if (GraphPanel.current) {
      GraphPanel.current.panel.reveal(vscode.ViewColumn.Active, true);
      if (options.focusNodeId) GraphPanel.current.post({ type: 'focus', nodeId: options.focusNodeId });
      return GraphPanel.current;
    }
    GraphPanel.current = new GraphPanel(context, controller, output);
    if (options.focusNodeId) GraphPanel.current.pendingFocus = options.focusNodeId;
    return GraphPanel.current;
  }

  static postToCurrent(message: HostMessage): void {
    GraphPanel.current?.post(message);
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private pendingFocus: string | undefined;
  private ready = false;

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly controller: AnalysisController,
    private readonly output: vscode.OutputChannel
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'impactscope.graph',
      'ImpactScope',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
      }
    );
    this.panel.webview.html = this.html(this.panel.webview);
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage(message => this.handleMessage(message as WebviewMessage)),
      this.panel.onDidDispose(() => this.dispose()),
      this.controller.onDidUpdate(message => this.post(message)),
      vscode.window.onDidChangeActiveColorTheme(() =>
        this.post({ type: 'theme', theme: this.controller.theme })
      )
    );
  }

  post(message: HostMessage): void {
    if (!this.ready && message.type !== 'state') return;
    void this.panel.webview.postMessage(message);
  }

  private postInitialState(): void {
    this.ready = true;
    this.post({ type: 'theme', theme: this.controller.theme });
    const result = this.controller.getResult();
    if (result) {
      this.post(this.controller.analysisMessage(result));
      if (this.pendingFocus) {
        this.post({ type: 'focus', nodeId: this.pendingFocus });
        this.pendingFocus = undefined;
      }
    } else {
      this.post({ type: 'state', state: 'idle' });
    }
  }

  private async handleMessage(message: WebviewMessage): Promise<void> {
    switch (message.type) {
      case 'ready':
        this.postInitialState();
        return;
      case 'refresh':
        await this.runSafely(() => this.controller.refresh());
        return;
      case 'select': {
        const details = this.controller.nodeDetails(message.id);
        this.post({ type: 'details', ...details });
        return;
      }
      case 'openSource':
        await this.runSafely(() => this.controller.openSource(message.id));
        return;
      case 'impact':
        await this.runSafely(async () => {
          const result = await this.controller.impact(message.id);
          this.post({ type: 'impact', result });
        });
        return;
      case 'slice':
        await this.runSafely(async () => {
          const result = await this.controller.slice(message.id, message.direction);
          this.post({ type: 'slice', result });
        });
        return;
      case 'traverse':
        await this.runSafely(async () => {
          const result = await this.controller.traverse(message.id, message.direction);
          this.post({
            type: 'traversal',
            start: result.start,
            direction: message.direction,
            label: message.direction === 'outgoing' ? 'Dependencies' : 'Dependents',
            steps: result.steps,
            truncated: result.truncated
          });
        });
        return;
      case 'findPath':
        await this.runSafely(async () => {
          const result = await this.controller.findPaths(message.sourceId, message.targetId);
          this.post({
            type: 'path',
            source: result.source,
            target: result.target,
            paths: result.paths,
            truncated: result.truncated
          });
        });
        return;
      case 'showOutput':
        this.output.show(true);
        return;
      case 'cancelAnalysis':
        this.controller.cancel();
        return;
      default:
        return;
    }
  }

  private async runSafely(action: () => Promise<unknown>): Promise<void> {
    try {
      await action();
    } catch (error) {
      const message = await this.controller.describeError(error);
      this.output.appendLine(`[ui] ${message}`);
      this.post({ type: 'notice', level: 'error', message });
    }
  }

  runExternalAction(action: 'impact' | 'dependencies' | 'dependents' | 'forwardSlice' | 'backwardSlice', nodeId: string): void {
    if (action === 'impact') {
      void this.handleMessage({ type: 'impact', id: nodeId });
    } else if (action === 'dependencies' || action === 'dependents') {
      void this.handleMessage({
        type: 'traverse',
        id: nodeId,
        direction: action === 'dependencies' ? 'outgoing' : 'incoming'
      });
    } else {
      void this.handleMessage({
        type: 'slice',
        id: nodeId,
        direction: action === 'forwardSlice' ? 'forward' : 'backward'
      });
    }
    this.post({ type: 'focus', nodeId });
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('hex');
    const asset = (file: string): string =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', file)).toString();
    const templatePath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'index.html').fsPath;
    const template = fs.readFileSync(templatePath, 'utf8');
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `script-src 'nonce-${nonce}' ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`
    ].join('; ');
    const replacements: Record<string, string> = {
      '{{csp}}': csp,
      '{{nonce}}': nonce,
      '{{styles}}': asset('main.css'),
      '{{cytoscape}}': asset('vendor/cytoscape.min.js'),
      '{{main}}': asset('main.js')
    };
    return template.replace(/\{\{(\w+)\}\}/g, (token: string) => replacements[token] ?? token);
  }

  dispose(): void {
    if (GraphPanel.current === this) GraphPanel.current = undefined;
    for (const disposable of this.disposables) disposable.dispose();
    this.panel.dispose();
  }
}
