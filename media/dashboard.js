(function () {
  const vscode = acquireVsCodeApi();
  const state = { data: undefined, aiBusy: false, aiNodeOptions: new Set() };

  const $ = id => document.getElementById(id);

  function el(tag, props, children) {
    const node = document.createElement(tag);
    if (props) {
      for (const [key, value] of Object.entries(props)) {
        if (value === undefined || value === null) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = String(value);
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else node.setAttribute(key, String(value));
      }
    }
    for (const child of children || []) {
      if (child === undefined || child === null) continue;
      node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function badge(text, kind) {
    return el('span', { class: `badge ${kind ? `sev-${kind}` : ''}`, text });
  }

  function stat(label, value, hint) {
    return el('div', { class: 'stat' }, [
      el('div', { class: 'label', text: label }),
      el('div', { class: 'value', text: value }),
      hint ? el('div', { class: 'hint', text: hint }) : undefined
    ]);
  }

  function formatNumber(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString() : '–';
  }

  function formatMs(value) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '–';
    return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
  }

  function pct(value) {
    return typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value * 100)}%` : '–';
  }

  function when(iso) {
    if (!iso) return '–';
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
  }

  function sectionMessage(container, title, text) {
    clear(container);
    container.appendChild(el('div', { class: 'empty' }, [el('h3', { text: title }), el('p', { text })]));
  }

  function setBusy(message) {
    const busy = $('busy');
    if (message) {
      busy.textContent = message;
      busy.hidden = false;
    } else {
      busy.textContent = '';
      busy.hidden = true;
    }
  }

  function showNotice(message, level) {
    const host = $('ai-result');
    const existing = document.getElementById('global-notice');
    if (existing) existing.remove();
    const node = el('div', {
      id: 'global-notice',
      class: `notice ${level === 'error' ? 'err' : level === 'warning' ? 'warn' : ''}`,
      text: message,
      role: 'status'
    });
    host.parentElement.insertBefore(node, host);
    window.setTimeout(() => node.remove(), 8000);
  }

  function switchTab(tab) {
    const buttons = [...document.querySelectorAll('[role="tab"]')];
    for (const button of buttons) {
      const selected = button.dataset.tab === tab;
      button.setAttribute('aria-selected', selected ? 'true' : 'false');
      button.tabIndex = selected ? 0 : -1;
      const panel = document.getElementById(button.getAttribute('aria-controls'));
      if (panel) panel.hidden = !selected;
    }
  }

  function renderOverview(data) {
    const summary = data.analysis;
    const stats = $('stat-grid');
    clear(stats);
    stats.appendChild(stat('Files analyzed', formatNumber(summary.filesAnalyzed)));
    stats.appendChild(stat('Graph nodes', formatNumber(summary.nodeCount), `${formatNumber(summary.externalNodes)} external`));
    stats.appendChild(stat('Graph edges', formatNumber(summary.edgeCount), `${formatNumber(summary.unresolvedEdges)} unresolved`));
    stats.appendChild(stat('Duration', formatMs(summary.durationMs)));
    if (data.metrics && data.metrics.health) {
      stats.appendChild(stat('Architecture health', `${data.metrics.health.score}/100`, data.metrics.health.grade));
    }
    if (data.optimizations) {
      stats.appendChild(stat('Recommendations', formatNumber(data.optimizations.findings.length), `${data.optimizations.scannedFiles} files scanned`));
    }
    if (data.profile) {
      const strong = data.profile.patterns.filter(pattern => pattern.confidence === 'strong').length;
      stats.appendChild(stat('Strong conventions', formatNumber(strong), `${data.profile.symbolsAnalyzed} symbols sampled`));
    }

    const languages = $('language-list');
    clear(languages);
    for (const language of summary.languages || []) {
      languages.appendChild(el('span', { class: 'chip', text: `${language} · ${summary.byLanguage[language] ?? 0} nodes` }));
    }
    if (!summary.languages || summary.languages.length === 0) languages.appendChild(el('span', { class: 'chip', text: 'No languages detected' }));
    const unsupported = summary.unsupported || [];
    const partialReasons = (summary.partial && summary.partial.reasons) || [];
    $('overview-limitations').textContent = partialReasons.length
      ? `Partial graph: ${partialReasons.join(' ')}`
      : unsupported.length
        ? `Unsupported or partially supported inputs: ${unsupported.slice(0, 3).join(' ')}` +
          (unsupported.length > 3 ? ` … ${unsupported.length - 3} more adapter limitation(s); see the analysis log.` : '')
        : 'All discovered inputs were handled by the registered adapters; see capabilities for per-language limits.';

    const provenance = $('provenance');
    clear(provenance);
    const facts = [
      ['Generated', when(summary.generatedAt)],
      ['Project', summary.projectRoot],
      ['Languages', (summary.languages || []).join(', ') || '–'],
      ['Confidence levels', 'resolved, inferred, unresolved'],
      ['Analysis kind', 'Static dependency and impact model'],
      [
        'Analysis mode',
        summary.incremental
          ? summary.incremental.reused
            ? 'Reused previous graph (no changed files)'
            : `Full analysis (${summary.incremental.changedFiles} changed file(s))`
          : 'Full analysis'
      ],
      ['Graph completeness', summary.partial && summary.partial.partial ? 'Partial (limits reached)' : 'Complete within configured limits'],
      ['Diagnostics', String((summary.diagnostics || []).length)]
    ];
    for (const [label, value] of facts) {
      provenance.appendChild(el('dt', { text: label }));
      provenance.appendChild(el('dd', { text: value }));
    }

    const hotspots = $('hotspots').querySelector('tbody');
    clear(hotspots);
    const ranked = data.hotspots || [];
    if (ranked.length === 0) {
      hotspots.appendChild(el('tr', {}, [el('td', { colspan: '3', class: 'subtle', text: 'No internal fan-in was measured in this analysis.' })]));
    }
    for (const node of ranked) {
      hotspots.appendChild(el('tr', {}, [
        el('td', {}, [el('a', { class: 'link', text: `${node.name} (${node.fanIn})`, href: '#', onclick: event => {
          event.preventDefault();
          vscode.postMessage({ type: 'openSource', filePath: node.filePath, line: node.startLine });
        } })]),
        el('td', { text: node.kind }),
        el('td', { text: node.filePath })
      ]));
    }
  }

  function renderHealth(data) {
    const body = $('health-body');
    const empty = $('health-empty');
    const metrics = data.metrics;
    if (!metrics || !metrics.health) {
      empty.hidden = false;
      body.hidden = true;
      return;
    }
    empty.hidden = true;
    body.hidden = false;
    $('health-score').textContent = `${metrics.health.score}`;
    $('health-grade').textContent = metrics.health.grade;
    $('health-grade').className = `badge ${metrics.health.grade === 'healthy' ? 'ok' : metrics.health.grade === 'critical' ? 'sev-high' : 'sev-warning'}`;
    $('health-methodology').textContent = metrics.health.methodology +
      (metrics.health.sufficientData ? '' : ' Insufficient structure for a reliable score.');

    const components = $('health-components');
    clear(components);
    for (const component of metrics.health.components || []) {
      components.appendChild(el('div', { class: 'component-row' }, [
        el('div', { class: 'head' }, [
          el('span', { text: component.label }),
          el('span', { text: `${component.score}/100 · weight ${Math.round(component.weight * 100)}%` })
        ]),
        el('div', { class: 'bar' }, [el('span', { style: `width:${component.score}%` })]),
        el('p', { text: component.detail })
      ]));
    }

    const risks = $('health-risks');
    clear(risks);
    if (!metrics.risks || metrics.risks.length === 0) {
      risks.appendChild(el('p', { class: 'subtle', text: 'No configured risk threshold was crossed. This is not proof of good architecture.' }));
    }
    for (const risk of metrics.risks || []) {
      risks.appendChild(el('div', { class: 'finding' }, [
        el('header', {}, [el('h3', { text: risk.title }), badge(risk.severity, risk.severity === 'error' ? 'high' : risk.severity === 'warning' ? 'medium' : 'info')]),
        el('p', { class: 'why', text: risk.detail }),
        el('ul', {}, (risk.evidence || []).map(entry => el('li', { text: entry })))
      ]));
    }

    const files = $('health-files').querySelector('tbody');
    clear(files);
    for (const file of (metrics.files || []).slice(0, 12)) {
      files.appendChild(el('tr', {}, [
        el('td', {}, [el('a', { class: 'link', text: file.filePath, href: '#', onclick: event => {
          event.preventDefault();
          vscode.postMessage({ type: 'openSource', filePath: file.filePath, line: 1 });
        } })]),
        el('td', { text: String(file.ca) }),
        el('td', { text: String(file.ce) }),
        el('td', { text: file.instability === null ? 'n/a' : file.instability.toFixed(2) })
      ]));
    }
    if (!metrics.files || metrics.files.length === 0) {
      files.appendChild(el('tr', {}, [el('td', { colspan: '4', class: 'subtle', text: 'No internal files were measured.' })]));
    }

    const external = $('health-external');
    clear(external);
    const groups = metrics.external || [];
    if (groups.length === 0) external.appendChild(el('p', { class: 'subtle', text: 'No external symbols were referenced.' }));
    else {
      external.appendChild(el('div', { class: 'chip-list' }, groups.slice(0, 20).map(group =>
        el('span', { class: 'chip', text: `${group.language}: ${group.name} (${group.occurrences})` })
      )));
      external.appendChild(el('p', { class: 'subtle', text: `Declared: ${(metrics.declared || []).length}; unused declarations: ${(metrics.unusedDeclared || []).length}.` }));
    }
    const limits = $('health-limits');
    clear(limits);
    for (const limitation of metrics.limitations || []) {
      limits.appendChild(el('li', { text: limitation }));
    }
  }

  function complexity(finding) {
    return el('div', { class: 'meta' }, [
      badge(`${finding.complexityChange.before} → ${finding.complexityChange.after}`, finding.complexityChange.basis === 'structural' ? 'info' : 'warning'),
      badge(`basis: ${finding.complexityChange.basis}`, finding.complexityChange.basis === 'structural' ? 'info' : 'warning')
    ]);
  }

  function renderOptimizations(data) {
    const report = data.optimizations;
    const body = $('optimization-body');
    const empty = $('optimization-empty');
    const list = $('optimization-list');
    const stats = $('optimization-stats');
    clear(list);
    clear(stats);
    if (!report) {
      empty.hidden = false;
      body.hidden = true;
      return;
    }
    const counts = { high: 0, medium: 0, low: 0, info: 0 };
    for (const finding of report.findings) counts[finding.severity] = (counts[finding.severity] || 0) + 1;
    stats.appendChild(stat('Findings', formatNumber(report.findings.length), report.truncated ? 'truncated' : 'complete'));
    stats.appendChild(stat('High severity', formatNumber(counts.high)));
    stats.appendChild(stat('Medium severity', formatNumber(counts.medium)));
    stats.appendChild(stat('Auto-applicable', formatNumber(report.findings.filter(finding => finding.applyable).length)));
    stats.appendChild(stat('Files scanned', formatNumber(report.scannedFiles), `${report.skippedFiles} skipped`));

    if (report.findings.length === 0) {
      empty.hidden = false;
      body.hidden = true;
      return;
    }
    empty.hidden = true;
    body.hidden = false;

    for (const finding of report.findings) {
      const card = el('article', { class: 'finding' });
      card.appendChild(el('header', {}, [
        el('h3', { text: finding.title }),
        el('div', { class: 'meta' }, [
          badge(finding.severity, finding.severity === 'high' ? 'high' : finding.severity === 'medium' ? 'medium' : 'info'),
          badge(`confidence: ${finding.confidence}`),
          badge(finding.category)
        ])
      ]));
      card.appendChild(el('p', { class: 'why', text: `${finding.ruleName} · ${finding.language}` }));
      card.appendChild(el('div', { class: 'meta' }, [
        el('a', { class: 'link', href: '#', text: `${finding.location.filePath}:${finding.location.startLine}`, onclick: event => {
          event.preventDefault();
          vscode.postMessage({ type: 'openSource', filePath: finding.location.filePath, line: finding.location.startLine });
        } })
      ]));
      card.appendChild(el('p', { text: finding.explanation }));
      card.appendChild(complexity(finding));
      const split = el('div', { class: 'split' }, [
        el('div', {}, [el('h4', { text: 'Observed code' }), el('pre', { text: finding.originalCode })]),
        el('div', {}, [el('h4', { text: 'Suggested direction' }), el('pre', { text: finding.suggestedCode })])
      ]);
      card.appendChild(split);
      card.appendChild(el('h4', { text: 'Evidence' }));
      card.appendChild(el('ul', {}, finding.evidence.map(entry => el('li', { text: entry }))));
      if (finding.assumptions.length) {
        card.appendChild(el('h4', { text: 'Assumptions' }));
        card.appendChild(el('ul', {}, finding.assumptions.map(entry => el('li', { text: entry }))));
      }
      if (finding.tradeoffs.length) {
        card.appendChild(el('h4', { text: 'Trade-offs' }));
        card.appendChild(el('ul', {}, finding.tradeoffs.map(entry => el('li', { text: entry }))));
      }
      const actions = el('div', { class: 'row' }, [
        el('button', { type: 'button', class: finding.applyable ? 'button' : 'button ghost', text: finding.applyable ? 'Review & apply' : 'Manual change required', onclick: () => {
          if (!finding.applyable) {
            showNotice('This recommendation has no safe automatic edit; apply it manually.', 'warning');
            return;
          }
          vscode.postMessage({ type: 'applyOptimization', findingId: finding.id });
        } })
      ]);
      card.appendChild(actions);
      list.appendChild(card);
    }
  }

  function renderCoding(data) {
    const profile = data.profile;
    const body = $('coding-body');
    const empty = $('coding-empty');
    const patterns = $('coding-patterns');
    const stats = $('coding-stats');
    clear(patterns);
    clear(stats);
    if (!profile) {
      empty.hidden = false;
      body.hidden = true;
      return;
    }
    empty.hidden = true;
    body.hidden = false;
    stats.appendChild(stat('Scope', profile.scope));
    stats.appendChild(stat('Files profiled', formatNumber(profile.filesAnalyzed)));
    stats.appendChild(stat('Symbols sampled', formatNumber(profile.symbolsAnalyzed)));
    stats.appendChild(stat('Patterns', formatNumber(profile.patterns.length)));
    stats.appendChild(stat('Strong evidence', formatNumber(profile.patterns.filter(pattern => pattern.confidence === 'strong').length)));

    const groups = new Map();
    for (const pattern of profile.patterns) {
      const key = `${pattern.language}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(pattern);
    }
    for (const [language, entries] of groups) {
      patterns.appendChild(el('h3', { text: language }));
      for (const pattern of entries) {
        const card = el('article', { class: 'pattern' });
        card.appendChild(el('header', {}, [
          el('h3', { text: pattern.subject }),
          el('div', { class: 'meta' }, [
            badge(pattern.dominant, pattern.confidence === 'strong' ? 'info' : 'warning'),
            badge(`${pattern.confidence} · n=${pattern.sampleCount}`)
          ])
        ]));
        card.appendChild(el('p', { class: 'why', text: pattern.explanation }));
        const distribution = el('div', { class: 'distribution' });
        for (const entry of pattern.distribution.slice(0, 5)) {
          distribution.appendChild(el('div', { class: 'dist-row' }, [
            el('span', { class: 'value', text: entry.value, title: entry.value }),
            el('div', { class: 'bar' }, [el('span', { style: `width:${Math.round(entry.ratio * 100)}%` })]),
            el('span', { class: 'count', text: `${Math.round(entry.ratio * 100)}%` })
          ]));
        }
        card.appendChild(distribution);
        if (pattern.distribution[0] && pattern.distribution[0].examples.length) {
          card.appendChild(el('p', { class: 'subtle', text: `Examples: ${pattern.distribution[0].examples.join(', ')}` }));
        }
        card.appendChild(el('div', { class: 'feedback' }, [
          el('button', { type: 'button', class: 'button ghost', text: 'Matches conventions', title: 'Confirm this is a convention you follow', onclick: () => {
            vscode.postMessage({ type: 'feedback', patternId: pattern.id, value: pattern.dominant, verdict: 'accept' });
          } }),
          el('button', { type: 'button', class: 'button ghost', text: 'Not appropriate', title: 'Reject this pattern for this repository', onclick: () => {
            vscode.postMessage({ type: 'feedback', patternId: pattern.id, value: pattern.dominant, verdict: 'reject' });
          } })
        ]));
        patterns.appendChild(card);
      }
    }
    if (profile.patterns.length === 0) {
      patterns.appendChild(el('p', { class: 'subtle', text: 'No measurable pattern crossed the observation threshold.' }));
    }

    const developers = $('coding-developers');
    clear(developers);
    if (!profile.developers || profile.developers.length === 0) {
      developers.appendChild(el('p', { class: 'subtle', text: 'No Git author metadata was available.' }));
    } else {
      developers.appendChild(el('div', { class: 'chip-list' }, profile.developers.slice(0, 12).map(developer =>
        el('span', { class: 'chip', text: `${developer.name} · ${developer.files} file(s)` })
      )));
    }
    const methodology = $('coding-methodology');
    clear(methodology);
    for (const entry of profile.methodology || []) methodology.appendChild(el('li', { text: entry }));
    const limitations = $('coding-limitations');
    clear(limitations);
    for (const entry of profile.limitations || []) limitations.appendChild(el('li', { text: entry }));
  }

  function renderAiStatus(data) {
    const status = $('ai-status');
    if (!data.ai || !data.ai.configured) {
      status.className = 'notice warn';
      status.textContent = `${(data.ai && data.ai.reason) || 'No AI provider is configured.'} Analysis never sends code on its own.`;
    } else {
      status.className = 'notice';
      status.textContent = `Provider: ${data.ai.provider}` +
        `${data.ai.endpointHost ? ` · ${data.ai.endpointHost}` : ''}` +
        `${data.ai.model ? ` · model ${data.ai.model}` : ''}. Consent is required per request.`;
    }
    const select = $('ai-node');
    const current = select.value;
    clear(select);
    select.appendChild(el('option', { value: '', text: 'No specific element' }));
    for (const node of (data.sampleNodes || []).slice(0, 300)) {
      select.appendChild(el('option', { value: node.id, text: `${node.name} (${node.kind})` }));
    }
    if (current && [...select.options].some(option => option.value === current)) select.value = current;
  }

  function renderAiResult(result) {
    const host = $('ai-result');
    clear(host);
    if (!result) return;
    if (!result.ok) {
      host.appendChild(el('p', { class: 'notice err', text: 'The response was rejected by validation. No suggestion is shown.' }));
    }
    if (result.response) {
      host.appendChild(el('h3', { text: 'Summary' }));
      host.appendChild(el('p', { text: result.response.summary }));
      for (const suggestion of result.response.suggestions) {
        const card = el('article', { class: 'finding' }, [
          el('header', {}, [el('h3', { text: suggestion.title }), badge(suggestion.confidence, suggestion.confidence === 'high' ? 'info' : 'warning')]),
          el('p', { text: suggestion.rationale }),
          el('div', { class: 'meta' }, [
            badge(`${suggestion.changes.length} change(s)`),
            badge(`${suggestion.evidenceRefs.length} evidence ref(s)`)
          ])
        ]);
        for (const change of suggestion.changes) {
          card.appendChild(el('p', { class: 'subtle', text: `${change.filePath}:${change.startLine}-${change.endLine}` }));
          card.appendChild(el('div', { class: 'split' }, [
            el('div', {}, [el('h4', { text: 'Before' }), el('pre', { text: change.before })]),
            el('div', {}, [el('h4', { text: 'After (proposal only)' }), el('pre', { text: change.after })])
          ]));
        }
        if (suggestion.risks.length) {
          card.appendChild(el('h4', { text: 'Risks' }));
          card.appendChild(el('ul', {}, suggestion.risks.map(risk => el('li', { text: risk }))));
        }
        host.appendChild(card);
      }
      if (result.response.notes.length) {
        host.appendChild(el('h4', { text: 'Notes' }));
        host.appendChild(el('ul', {}, result.response.notes.map(note => el('li', { text: note }))));
      }
    }
    if (result.issues.length) {
      host.appendChild(el('h4', { text: 'Validation' }));
      for (const issue of result.issues) {
        host.appendChild(el('div', { class: `ai-issue ${issue.severity}`, text: `${issue.severity.toUpperCase()} ${issue.code}: ${issue.message}` }));
      }
    }
    host.appendChild(el('p', { class: 'subtle', text: `Prompt ${formatNumber(result.promptCharacters)} characters · code included: ${result.codeIncluded ? 'yes' : 'no'} · evidence ids: ${result.evidenceIds.join(', ') || 'none'}` }));
  }

  function renderHistory(data) {
    const tbody = $('history-table').querySelector('tbody');
    clear(tbody);
    if (!data.history || data.history.length === 0) {
      tbody.appendChild(el('tr', {}, [el('td', { colspan: '6', class: 'subtle', text: 'No analyses recorded yet.' })]));
      return;
    }
    for (const entry of data.history) {
      tbody.appendChild(el('tr', {}, [
        el('td', { text: when(entry.generatedAt) }),
        el('td', { text: entry.projectName }),
        el('td', { text: String(entry.filesAnalyzed) }),
        el('td', { text: String(entry.nodeCount) }),
        el('td', { text: String(entry.edgeCount) }),
        el('td', { text: formatMs(entry.durationMs) })
      ]));
    }
  }

  function render(data) {
    state.data = data;
    $('project-line').textContent = `${data.analysis.projectName} · ${data.analysis.projectRoot}`;
    renderOverview(data);
    renderHealth(data);
    renderOptimizations(data);
    renderCoding(data);
    renderAiStatus(data);
    renderHistory(data);
  }

  window.addEventListener('message', event => {
    const message = event.data;
    switch (message.type) {
      case 'theme':
        document.body.dataset.theme = message.theme;
        break;
      case 'state':
        setBusy(message.state === 'loading' ? (message.message || 'Working…') : '');
        if (message.state === 'error' && message.message) showNotice(message.message, 'error');
        break;
      case 'dashboard':
        render(message.data);
        setBusy('');
        break;
      case 'tab':
        switchTab(message.tab);
        break;
      case 'aiResult':
        state.aiBusy = false;
        $('ask-ai').disabled = false;
        renderAiResult(message.result);
        break;
      case 'notice':
        if (message.level === 'error') {
          setBusy('');
          state.aiBusy = false;
          $('ask-ai').disabled = false;
        }
        showNotice(message.message, message.level);
        break;
      default:
        break;
    }
  });

  document.querySelectorAll('[role="tab"]').forEach(button => {
    button.addEventListener('click', () => switchTab(button.dataset.tab));
    button.addEventListener('keydown', event => {
      const buttons = [...document.querySelectorAll('[role="tab"]')];
      const index = buttons.indexOf(button);
      let next;
      if (event.key === 'ArrowRight') next = buttons[(index + 1) % buttons.length];
      else if (event.key === 'ArrowLeft') next = buttons[(index - 1 + buttons.length) % buttons.length];
      else if (event.key === 'Home') next = buttons[0];
      else if (event.key === 'End') next = buttons[buttons.length - 1];
      if (next) {
        event.preventDefault();
        switchTab(next.dataset.tab);
        next.focus();
      }
    });
  });

  $('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh', force: true }));
  $('rerun-optimizations').addEventListener('click', () => vscode.postMessage({ type: 'refresh', force: true }));
  $('rerun-profile').addEventListener('click', () => vscode.postMessage({ type: 'refresh', force: true }));
  $('open-graph').addEventListener('click', () => vscode.postMessage({ type: 'openGraph' }));
  $('show-output').addEventListener('click', () => vscode.postMessage({ type: 'showOutput' }));
  $('open-settings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
  $('configure-ai').addEventListener('click', () => vscode.postMessage({ type: 'configureAi' }));
  $('configure-ai-settings').addEventListener('click', () => vscode.postMessage({ type: 'configureAi' }));

  $('ask-ai').addEventListener('click', () => {
    if (state.aiBusy) return;
    const question = $('ai-question').value.trim();
    if (!question) {
      showNotice('Enter a question before contacting the provider.', 'warning');
      return;
    }
    state.aiBusy = true;
    $('ask-ai').disabled = true;
    setBusy('Waiting for the AI provider…');
    vscode.postMessage({
      type: 'askAi',
      question,
      nodeId: $('ai-node').value || undefined,
      consent: {
        sendSourceCode: $('consent-code').checked,
        sendFilePaths: $('consent-paths').checked,
        sendDependencySummary: $('consent-deps').checked
      }
    });
  });

  vscode.postMessage({ type: 'ready' });
})();
