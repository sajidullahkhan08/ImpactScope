import * as path from 'node:path';
import * as vscode from 'vscode';
import { AnalysisCancelledError } from './analysis/orchestrator';
import { validateAiBaseUrl } from './ai/validation';
import { AI_SECRET_KEY, AnalysisController } from './ui/controller';
import { DashboardPanel } from './ui/dashboardPanel';
import { GraphPanel } from './ui/graphPanel';

let controller: AnalysisController | undefined;
let output: vscode.OutputChannel | undefined;
let status: vscode.StatusBarItem | undefined;

async function resolveProjectRoot(folderOrFile?: vscode.Uri): Promise<string | undefined> {
  if (folderOrFile) {
    try {
      const stat = await vscode.workspace.fs.stat(folderOrFile);
      if (stat.type & vscode.FileType.Directory) return folderOrFile.fsPath;
      return path.dirname(folderOrFile.fsPath);
    } catch {
      return undefined;
    }
  }
  const editor = vscode.window.activeTextEditor;
  if (editor) {
    const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
    if (folder) return folder.uri.fsPath;
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
}

function requireEditor(): vscode.TextEditor {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    throw new Error('Open a source file and place the cursor on the element to analyze.');
  }
  return editor;
}

async function prepareForEditor(editor: vscode.TextEditor, force: boolean): Promise<vscode.TextEditor> {
  if (!controller) throw new Error('ImpactScope is not activated.');
  const folder = vscode.workspace.getWorkspaceFolder(editor.document.uri);
  const root = folder?.uri.fsPath;
  if (!root) {
    throw new Error('The active file is not inside an open folder or workspace.');
  }
  controller.setProjectRoot(root);
  await controller.analyze(force);
  return editor;
}

function updateStatus(): void {
  if (!status || !controller) return;
  const result = controller.getResult();
  if (result) {
    const suffix = result.partial?.partial ? ' · partial' : '';
    status.text = `$(graph) ImpactScope: ${result.nodes.length} nodes · ${result.filesAnalyzed} files${suffix}`;
    status.tooltip = result.partial?.partial
      ? `Partial graph: ${result.partial.reasons.join(' ')}`
      : 'Open the ImpactScope dependency graph';
  } else {
    status.text = '$(graph) ImpactScope';
    status.tooltip = 'Analyze the current project';
  }
}

function guard<Args extends unknown[]>(action: (...args: Args) => Promise<void>) {
  return async (...args: Args): Promise<void> => {
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showErrorMessage(
        'ImpactScope requires a trusted workspace because it launches a local analysis process.'
      );
      return;
    }
    if (!controller || !output) return;
    try {
      await action(...args);
      updateStatus();
    } catch (error) {
      if (error instanceof AnalysisCancelledError) return;
      if (error instanceof Error && /^(No analyzable element|No analysis is available|Open a folder|Open a source file|The active file|Save or discard)/.test(error.message)) {
        void vscode.window.showWarningMessage(error.message);
        return;
      }
      const message = await controller.describeError(error);
      output.appendLine(`[command] ${message}`);
      void vscode.window.showErrorMessage(message);
    }
  };
}

async function analyzeProject(folderOrFile?: vscode.Uri): Promise<void> {
  if (!controller) return;
  const root = await resolveProjectRoot(folderOrFile);
  if (!root) {
    void vscode.window.showWarningMessage('Open a folder or workspace before analyzing with ImpactScope.');
    return;
  }
  controller.setProjectRoot(root);
  const result = await controller.analyze(true);
  GraphPanel.show(extensionContext!, controller, output!);
  void vscode.window.showInformationMessage(
    `ImpactScope analyzed ${result.filesAnalyzed} file(s): ${result.nodes.length} nodes, ${result.edges.length} edges.`
  );
}

async function analyzeSelection(): Promise<void> {
  if (!controller) return;
  const editor = await prepareForEditor(requireEditor(), false);
  const node = controller.resolveSelection(editor);
  GraphPanel.show(extensionContext!, controller, output!, { focusNodeId: node.id });
}

async function applyAction(
  action: 'impact' | 'dependencies' | 'dependents' | 'forwardSlice' | 'backwardSlice'
): Promise<void> {
  if (!controller) return;
  const editor = await prepareForEditor(requireEditor(), false);
  const node = controller.resolveSelection(editor);
  const panel = GraphPanel.show(extensionContext!, controller, output!, { focusNodeId: node.id });
  panel.runExternalAction(action, node.id);
}

