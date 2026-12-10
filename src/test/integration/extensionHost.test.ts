import * as assert from 'node:assert/strict';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { REPO_ROOT, fixturePath } from './helpers';

type AnyMessage = Record<string, any>;

interface ModuleLoader {
  _resolveFilename(request: string, parent: unknown, isMain?: boolean, options?: unknown): string;
}

const ModuleLoaderRef = require('node:module') as ModuleLoader;
const originalResolve = ModuleLoaderRef._resolveFilename;

describe('extension host (stubbed VS Code API)', () => {
  const stubPath = require.resolve('./vscodeStub');
  let vscode: typeof import('./vscodeStub');
  let extension: typeof import('../../extension');
  let activatedController: { getResult(): AnyMessage | undefined } | undefined;

  before(() => {
    ModuleLoaderRef._resolveFilename = function (request: string, parent: unknown, isMain?: boolean, options?: unknown) {
      if (request === 'vscode') return stubPath;
      return originalResolve.call(this, request, parent, isMain, options);
    };
    vscode = require('./vscodeStub') as typeof import('./vscodeStub');
    extension = require('../../extension') as typeof import('../../extension');
    vscode.state.workspaceRoot = fixturePath('java-basic');
  });

  after(() => {
    try {
      extension?.deactivate();
    } finally {
      ModuleLoaderRef._resolveFilename = originalResolve;
    }
  });

  it('activates in a trusted workspace and registers every command', () => {
    const storageRoot = path.join(os.tmpdir(), `impactscope-extension-test-${process.pid}`);
    const context = {
      extensionUri: vscode.Uri.file(REPO_ROOT),
      subscriptions: [] as Array<{ dispose(): void }>,
      globalStorageUri: vscode.Uri.file(storageRoot),
      globalState: {
        get: (key: string, fallback: unknown) => vscode.state.globalState.has(key) ? vscode.state.globalState.get(key) : fallback,
        update: async (key: string, value: unknown) => {
          vscode.state.globalState.set(key, value);
        }
      },
      secrets: {
        get: async (key: string) => vscode.state.secrets.get(key),
        store: async (key: string, value: string) => {
          vscode.state.secrets.set(key, value);
        },
        delete: async (key: string) => {
          vscode.state.secrets.delete(key);
        }
      }
    };
    activatedController = extension.activate(context as any).controller as unknown as {
      getResult(): AnyMessage | undefined;
    };

    const expected = [
      'impactscope.analyzeProject',
      'impactscope.analyzeSelection',
      'impactscope.findDependencies',
      'impactscope.findDependents',
      'impactscope.analyzeImpact',
      'impactscope.forwardSlice',
      'impactscope.backwardSlice',
      'impactscope.refreshAnalysis',
      'impactscope.openGraph',
      'impactscope.openDashboard',
      'impactscope.showArchitectureHealth',
      'impactscope.showOptimizationCenter',
      'impactscope.showCodingIntelligence',
      'impactscope.showAiAssistant',
      'impactscope.showAnalysisHistory',
      'impactscope.showSettings',
      'impactscope.scanOptimizations',
      'impactscope.analyzeCodingPatterns',
      'impactscope.refreshCodingProfile',
      'impactscope.viewCodingProfile',
      'impactscope.generateSuggestion',
      'impactscope.findSimilar',
      'impactscope.configureAi',
      'impactscope.showOutput'
    ];
    for (const id of expected) assert.ok(vscode.state.commands.has(id), `command not registered: ${id}`);

    assert.equal(vscode.state.statusBars.length, 1);
    const statusBar = vscode.state.statusBars[0];
    assert.ok(statusBar);
    assert.match(String(statusBar.text), /ImpactScope/);
    assert.ok(
      vscode.state.outputLines.some(line => line.includes('activated') && line.includes('no source is transmitted')),
      'activation banner missing from the output channel'
    );
  });

  it('analyzes a project, renders the webview with a resolved CSP, and answers panel messages', async () => {
    await vscode.commands.executeCommand('impactscope.analyzeProject', vscode.Uri.file(fixturePath('java-basic')));

    assert.equal(vscode.state.panels.length, 1, 'expected exactly one graph panel');
    const panel = vscode.state.panels[0]!;
    const html = panel.webview.html;
    assert.ok(!html.includes('{{'), 'webview template placeholders were not resolved');
    assert.match(html, /default-src 'none'/);
    assert.match(html, /script-src 'nonce-[A-Za-z0-9]+'/);
    assert.ok(
      vscode.state.messages.some(m => m.level === 'info' && /analyzed \d+ file\(s\): \d+ nodes, \d+ edges/.test(m.message)),
      'analysis summary notification missing'
    );

    await panel.webview.__receive({ type: 'ready' });
    const posts = panel.webview.__posts as AnyMessage[];
    const last = (type: string): AnyMessage | undefined => [...posts].reverse().find(p => p.type === type);
    const theme = posts[0];
    assert.equal(theme?.type, 'theme');
    assert.ok(['light', 'dark', 'hc'].includes(theme!.theme), 'unknown theme posted');

    const analysis = posts.find(p => p.type === 'analysis');
    assert.ok(analysis, 'no analysis message posted after ready');
    assert.ok(Array.isArray(analysis.graph.nodes) && analysis.graph.nodes.length > 0);
    assert.ok(Array.isArray(analysis.graph.edges));
    assert.equal(analysis.summary.projectRoot, fixturePath('java-basic'));

    const target = analysis.graph.nodes.find(
      (node: AnyMessage) => node.name === 'squareArea' && node.kind === 'method'
    );
    assert.ok(target, 'squareArea method not present in the analyzed graph');

    await panel.webview.__receive({ type: 'select', id: target.id });
    const details = last('details');
    assert.ok(details, 'no details message posted');
    assert.equal(details.node?.id, target.id);
    assert.ok(Array.isArray(details.outgoing) && details.outgoing.length > 0);

    await panel.webview.__receive({ type: 'impact', id: target.id });
    const impact = last('impact');
    assert.ok(impact, 'no impact message posted');
    assert.equal(impact.result.target.id, target.id);
    const impactedNames = [...impact.result.direct, ...impact.result.indirect].map(
      (entry: AnyMessage) => entry.name
    );
    assert.ok(impactedNames.includes('buildReport'), 'impact did not include buildReport');
    assert.ok(!impactedNames.includes('squareArea'), 'impact must not include its own target');
    assert.equal(impact.result.impactedCount, impact.result.direct.length + impact.result.indirect.length);
    const confidence = impact.result.confidence;
    assert.ok(confidence, 'impact confidence summary missing');
    assert.equal(confidence.resolved + confidence.inferred + confidence.unresolved, impact.result.impactedCount);
    assert.ok(impact.result.risk && ['low', 'medium', 'high'].includes(impact.result.risk.level));
    assert.ok(impact.result.risk.reasons.length > 0);
    assert.match(impact.result.risk.methodology, /not a runtime risk score/);
    assert.ok(Array.isArray(impact.result.affectedTests), 'affected tests must be an array');

    const report = analysis.graph.nodes.find(
      (node: AnyMessage) => node.name === 'buildReport' && node.kind === 'method'
    );
    assert.ok(report, 'buildReport method not present in the analyzed graph');
    await panel.webview.__receive({ type: 'slice', id: report.id, direction: 'backward' });
    const slice = last('slice');
    assert.ok(slice, 'no slice message posted');
    const sliceNames = slice.result.components.map((entry: AnyMessage) => entry.name);
    assert.ok(sliceNames.includes('squareArea'), 'backward slice missed squareArea');
    assert.ok(sliceNames.includes('circleArea'), 'backward slice missed circleArea');
    assert.ok(!sliceNames.includes('main'), 'backward slice must not include callers');

    await panel.webview.__receive({ type: 'traverse', id: target.id, direction: 'incoming' });
    const traversal = last('traversal');
    assert.ok(traversal, 'no incoming traversal posted');
    assert.equal(traversal.direction, 'incoming');
    assert.ok(traversal.steps.length > 0);
    assert.ok(traversal.steps.every((step: AnyMessage) => step.depth >= 1 && step.parent.length > 0));

    await panel.webview.__receive({ type: 'traverse', id: target.id, direction: 'outgoing' });
    const outgoing = last('traversal');
    assert.ok(outgoing, 'no outgoing traversal posted');
    assert.equal(outgoing.direction, 'outgoing');
    assert.ok(outgoing.steps.length > 0);
  });

  it('opens the dashboard with a real payload and refuses AI requests without a provider', async () => {
    await vscode.commands.executeCommand('impactscope.openDashboard');

    const panel = vscode.state.panels.find(candidate => candidate.viewType === 'impactscope.dashboard');
    assert.ok(panel, 'dashboard panel was not created');
    assert.ok(!panel.webview.html.includes('{{'), 'dashboard template placeholders were not resolved');
    assert.match(panel.webview.html, /default-src 'none'/);
    assert.match(panel.webview.html, /script-src 'nonce-[A-Za-z0-9]+'/);

    await panel.webview.__receive({ type: 'ready' });
    const posts = panel.webview.__posts as AnyMessage[];
    const dashboard = [...posts].reverse().find(post => post.type === 'dashboard');
    assert.ok(dashboard, `dashboard payload was not posted: ${JSON.stringify(posts.slice(-3))}`);
    const data = dashboard.data;
    assert.equal(data.analysis.projectRoot, fixturePath('java-basic'));
    assert.ok(data.metrics && data.metrics.health, 'metrics/health missing from payload');
    assert.ok(Array.isArray(data.metrics.files) && Array.isArray(data.metrics.risks));
    assert.ok(data.optimizations && Array.isArray(data.optimizations.findings));
    assert.ok(data.profile && Array.isArray(data.profile.patterns));
    assert.equal(data.ai.configured, false, 'AI must be disabled by default');
    assert.ok(Array.isArray(data.history) && data.history.length >= 1, 'analysis history missing');
    assert.ok(Array.isArray(data.sampleNodes) && data.sampleNodes.length > 0);

    const before = posts.length;
    await panel.webview.__receive({
      type: 'askAi',
      question: 'What depends on this element?',
      consent: { sendSourceCode: false, sendFilePaths: false, sendDependencySummary: false }
    });
    const notice = (panel.webview.__posts as AnyMessage[]).slice(before).reverse().find(post => post.type === 'notice');
    assert.ok(notice, 'AI request without a provider did not report an error');
    assert.equal(notice.level, 'error');
    assert.match(notice.message, /No AI provider is configured/);
    assert.ok(!(panel.webview.__posts as AnyMessage[]).some(post => post.type === 'aiResult'), 'no AI result should be produced');
  });

  it('reuses the previous graph when no analyzed file changed', async () => {
    assert.ok(activatedController, 'controller was not captured during activation');
    const before = activatedController.getResult();
    assert.ok(before, 'no analysis result is available');

    await vscode.commands.executeCommand('impactscope.analyzeProject', vscode.Uri.file(fixturePath('java-basic')));
    const after = activatedController.getResult();
    assert.ok(after, 'no analysis result after the second run');
    assert.equal(after.incremental?.reused, true, 'unchanged files should reuse the previous graph');
    assert.equal(after.incremental?.changedFiles, 0);
    assert.equal(after.generatedAt, before.generatedAt, 'reuse must not fabricate a new analysis timestamp');
  });

  it('stores the AI key in SecretStorage and never in configuration', async () => {
    vscode.state.quickPickResponses.push('OpenAI-compatible endpoint');
    vscode.state.inputBoxResponses.push('https://example.test/v1', 'test-model', 'sk-secret-value');
    await vscode.commands.executeCommand('impactscope.configureAi');

    assert.equal(vscode.state.secrets.get('impactscope.ai.apiKey'), 'sk-secret-value');
    assert.equal(vscode.state.configuration.get('impactscope.ai.provider'), 'openai-compatible');
    assert.equal(vscode.state.configuration.get('impactscope.ai.baseUrl'), 'https://example.test/v1');
    assert.equal(vscode.state.configuration.get('impactscope.ai.model'), 'test-model');
    assert.ok(
      ![...vscode.state.configuration.values()].includes('sk-secret-value'),
      'the API key must never be written to configuration'
    );
  });

  it('refuses commands in an untrusted workspace with an explicit error', async () => {
    vscode.state.isTrusted = false;
    const before = vscode.state.messages.length;
    await vscode.commands.executeCommand('impactscope.analyzeSelection');
    vscode.state.isTrusted = true;

    const added = vscode.state.messages.slice(before);
    assert.equal(added.length, 1);
    assert.equal(added[0]!.level, 'error');
    assert.match(added[0]!.message, /trusted workspace because it launches a local analysis process/);
  });

  it('disposes the panel without throwing', async () => {
    for (const panel of vscode.state.panels) panel.dispose();
    vscode.state.panels.length = 0;
    assert.equal(vscode.state.panels.length, 0);
  });
});
