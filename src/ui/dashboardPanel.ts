import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { AnalysisController } from './controller';
import { GraphPanel } from './graphPanel';
import { DashboardHostMessage, DashboardWebviewMessage } from './protocol';

export class DashboardPanel implements vscode.Disposable {
  private static current: DashboardPanel | undefined;

  static show(
    context: vscode.ExtensionContext,
    controller: AnalysisController,
    output: vscode.OutputChannel,
    tab?: string
  ): DashboardPanel {
    if (DashboardPanel.current) {
      DashboardPanel.current.panel.reveal(vscode.ViewColumn.Active, true);
      if (tab) DashboardPanel.current.post({ type: 'tab', tab });
      return DashboardPanel.current;
    }
    DashboardPanel.current = new DashboardPanel(context, controller, output, tab);
    return DashboardPanel.current;
  }

  private readonly panel: vscode.WebviewPanel;
  private readonly disposables: vscode.Disposable[] = [];
  private ready = false;
  private pendingTab: string | undefined;
  private loading = false;

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly controller: AnalysisController,
    private readonly output: vscode.OutputChannel,
    tab?: string
  ) {
    this.pendingTab = tab;
    this.panel = vscode.window.createWebviewPanel(
      'impactscope.dashboard',
      'ImpactScope Dashboard',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
      }
    );
    this.panel.webview.html = this.html(this.panel.webview);
    this.disposables.push(
      this.panel.webview.onDidReceiveMessage(message => this.handleMessage(message as DashboardWebviewMessage)),
      this.panel.onDidDispose(() => this.dispose()),
      this.controller.onDidUpdate(message => {
        if (message.type === 'analysis' && this.ready) void this.refresh(true);
      }),
      vscode.window.onDidChangeActiveColorTheme(() => this.post({ type: 'theme', theme: this.controller.theme }))
    );
  }

  private post(message: DashboardHostMessage): void {
    if (!this.ready) return;
    void this.panel.webview.postMessage(message);
  }

  private async refresh(force = false): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.post({ type: 'state', state: 'loading', message: 'Computing metrics, recommendations, and coding patterns…' });
    try {
      const payload = await this.controller.buildDashboardPayload(force);
      this.post({ type: 'dashboard', data: payload });
      this.post({ type: 'state', state: 'idle' });
      if (this.pendingTab) {
        this.post({ type: 'tab', tab: this.pendingTab });
        this.pendingTab = undefined;
      }
    } catch (error) {
      const message = await this.controller.describeError(error);
      this.output.appendLine(`[dashboard] ${message}`);
      this.post({ type: 'state', state: 'error', message });
    } finally {
      this.loading = false;
    }
  }

  private async handleMessage(message: DashboardWebviewMessage): Promise<void> {
    switch (message.type) {
      case 'ready':
        this.ready = true;
        this.post({ type: 'theme', theme: this.controller.theme });
        if (this.pendingTab) {
          this.post({ type: 'tab', tab: this.pendingTab });
          this.pendingTab = undefined;
        }
        await this.refresh();
        return;
      case 'refresh':
        await this.refresh(message.force === true);
        return;
      case 'openGraph':
        GraphPanel.show(this.context, this.controller, this.output);
        return;
      case 'showOutput':
        this.output.show(true);
        return;
      case 'configureAi':
        await vscode.commands.executeCommand('impactscope.configureAi');
        await this.refresh();
        return;
      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'impactscope');
        return;
      case 'feedback':
        await this.runSafely(async () => {
          await this.controller.recordProfileFeedback(message.patternId, message.value, message.verdict);
          await this.refresh();
        });
        return;
      case 'openSource':
        await this.runSafely(() => this.controller.openSourceAt(message.filePath, message.line));
        return;
      case 'applyOptimization':
        await this.runSafely(async () => {
          const applied = await this.controller.applyOptimization(message.findingId);
          this.post({
            type: 'notice',
            level: 'info',
            message: applied ? 'Optimization applied and file saved. Re-run analysis for refreshed findings.' : 'Optimization was not applied.'
          });
          if (applied) await this.refresh(true);
        });
        return;
      case 'askAi':
        await this.runSafely(async () => {
          this.post({ type: 'state', state: 'loading', message: 'Contacting the configured AI provider…' });
          try {
            const result = await this.controller.askAi(message.question, message.nodeId, message.consent);
            this.post({ type: 'aiResult', result });
          } finally {
            this.post({ type: 'state', state: 'idle' });
          }
        });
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
      this.output.appendLine(`[dashboard] ${message}`);
      this.post({ type: 'notice', level: 'error', message });
    }
  }

  private html(webview: vscode.Webview): string {
    const nonce = randomBytes(16).toString('hex');
    const asset = (file: string): string =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.context.extensionUri, 'media', file)).toString();
    const templatePath = vscode.Uri.joinPath(this.context.extensionUri, 'media', 'dashboard.html').fsPath;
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
      '{{styles}}': asset('dashboard.css'),
      '{{main}}': asset('dashboard.js')
    };
    return template.replace(/\{\{(\w+)\}\}/g, (token: string) => replacements[token] ?? token);
  }

  dispose(): void {
    if (DashboardPanel.current === this) DashboardPanel.current = undefined;
    for (const disposable of this.disposables) disposable.dispose();
    this.panel.dispose();
  }
}