async function refreshAnalysis(): Promise<void> {
  if (!controller) return;
  const editor = vscode.window.activeTextEditor;
  const root = (editor && vscode.workspace.getWorkspaceFolder(editor.document.uri)?.uri.fsPath) ??
    controller.getProjectRoot() ??
    (await resolveProjectRoot());
  if (!root) {
    void vscode.window.showWarningMessage('Open a folder or workspace before refreshing ImpactScope.');
    return;
  }
  controller.setProjectRoot(root);
  await controller.refresh();
  GraphPanel.show(extensionContext!, controller, output!);
}

async function openGraph(): Promise<void> {
  if (!controller) return;
  if (!controller.getResult()) {
    await analyzeProject();
    return;
  }
  GraphPanel.show(extensionContext!, controller, output!);
}

async function ensureAnalyzed(): Promise<boolean> {
  if (!controller) return false;
  const root = await resolveProjectRoot();
  if (controller.getResult() && (!root || controller.getProjectRoot() === root)) return true;
  if (!root) {
    void vscode.window.showWarningMessage('Open a folder or workspace before using the ImpactScope dashboard.');
    return false;
  }
  controller.setProjectRoot(root);
  await controller.analyze(true);
  return true;
}

async function openDashboard(tab?: string): Promise<void> {
  if (!controller || !(await ensureAnalyzed())) return;
  DashboardPanel.show(extensionContext!, controller, output!, tab);
}

const PROFILE_SUBJECTS = [
  { label: 'Function names', value: 'function-name' },
  { label: 'Method names', value: 'method-name' },
  { label: 'Class names', value: 'class-name' },
  { label: 'Interface names', value: 'interface-name' },
  { label: 'Variable names', value: 'variable-name' },
  { label: 'Constant names', value: 'constant-name' },
  { label: 'Parameter names', value: 'parameter-name' }
];

async function analyzeCodingPatterns(refresh: boolean): Promise<void> {
  if (!controller || !(await ensureAnalyzed())) return;
  const profile = await controller.getCodingProfile(refresh);
  const strong = profile.patterns.filter(pattern => pattern.confidence === 'strong').length;
  if (profile.patterns.length === 0) {
    void vscode.window.showWarningMessage(
      `ImpactScope profiled ${profile.symbolsAnalyzed} symbol(s) but no pattern crossed the observation threshold.`
    );
    return;
  }
  void vscode.window.showInformationMessage(
    `ImpactScope measured ${profile.patterns.length} pattern(s) across ${profile.languages.join(', ') || 'no language'} ` +
      `(${strong} strong). Dominant conventions are evidence, not a verdict.`
  );
  DashboardPanel.show(extensionContext!, controller, output!, 'coding');
}

async function generateContextSuggestion(): Promise<void> {
  if (!controller || !(await ensureAnalyzed())) return;
  const profile = await controller.getCodingProfile(false);
  if (profile.patterns.length === 0) {
    void vscode.window.showWarningMessage('No coding profile is available yet. Run "ImpactScope: Analyze Repository Coding Patterns" first.');
    return;
  }
  const subject = await vscode.window.showQuickPick(PROFILE_SUBJECTS, {
    title: 'Context-aware suggestion',
    placeHolder: 'Which kind of identifier should follow the repository conventions?'
  });
  if (!subject) return;
  const intent = await vscode.window.showInputBox({
    title: 'Identifier intent',
    prompt: 'Describe the identifier in plain words, for example "retry count" or "parse config file".',
    ignoreFocusOut: true,
    validateInput: value => value.trim().length === 0 ? 'Enter a short description.' : undefined
  });
  if (!intent) return;
  const formatted = controller.formatConvention(subject.value, intent.trim());
  if (!formatted) {
    void vscode.window.showWarningMessage(
      `No measured ${subject.label.toLowerCase()} pattern in this repository has enough evidence for a suggestion.`
    );
    return;
  }
  void vscode.window.showInformationMessage(
    `Suggested ${subject.label.toLowerCase().replace(/s$/, '')}: ${formatted.convention.recommended} ` +
      `(${formatted.convention.confidence} evidence, ${Math.round(formatted.convention.ratio * 100)}% of observations).`
  );
}

async function viewCodingProfile(): Promise<void> {
  if (!controller || !(await ensureAnalyzed())) return;
  const profile = await controller.getCodingProfile(false);
  if (profile.patterns.length === 0) {
    void vscode.window.showWarningMessage('No measured patterns are available. Run "ImpactScope: Analyze Repository Coding Patterns".');
    return;
  }
  const items: Array<vscode.QuickPickItem & { detailText: string }> = profile.patterns.map(pattern => ({
    label: pattern.subject,
    description: `${pattern.dominant} · ${pattern.confidence}`,
    detail: `${pattern.language} · n=${pattern.sampleCount}`,
    detailText: pattern.explanation
  }));
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Repository coding profile',
    placeHolder: 'Select a measured pattern to inspect its explanation.'
  });
  if (!picked) return;
  void vscode.window.showInformationMessage(`${picked.label}: ${picked.detailText}`);
}

async function findSimilarImplementations(): Promise<void> {
  if (!controller || !(await ensureAnalyzed())) return;
  const editor = vscode.window.activeTextEditor;
  const selected = editor && !editor.selection.isEmpty ? editor.document.getText(editor.selection).trim() : '';
  const name = selected || await vscode.window.showInputBox({
    title: 'Find similar implementations',
    prompt: 'Enter a symbol name to search for near-identical names in the analyzed graph.',
    ignoreFocusOut: true,
    validateInput: value => value.trim().length === 0 ? 'Enter a symbol name.' : undefined
  });
  if (!name) return;
  const matches = controller.findSimilarSymbols(name, 15);
  if (matches.length === 0) {
    void vscode.window.showInformationMessage(`No analyzed element resembles "${name}" closely enough.`);
    return;
  }
  const items = matches.map(node => ({
    label: node.name,
    description: `${node.kind} · ${node.language}`,
    detail: `${node.filePath}:${node.startLine}`,
    node
  }));
  const picked = await vscode.window.showQuickPick(items, {
    title: `Elements similar to "${name}"`,
    placeHolder: 'Name distance only; semantics are not compared.'
  });
  if (!picked) return;
  await controller.openSourceAt(picked.node.filePath, picked.node.startLine);
}

async function scanOptimizations(): Promise<void> {
  if (!controller || !(await ensureAnalyzed())) return;
  const report = await controller.getOptimizations(true);
  if (report.findings.length === 0) {
    void vscode.window.showInformationMessage(
      `No registered rule matched ${report.scannedFiles} scanned file(s). This is not proof that the code is optimal.`
    );
    return;
  }
  void vscode.window.showInformationMessage(
    `ImpactScope found ${report.findings.length} static recommendation(s); ${report.findings.filter(finding => finding.applyable).length} have a safe automatic edit.`
  );
  DashboardPanel.show(extensionContext!, controller, output!, 'optimization');
}

async function configureAiProvider(): Promise<void> {
  if (!controller) return;
  const config = vscode.workspace.getConfiguration('impactscope.ai');
  const choice = await vscode.window.showQuickPick(
    [
      { label: 'OpenAI-compatible endpoint', description: 'Base URL, model, and an API key stored in SecretStorage', value: 'openai-compatible' },
      { label: 'Disable AI', description: 'Keep analysis fully local', value: 'disabled' }
    ],
    { title: 'ImpactScope AI provider', placeHolder: 'AI is optional; static analysis never requires it.' }
  );
  if (!choice) return;
  const target = vscode.ConfigurationTarget.Global;
  if (choice.value === 'disabled') {
    await config.update('provider', 'disabled', target);
    void vscode.window.showInformationMessage('ImpactScope AI is disabled. Analysis remains fully local.');
    return;
  }
  const baseUrl = await vscode.window.showInputBox({
    title: 'AI base URL',
    value: String(config.get('baseUrl', '')),
    prompt: 'Example: https://api.openai.com/v1',
    ignoreFocusOut: true,
    validateInput: value => validateAiBaseUrl(value)
  });
  if (!baseUrl) return;
  const model = await vscode.window.showInputBox({
    title: 'AI model',
    value: String(config.get('model', '')),
    prompt: 'Model identifier understood by the configured endpoint.',
    ignoreFocusOut: true,
    validateInput: value => value.trim().length === 0 ? 'Enter a model identifier.' : undefined
  });
  if (!model) return;
  const apiKey = await vscode.window.showInputBox({
    title: 'AI API key',
    password: true,
    prompt: 'Stored in VS Code SecretStorage; never written to settings, logs, or the dashboard.',
    ignoreFocusOut: true,
    validateInput: value => value.trim().length === 0 ? 'Enter an API key (or press Escape to cancel).' : undefined
  });
  if (!apiKey) return;
  const secrets = (extensionContext as unknown as { secrets?: { store?: (key: string, value: string) => PromiseLike<void> } }).secrets;
  if (!secrets?.store) {
    void vscode.window.showErrorMessage('This VS Code host does not expose SecretStorage; the API key was not saved.');
    return;
  }
  await secrets.store(AI_SECRET_KEY, apiKey.trim());
  await config.update('provider', 'openai-compatible', target);
  await config.update('baseUrl', baseUrl.trim(), target);
  await config.update('model', model.trim(), target);
  void vscode.window.showInformationMessage(
    `ImpactScope AI configured for ${model.trim()}. Every request still requires per-request consent.`
  );
}

let extensionContext: vscode.ExtensionContext | undefined;

export function activate(context: vscode.ExtensionContext): { controller: AnalysisController } {
  extensionContext = context;
  output = vscode.window.createOutputChannel('ImpactScope');
  controller = new AnalysisController(context, output);
  status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = 'impactscope.openGraph';
  status.show();
  updateStatus();

  const subscriptions = [
    output,
    controller,
    status,
    controller.onDidUpdate(message => {
      if (message.type === 'state' && message.state === 'loading') {
        status!.text = '$(sync~spin) ImpactScope: analyzing…';
      } else if (message.type === 'analysis') {
        updateStatus();
      } else if (message.type === 'state') {
        updateStatus();
      }
    }),
    vscode.commands.registerCommand('impactscope.analyzeProject', guard(async (uri?: vscode.Uri) => analyzeProject(uri))),
    vscode.commands.registerCommand('impactscope.analyzeSelection', guard(analyzeSelection)),
    vscode.commands.registerCommand('impactscope.findDependencies', guard(async () => applyAction('dependencies'))),
    vscode.commands.registerCommand('impactscope.findDependents', guard(async () => applyAction('dependents'))),
    vscode.commands.registerCommand('impactscope.analyzeImpact', guard(async () => applyAction('impact'))),
    vscode.commands.registerCommand('impactscope.forwardSlice', guard(async () => applyAction('forwardSlice'))),
    vscode.commands.registerCommand('impactscope.backwardSlice', guard(async () => applyAction('backwardSlice'))),
    vscode.commands.registerCommand('impactscope.refreshAnalysis', guard(refreshAnalysis)),
    vscode.commands.registerCommand('impactscope.openGraph', guard(openGraph)),
    vscode.commands.registerCommand('impactscope.openDashboard', guard(async () => openDashboard())),
    vscode.commands.registerCommand('impactscope.showArchitectureHealth', guard(async () => openDashboard('health'))),
    vscode.commands.registerCommand('impactscope.showOptimizationCenter', guard(async () => openDashboard('optimization'))),
    vscode.commands.registerCommand('impactscope.showCodingIntelligence', guard(async () => openDashboard('coding'))),
    vscode.commands.registerCommand('impactscope.showAiAssistant', guard(async () => openDashboard('ai'))),
    vscode.commands.registerCommand('impactscope.showAnalysisHistory', guard(async () => openDashboard('history'))),
    vscode.commands.registerCommand('impactscope.showSettings', guard(async () => openDashboard('settings'))),
    vscode.commands.registerCommand('impactscope.configureAi', configureAiProvider),
    vscode.commands.registerCommand('impactscope.scanOptimizations', guard(scanOptimizations)),
    vscode.commands.registerCommand('impactscope.analyzeCodingPatterns', guard(async () => analyzeCodingPatterns(false))),
    vscode.commands.registerCommand('impactscope.refreshCodingProfile', guard(async () => analyzeCodingPatterns(true))),
    vscode.commands.registerCommand('impactscope.generateSuggestion', guard(generateContextSuggestion)),
    vscode.commands.registerCommand('impactscope.viewCodingProfile', guard(viewCodingProfile)),
    vscode.commands.registerCommand('impactscope.findSimilar', guard(findSimilarImplementations)),
    vscode.commands.registerCommand('impactscope.showOutput', () => output?.show(true)),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('impactscope.enginePath')) updateStatus();
    })
  ];
  context.subscriptions.push(...subscriptions);

  output.appendLine('[extension] ImpactScope activated. Analysis runs locally; no source is transmitted.');
  return { controller };
}

export function deactivate(): void {
  controller?.dispose();
  status?.dispose();
  status = undefined;
  output = undefined;
  controller = undefined;
  extensionContext = undefined;
}
