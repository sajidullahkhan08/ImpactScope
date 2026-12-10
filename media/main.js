/* global cytoscape, acquireVsCodeApi */
(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };

  const LANGUAGE_LABELS = {
    c: 'C',
    cpp: 'C++',
    python: 'Python',
    java: 'Java',
    javascript: 'JavaScript',
    typescript: 'TypeScript'
  };

  const EDGE_LABELS = {
    CALLS: 'Calls',
    REFERENCES: 'References',
    USES: 'Uses',
    DATA_DEPENDENCY: 'Data dependency',
    CONTROL_DEPENDENCY: 'Control dependency',
    IMPORTS: 'Imports',
    EXPORTS: 'Exports',
    DEFINES: 'Defines',
    INHERITS: 'Inherits',
    IMPLEMENTS: 'Implements',
    COMPOSES: 'Composes',
    CONTAINS: 'Contains',
    DEPENDS_ON: 'Depends on'
  };

  const state = {
    graph: null,
    summary: null,
    cy: null,
    selectedId: null,
    previousId: null,
    pathSource: null,
    pathTarget: null,
    theme: 'dark',
    overlay: null,
    collapsed: new Set(),
    detailsVisible: true,
    filters: {
      languages: new Set(),
      kinds: new Set(),
      edgeTypes: new Set(),
      hideExternal: true
    },
    filtersInitialized: false,
    searchQuery: '',
    statusBeforeSearch: undefined,
    impact: null,
    slice: null,
    traversal: null,
    lastTab: 'element',
    filterValues: { languages: new Set(), kinds: new Set(), edgeTypes: new Set() }
  };

  function post(message) {
    vscode.postMessage(message);
  }

  function nodeById(id) {
    if (!state.graph) return null;
    return state.graph.nodes.find((node) => node.id === id) || null;
  }

  function summaryOfNode(node) {
    if (!node) return null;
    return {
      id: node.id,
      name: node.name,
      kind: node.kind,
      language: node.language,
      filePath: node.filePath,
      scope: node.scope,
      startLine: node.location.startLine,
      startColumn: node.location.startColumn,
      endLine: node.location.endLine,
      endColumn: node.location.endColumn,
      external: !!node.external,
      metadata: node.metadata || {}
    };
  }

  function show(id, visible) {
    const element = $(id);
    if (!element) return;
    element.classList.toggle('hidden', !visible);
  }

  function showToast(message, level) {
    const toast = $('toast');
    toast.textContent = message;
    toast.className = 'toast ' + (level || 'info');
    clearTimeout(showToast.timer);
    showToast.timer = setTimeout(() => {
      toast.classList.add('hidden');
    }, 4200);
  }

  function setStatus(text) {
    $('status-text').textContent = text;
  }

  function setBanner(text) {
    $('banner-text').textContent = text;
    show('banner', true);
  }

  function clearBanner() {
    show('banner', false);
  }

  function setBusy(busy) {
    document.body.classList.toggle('busy', busy);
  }

  // ---------------------------------------------------------------- messages

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || !message.type) return;
    switch (message.type) {
      case 'theme':
        applyTheme(message.theme);
        break;
      case 'state':
        handleState(message);
        break;
      case 'analysis':
        loadAnalysis(message);
        break;
      case 'focus':
        focusNode(message.nodeId, true);
        break;
      case 'details':
        renderDetails(message);
        break;
      case 'impact':
        renderImpact(message.result);
        break;
      case 'slice':
        renderSlice(message.result);
        break;
      case 'traversal':
        renderTraversal(message);
        break;
      case 'path':
        renderPaths(message);
        break;
      case 'clearOverlay':
        clearOverlay();
        break;
      case 'notice':
        showToast(message.message, message.level);
        if (message.level === 'error') setStatus('Action failed — see the message for details.');
        break;
      default:
        break;
    }
  });

  function handleState(message) {
    if (message.state === 'loading') {
      $('loading-text').textContent = message.message || 'Analyzing…';
      show('loading', true);
      show('error-state', false);
      show('empty-state', false);
      setBusy(true);
      setStatus(message.message || 'Analyzing…');
      if (state.cy) {
        $('loading').classList.add('subtle');
      }
    } else if (message.state === 'error') {
      show('loading', false);
      setBusy(false);
      $('error-text').textContent = message.message || 'The analysis could not be completed.';
      show('error-state', true);
      setStatus('Analysis failed');
      if (!state.cy) document.body.classList.add('no-graph');
    } else if (message.state === 'idle') {
      show('loading', false);
      $('loading').classList.remove('subtle');
      setBusy(false);
      if (!state.cy) {
        show('empty-state', true);
        document.body.classList.add('no-graph');
      }
      setStatus(message.message || 'Ready');
    }
  }

  function handleEmptyActions() {
    $('btn-empty-analyze').addEventListener('click', () => post({ type: 'refresh' }));
    $('btn-refresh').addEventListener('click', () => post({ type: 'refresh' }));
    $('btn-retry').addEventListener('click', () => post({ type: 'refresh' }));
    $('btn-cancel').addEventListener('click', () => post({ type: 'cancelAnalysis' }));
    $('btn-error-output').addEventListener('click', () => post({ type: 'showOutput' }));
    $('btn-filters-close').addEventListener('click', closeFilters);
  }

  // ------------------------------------------------------------------ theme

  function palette() {
    if (state.theme === 'light') {
      return {
        text: '#0f172a',
        muted: '#475569',
        border: '#cbd5e1',
        edge: '#94a3b8',
        accent: '#2563eb',
        warning: '#b45309',
        lang: {
          typescript: '#2563eb',
          javascript: '#a16207',
          python: '#15803d',
          java: '#c2410c',
          cpp: '#7e22ce',
          c: '#0e7490',
          unknown: '#475569'
        },
        fill: {
          typescript: '#dbeafe',
          javascript: '#fef3c7',
          python: '#dcfce7',
          java: '#ffedd5',
          cpp: '#f3e8ff',
          c: '#cffafe',
          unknown: '#e2e8f0'
        },
        kind: {
          file: '#e2e8f0',
          class: '#ddd6fe',
          interface: '#c7d2fe',
          struct: '#ddd6fe',
          enum: '#fde68a',
          function: '#bfdbfe',
          method: '#bfdbfe',
          constructor: '#bbf7d0',
          variable: '#fecaca',
          parameter: '#fecaca',
          field: '#fed7aa'
        }
      };
    }
    if (state.theme === 'hc') {
      return {
        text: '#ffffff',
        muted: '#e5e7eb',
        border: '#ffffff',
        edge: '#e5e7eb',
        accent: '#00e5ff',
        warning: '#ffd166',
        lang: {
          typescript: '#7dd3fc',
          javascript: '#fde047',
          python: '#86efac',
          java: '#fdba74',
          cpp: '#d8b4fe',
          c: '#67e8f9',
          unknown: '#e5e7eb'
        },
        fill: {
          typescript: '#0b1220',
          javascript: '#0b1220',
          python: '#0b1220',
          java: '#0b1220',
          cpp: '#0b1220',
          c: '#0b1220',
          unknown: '#0b1220'
        },
        kind: {}
      };
    }
    return {
      text: '#e2e8f0',
      muted: '#94a3b8',
      border: '#334155',
      edge: '#64748b',
      accent: '#60a5fa',
      warning: '#fbbf24',
      lang: {
        typescript: '#60a5fa',
        javascript: '#facc15',
        python: '#4ade80',
        java: '#fb923c',
        cpp: '#c084fc',
        c: '#22d3ee',
        unknown: '#94a3b8'
      },
      fill: {
        typescript: '#1e3a8a',
        javascript: '#3f2d06',
        python: '#14361f',
        java: '#3f1d0b',
        cpp: '#2e1065',
        c: '#083344',
        unknown: '#1e293b'
      },
      kind: {
        file: '#1e293b',
        class: '#312e81',
        interface: '#1e1b4b',
        struct: '#312e81',
        enum: '#3f2d06',
        function: '#0c4a6e',
        method: '#0c4a6e',
        constructor: '#064e3b',
        variable: '#3f1d1d',
        parameter: '#3f1d1d',
        field: '#3f2208'
      }
    };
  }

  function applyTheme(theme) {
    state.theme = theme || 'dark';
    document.body.classList.remove('theme-light', 'theme-dark', 'theme-hc');
    document.body.classList.add('theme-' + state.theme);
    if (state.cy) state.cy.style(buildStyle());
  }

  // ------------------------------------------------------------------ graph

  function loadAnalysis(message) {
    state.graph = message.graph;
    state.summary = message.summary;
    state.overlay = null;
    state.impact = null;
    state.slice = null;
    state.traversal = null;
    state.collapsed = new Set();
    document.body.classList.remove('no-graph');
    clearBanner();
    show('loading', false);
    show('error-state', false);
    show('empty-state', false);
    setBusy(false);
    $('project').textContent = message.summary.projectName + ' · ' + message.summary.projectRoot;
    $('summary-text').textContent =
      message.summary.nodeCount + ' nodes · ' + message.summary.edgeCount + ' edges · ' +
      message.summary.filesAnalyzed + ' files · ' +
      (message.summary.languages.map((language) => LANGUAGE_LABELS[language] || language).join(' / ') || 'no language');
    setStatus('Analysis complete');
    initializeFilters();
    if (state.cy) {
      state.cy.destroy();
      state.cy = null;
    }
    const elements = [];
    for (const node of message.graph.nodes) {
      elements.push({
        data: {
          id: node.id,
          label: node.name,
          kind: node.kind,
          language: node.language,
          filePath: node.filePath,
          external: !!node.external,
          scope: node.scope || '',
          location: node.location,
          metadata: node.metadata || {}
        }
      });
    }
    for (const edge of message.graph.edges) {
      elements.push({
        data: {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          type: edge.type,
          confidence: edge.confidence
        }
      });
    }
    if (typeof cytoscape !== 'function') {
      $('error-text').textContent = 'The graph renderer (Cytoscape.js) was not found. Rebuild the extension assets.';
      show('error-state', true);
      return;
    }
    const initialLayout = message.graph.nodes.length > 700 ? 'grid' : 'cose';
    state.cy = cytoscape({
      container: $('cy'),
      elements: elements,
      style: buildStyle(),
      layout: layoutOptions(initialLayout),
      minZoom: 0.04,
      maxZoom: 3.5,
      boxSelectionEnabled: false,
      selectionType: 'single'
    });
    separateOverlaps();
    wireGraph();
    applyFilters(false);
    if (state.selectedId && state.cy.getElementById(state.selectedId).nonempty()) {
      focusNode(state.selectedId, false);
    } else {
      state.selectedId = null;
      state.pathTarget = null;
      fitVisible();
    }
    showToast(
      'Graph ready: ' + message.summary.nodeCount + ' nodes. Double-click a node to expand or collapse it.',
      'info'
    );
    if (initialLayout === 'grid') {
      showToast('Large graph: using a grid layout for responsiveness. Filters and search narrow it down.', 'info');
    }
    setStatus('Showing full dependency graph');
  }

  function buildStyle() {
    const colors = palette();
    const langColor = (ele) => colors.lang[ele.data('language')] || colors.lang.unknown;
    const langFill = (ele) => colors.lang[ele.data('language')] || colors.lang.unknown;
    const kindFill = (ele) => {
      const kind = ele.data('kind');
      return colors.kind[kind] || colors.fill[ele.data('language')] || langFill(ele);
    };
    const edgeColor = (ele) => {
      const type = ele.data('type');
      if (type === 'CALLS') return colors.lang.typescript;
      if (type === 'DATA_DEPENDENCY') return colors.warning;
      if (type === 'CONTROL_DEPENDENCY') return colors.lang.cpp;
      if (type === 'IMPORTS') return colors.lang.c;
      if (type === 'INHERITS' || type === 'IMPLEMENTS') return colors.lang.java;
      if (type === 'CONTAINS') return colors.border;
      return colors.edge;
    };
    return [
      {
        selector: 'node',
        style: {
          'background-color': kindFill,
          'border-color': langColor,
          'border-width': 1.4,
          'border-opacity': 0.85,
          label: 'data(label)',
          color: colors.text,
          'font-family': 'sans-serif',
          'font-size': 12,
          'font-weight': 500,
          'text-valign': 'center',
          'text-halign': 'center',
          'text-wrap': 'ellipsis',
          'text-max-width': 104,
          width: 112,
          height: 30,
          shape: 'round-rectangle',
          'corner-radius': 8,
          'transition-property': 'opacity, border-width, border-color',
          'transition-duration': '120ms'
        }
      },
      { selector: 'node[kind = "file"]', style: { shape: 'round-rectangle', width: 150, height: 36, 'font-size': 12, 'border-width': 2, 'text-max-width': 138 } },
      { selector: 'node[kind = "class"], node[kind = "interface"], node[kind = "struct"], node[kind = "enum"]', style: { width: 148, height: 34, 'corner-radius': 12, 'font-weight': 700, 'text-max-width': 136 } },
      { selector: 'node[kind = "function"], node[kind = "method"], node[kind = "constructor"]', style: { shape: 'round-rectangle', width: 124, 'corner-radius': 14, 'text-max-width': 114 } },
      { selector: 'node[kind = "variable"], node[kind = "parameter"], node[kind = "field"]', style: { shape: 'diamond', width: 66, height: 34, 'font-size': 9 } },
      { selector: 'node[?external]', style: { opacity: 0.55, 'border-style': 'dashed', 'font-style': 'italic' } },
      { selector: 'node:selected', style: { 'border-width': 3, 'border-color': colors.accent, 'overlay-color': colors.accent, 'overlay-opacity': 0.12, 'overlay-padding': 6 } },
      { selector: 'node.search-match', style: { 'border-width': 2.5, 'border-color': colors.accent } },
      { selector: 'node.search-dim', style: { opacity: 0.18 } },
      { selector: 'node.overlay-target', style: { 'border-width': 4, 'border-color': colors.accent, 'background-color': colors.accent, color: state.theme === 'light' ? '#ffffff' : '#0b1220', 'font-weight': 700 } },
      { selector: 'node.overlay-direct', style: { 'border-width': 2.6, 'border-color': colors.warning } },
      { selector: 'node.overlay-indirect', style: { 'border-width': 1.8, 'border-style': 'dashed', 'border-color': colors.warning, 'border-opacity': 0.9 } },
      { selector: 'node.overlay-dim', style: { opacity: 0.12 } },
      {
        selector: 'edge',
        style: {
          width: 1.15,
          'line-color': edgeColor,
          'target-arrow-color': edgeColor,
          'target-arrow-shape': 'triangle',
          'arrow-scale': 0.7,
          'curve-style': 'bezier',
          opacity: 0.6,
          'line-style': 'solid'
        }
      },
      { selector: 'edge[type = "DATA_DEPENDENCY"]', style: { 'line-style': 'dashed' } },
      { selector: 'edge[type = "CONTROL_DEPENDENCY"]', style: { 'line-style': 'dotted' } },
      { selector: 'edge[type = "IMPORTS"]', style: { 'line-style': 'dashed', opacity: 0.45 } },
      { selector: 'edge[type = "CONTAINS"]', style: { width: 0.8, opacity: 0.22, 'target-arrow-shape': 'none' } },
      { selector: 'edge[confidence = "unresolved"]', style: { 'line-style': 'dashed', opacity: 0.28 } },
      { selector: 'edge.overlay-edge', style: { width: 2.4, opacity: 0.95, 'line-color': colors.warning, 'target-arrow-color': colors.warning } },
      { selector: 'edge.overlay-dim', style: { opacity: 0.06 } }
    ];
  }

  function wireGraph() {
    const cy = state.cy;
    cy.on('tap', 'node', (event) => {
      selectNode(event.target.id(), true);
    });
    cy.on('dbltap', 'node', (event) => {
      toggleCollapse(event.target.id());
    });
    cy.on('mouseover', 'node', (event) => {
      showTooltipForNode(event.target.data(), event.renderedPosition);
    });
    cy.on('mouseout', 'node', () => hideTooltip());
    cy.on('mouseover', 'edge', (event) => {
      const data = event.target.data();
      showTooltip(
        (EDGE_LABELS[data.type] || data.type) + ' · ' + (data.confidence || 'unknown'),
        event.renderedPosition
      );
    });
    cy.on('mouseout', 'edge', () => hideTooltip());
    cy.on('tap', (event) => {
      if (event.target === cy) closeFilters();
    });
  }

  function wireKeyboard() {
    document.addEventListener('keydown', (event) => {
      const tag = (event.target && event.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
      if (typing) {
        if (event.key === 'Escape') {
          event.target.blur();
          if (event.target.id === 'search') clearSearch();
        }
        return;
      }
      if (event.key === '/') {
        event.preventDefault();
        $('search').focus();
      } else if (event.key === 'f' || event.key === 'F') {
        fitVisible();
      } else if (event.key === 'Escape') {
        closeFilters();
        clearOverlay();
        clearSearch();
      } else if (event.key === 'Enter' && state.selectedId) {
        post({ type: 'openSource', id: state.selectedId });
      }
    });
  }

  function showTooltipForNode(data, position) {
    const parts = [data.label, data.kind];
    if (data.scope) parts.push(data.scope);
    if (data.filePath) parts.push(data.filePath + (data.location ? ':' + data.location.startLine : ''));
    if (data.external) parts.push('external');
    showTooltip(parts.join(' · '), position);
  }

  function showTooltip(text, position) {
    const tooltip = $('tooltip');
    tooltip.textContent = text;
    tooltip.classList.remove('hidden');
    const bounds = $('graph-wrap').getBoundingClientRect();
    const left = Math.min(bounds.width - 360, Math.max(8, (position ? position.x : 24) + 14));
    const top = Math.max(8, (position ? position.y : 24) - 12);
    tooltip.style.left = left + 'px';
    tooltip.style.top = top + 'px';
  }

  function hideTooltip() {
    $('tooltip').classList.add('hidden');
  }

  function selectNode(id, fromUser) {
    if (!state.cy) return;
    const node = state.cy.getElementById(id);
    if (!node || node.empty()) return;
    if (state.selectedId && state.selectedId !== id) {
      state.previousId = state.selectedId;
      state.pathSource = summaryOfNode(nodeById(state.previousId));
    }
    state.selectedId = id;
    state.pathTarget = summaryOfNode(nodeById(id));
    state.cy.$(':selected').unselect();
    node.select();
    updatePathForm();
    post({ type: 'select', id: id });
    if (fromUser) switchTab('element', false);
    updateTabAvailability();
  }

  function focusNode(id, notify) {
    if (!state.cy) return;
    const node = state.cy.getElementById(id);
    if (!node || node.empty()) {
      if (notify) showToast('That element is not present in the current graph.', 'warning');
      return;
    }
    if (node.style('display') === 'none') {
      revealNode(node);
    }
    selectNode(id, false);
    state.cy.animate({ center: { eles: node }, zoom: Math.max(0.9, state.cy.zoom()), duration: 220 });
    node.flashClass('search-match', 900);
  }

  function revealNode(node) {
    const data = node.data();
    state.filters.languages.add(data.language);
    state.filters.kinds.add(data.kind);
    if (data.external && state.filters.hideExternal) {
      state.filters.hideExternal = false;
      $('hide-external').checked = false;
    }
    state.collapsed.clear();
    rebuildFilterUi();
    applyFilters(false);
  }

  function rebuildFilterUi() {
    buildFilterUi(state.filterValues.languages, state.filterValues.kinds, state.filterValues.edgeTypes);
  }

  function toggleCollapse(id) {
    if (!state.cy) return;
    const outgoing = state.cy.edges('[type = "CONTAINS"]').filter((edge) => edge.data('source') === id);
    if (outgoing.empty()) {
      showToast('This element has no nested children to collapse.', 'info');
      return;
    }
    if (state.collapsed.has(id)) {
      state.collapsed.delete(id);
      showToast('Expanded children.', 'info');
    } else {
      state.collapsed.add(id);
      showToast('Collapsed ' + outgoing.length + ' child element(s). Double-click again to expand.', 'info');
    }
    applyFilters(false);
  }

  function descendantIdsOfCollapsed() {
    const hidden = new Set();
    if (!state.cy || state.collapsed.size === 0) return hidden;
    const contains = state.cy.edges('[type = "CONTAINS"]');
    const queue = Array.from(state.collapsed);
    while (queue.length > 0) {
      const parent = queue.pop();
      contains.filter((edge) => edge.data('source') === parent).forEach((edge) => {
        const child = edge.data('target');
        if (!hidden.has(child)) {
          hidden.add(child);
          queue.push(child);
        }
      });
    }
    return hidden;
  }

  function initializeFilters() {
    if (!state.graph) return;
    const languages = new Set(state.graph.nodes.map((node) => node.language));
    const kinds = new Set(state.graph.nodes.map((node) => node.kind));
    const edgeTypes = new Set(state.graph.edges.map((edge) => edge.type));
    if (!state.filtersInitialized) {
      state.filters.languages = new Set(languages);
      state.filters.kinds = new Set(kinds);
      state.filters.edgeTypes = new Set(edgeTypes);
      state.filters.edgeTypes.delete('CONTAINS');
      state.filters.hideExternal = true;
      state.filtersInitialized = true;
    } else {
      for (const language of languages) if (!state.filters.languages.has(language)) state.filters.languages.add(language);
      for (const kind of kinds) if (!state.filters.kinds.has(kind)) state.filters.kinds.add(kind);
      for (const type of edgeTypes) if (!state.filters.edgeTypes.has(type) && type !== 'CONTAINS') state.filters.edgeTypes.add(type);
    }
    state.filterValues = { languages, kinds, edgeTypes };
    buildFilterUi(languages, kinds, edgeTypes);
  }

  function buildFilterUi(languages, kinds, edgeTypes) {
    const container = $('filter-groups');
    container.textContent = '';
    const groups = [
      {
        title: 'Languages',
        values: Array.from(languages).sort(),
        selected: state.filters.languages,
        label: (value) => LANGUAGE_LABELS[value] || value,
        kind: 'language'
      },
      {
        title: 'Element kinds',
        values: Array.from(kinds).sort(),
        selected: state.filters.kinds,
        label: (value) => value,
        kind: 'kind'
      },
      {
        title: 'Edge types',
        values: Array.from(edgeTypes).sort(),
        selected: state.filters.edgeTypes,
        label: (value) => EDGE_LABELS[value] || value,
        kind: 'edge'
      }
    ];
    for (const group of groups) {
      const section = el('section', 'filter-group');
      const header = el('div', 'filter-title');
      header.appendChild(el('strong', null, group.title));
      const toggle = el('button', 'btn ghost small', 'All');
      toggle.type = 'button';
      toggle.addEventListener('click', () => {
        const allOn = group.values.every((value) => group.selected.has(value));
        for (const value of group.values) {
          if (allOn) group.selected.delete(value);
          else group.selected.add(value);
        }
        buildFilterUi(languages, kinds, edgeTypes);
        applyFilters(true);
      });
      header.appendChild(toggle);
      section.appendChild(header);
      const list = el('div', 'filter-list');
      for (const value of group.values) {
        const label = el('label', 'filter-item');
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = group.selected.has(value);
        input.addEventListener('change', () => {
          if (input.checked) group.selected.add(value);
          else group.selected.delete(value);
          applyFilters(true);
        });
        label.appendChild(input);
        label.appendChild(el('span', null, group.label(value)));
        list.appendChild(label);
      }
      section.appendChild(list);
      container.appendChild(section);
    }
  }

  function hiddenByFilters(node) {
    if (state.filters.hideExternal && node.data('external')) return true;
    if (!state.filters.languages.has(node.data('language'))) return true;
    if (!state.filters.kinds.has(node.data('kind'))) return true;
    return false;
  }

  function applyFilters(fit) {
    if (!state.cy) return;
    const collapsed = descendantIdsOfCollapsed();
    const visible = new Set();
    state.cy.batch(() => {
      state.cy.nodes().forEach((node) => {
        const hide = hiddenByFilters(node) || collapsed.has(node.id());
        node.style('display', hide ? 'none' : 'element');
        if (!hide) visible.add(node.id());
      });
      state.cy.edges().forEach((edge) => {
        const type = edge.data('type');
        const hide =
          !state.filters.edgeTypes.has(type) ||
          !visible.has(edge.data('source')) ||
          !visible.has(edge.data('target'));
        edge.style('display', hide ? 'none' : 'element');
      });
    });
    if (fit) fitVisible();
    if (state.searchQuery) runSearch(state.searchQuery, false);
  }

  function fitVisible() {
    if (!state.cy) return;
    const visible = state.cy.elements().filter((element) => element.style('display') !== 'none');
    if (visible.length === 0) {
      showToast('All elements are hidden by the current filters.', 'warning');
      return;
    }
    state.cy.fit(visible, 48);
  }

  function layoutOptions(name) {
    if (name === 'grid') {
      return {
        name: 'grid',
        animate: false,
        padding: 36,
        avoidOverlap: true,
        condense: false,
        nodeDimensionsIncludeLabels: true,
        spacingFactor: 1.1
      };
    }
    if (name === 'cose') {
      return {
        name: 'cose',
        animate: false,
        padding: 44,
        nodeRepulsion: 9000,
        idealEdgeLength: 80,
        edgeElasticity: 90,
        gravity: 1.1,
        numIter: 500,
        spacingFactor: 1.15
      };
    }
    return { name: name, animate: false, padding: 44, spacingFactor: 1.1 };
  }

  function separateOverlaps() {
    const cy = state.cy;
    if (!cy) return;
    const nodes = cy.nodes().filter((node) => node.visible());
    if (nodes.length < 2 || nodes.length > 600) return;
    resolveOverlaps(nodes, 16, 40);

    const bounds = cy.elements().boundingBox();
    if (bounds.w < 1 || bounds.h < 1 || !cy.width() || !cy.height()) return;
    const target = cy.width() / cy.height();
    const current = bounds.w / bounds.h;
    if (current > target * 1.25) {
      scaleNodes(nodes, Math.max(0.45, target / current), 1);
    } else if (current < target * 0.8) {
      scaleNodes(nodes, 1, Math.max(0.45, current / target));
    } else {
      return;
    }
    resolveOverlaps(nodes, 8, 30);
  }

  function scaleNodes(nodes, factorX, factorY) {
    const bounds = state.cy.elements().boundingBox();
    const cx = (bounds.x1 + bounds.x2) / 2;
    const cy2 = (bounds.y1 + bounds.y2) / 2;
    state.cy.batch(() => {
      nodes.forEach((node) => {
        node.position({
          x: cx + (node.position('x') - cx) * factorX,
          y: cy2 + (node.position('y') - cy2) * factorY
        });
      });
    });
  }

  function resolveOverlaps(nodes, padding, iterations) {
    const boxes = nodes.map((node) => {
      const bb = node.boundingBox({ includeLabels: true });
      return { node: node, x: (bb.x1 + bb.x2) / 2, y: (bb.y1 + bb.y2) / 2, w: bb.w, h: bb.h };
    });
    for (let iteration = 0; iteration < iterations; iteration += 1) {
      let moved = false;
      for (let i = 0; i < boxes.length; i += 1) {
        for (let j = i + 1; j < boxes.length; j += 1) {
          const a = boxes[i];
          const b = boxes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const overlapX = (a.w + b.w) / 2 + padding - Math.abs(dx);
          const overlapY = (a.h + b.h) / 2 + padding - Math.abs(dy);
          if (overlapX <= 0 || overlapY <= 0) continue;
          moved = true;
          if (overlapX < overlapY) {
            const shift = ((overlapX / 2) + 1) * (dx >= 0 ? 1 : -1);
            a.x -= shift;
            b.x += shift;
          } else {
            const shift = ((overlapY / 2) + 1) * (dy >= 0 ? 1 : -1);
            a.y -= shift;
            b.y += shift;
          }
        }
      }
      if (!moved) break;
    }
    state.cy.batch(() => {
      for (const box of boxes) box.node.position({ x: box.x, y: box.y });
    });
  }

  async function runLayout(name) {
    if (!state.cy) return;
    state.cy.layout(layoutOptions(name)).run();
    separateOverlaps();
    setStatus('Layout: ' + name);
    setTimeout(fitVisible, 120);
  }

  // ------------------------------------------------------------------ search

  function wireSearch() {
    const search = $('search');
    let timer;
    search.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => runSearch(search.value, true), 140);
    });
    search.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        const matches = matchingNodes(search.value);
        if (matches.length > 0) {
          focusNode(matches[0].id(), true);
        }
      } else if (event.key === 'Escape') {
        clearSearch();
      }
    });
  }

  function matchingNodes(query) {
    if (!state.graph) return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return [];
    return state.graph.nodes.filter((node) => {
      const haystack = (node.name + ' ' + (node.scope || '') + ' ' + node.filePath + ' ' + node.kind).toLowerCase();
      return haystack.includes(needle);
    });
  }

  function runSearch(query, announce) {
    const wasSearching = Boolean(state.searchQuery && state.searchQuery.trim());
    state.searchQuery = query;
    if (!state.cy) return;
    state.cy.nodes().removeClass('search-match search-dim');
    const trimmed = query.trim();
    if (!trimmed) {
      $('search-count').textContent = '';
      if (wasSearching) restoreStatus();
      return;
    }
    if (!wasSearching) state.statusBeforeSearch = $('status-text').textContent;
    const matches = matchingNodes(trimmed);
    const visibleMatches = matches.filter((node) => {
      const cyNode = state.cy.getElementById(node.id);
      return cyNode.nonempty() && cyNode.style('display') !== 'none';
    });
    const matchIds = new Set(matches.map((match) => match.id));
    state.cy.batch(() => {
      state.cy.nodes().forEach((node) => {
        if (matchIds.has(node.id())) node.addClass('search-match');
        else node.addClass('search-dim');
      });
    });
    $('search-count').textContent = visibleMatches.length + ' match' + (visibleMatches.length === 1 ? '' : 'es');
    if (announce) setStatus(visibleMatches.length + ' matching element(s)');
  }

  function clearSearch() {
    const wasSearching = Boolean(state.searchQuery && state.searchQuery.trim());
    $('search').value = '';
    $('search-count').textContent = '';
    state.searchQuery = '';
    if (state.cy) state.cy.nodes().removeClass('search-match search-dim');
    if (wasSearching) restoreStatus();
  }

  function restoreStatus() {
    if (state.statusBeforeSearch) {
      setStatus(state.statusBeforeSearch);
      state.statusBeforeSearch = undefined;
    }
  }

  // ------------------------------------------------------------------ details

  function renderDetails(message) {
    const node = message.node;
    if (!node) {
      show('details-content', false);
      show('details-empty', true);
      return;
    }
    show('details-empty', false);
    show('details-content', true);
    $('node-kind').textContent = node.kind;
    $('node-lang').textContent = LANGUAGE_LABELS[node.language] || node.language;
    $('node-name').textContent = node.name;
    $('node-file').textContent = node.filePath;
    $('node-file').title = node.filePath;
    const meta = $('node-meta');
    meta.textContent = '';
    const rows = [
      ['Scope', node.scope || '—'],
      ['Location', 'line ' + node.startLine + ', column ' + node.startColumn],
      ['External', node.external ? 'yes' : 'no'],
      ['Node ID', node.id]
    ];
    for (const [key, value] of Object.entries(node.metadata || {})) {
      rows.push([key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, (c) => c.toUpperCase()), value]);
    }
    for (const [key, value] of rows) {
      const row = el('div', 'meta-row');
      row.appendChild(el('span', 'meta-key', key));
      row.appendChild(el('span', 'meta-value', String(value)));
      meta.appendChild(row);
    }
    renderRelations('out-list', 'out-count', message.outgoing);
    renderRelations('in-list', 'in-count', message.incoming);
    updateTabAvailability();
  }

  function renderRelations(listId, countId, relations) {
    const list = $(listId);
    list.textContent = '';
    $(countId).textContent = '(' + relations.length + ')';
    if (relations.length === 0) {
      const empty = el('li', 'muted', 'None in the current graph.');
      list.appendChild(empty);
      return;
    }
    const shown = relations.slice(0, 80);
    for (const relation of shown) {
      const item = document.createElement('li');
      const button = el('button', 'relation');
      button.type = 'button';
      button.title = relation.node.name + ' · ' + relation.node.filePath;
      button.appendChild(el('span', 'edge-badge', EDGE_LABELS[relation.type] || relation.type));
      const name = el('span', 'relation-name', relation.node.name);
      button.appendChild(name);
      button.appendChild(el('span', 'relation-kind', relation.node.kind));
      if (relation.confidence === 'unresolved') button.appendChild(el('span', 'badge warning', 'unresolved'));
      button.addEventListener('click', () => focusNode(relation.node.id, true));
      item.appendChild(button);
      list.appendChild(item);
    }
    if (relations.length > shown.length) {
      list.appendChild(el('li', 'muted', '+' + (relations.length - shown.length) + ' more'));
    }
  }

  function updateTabAvailability() {
    const node = state.selectedId;
    const actions = ['btn-open-source', 'btn-focus', 'btn-node-impact', 'btn-node-deps', 'btn-node-dependents', 'btn-node-fwd', 'btn-node-bwd'];
    for (const id of actions) $(id).disabled = !node;
  }

  function wireNodeActions() {
    $('btn-open-source').addEventListener('click', () => state.selectedId && post({ type: 'openSource', id: state.selectedId }));
    $('btn-focus').addEventListener('click', () => state.selectedId && focusNode(state.selectedId, true));
    $('btn-node-impact').addEventListener('click', () => state.selectedId && post({ type: 'impact', id: state.selectedId }));
    $('btn-node-deps').addEventListener('click', () => state.selectedId && post({ type: 'traverse', id: state.selectedId, direction: 'outgoing' }));
    $('btn-node-dependents').addEventListener('click', () => state.selectedId && post({ type: 'traverse', id: state.selectedId, direction: 'incoming' }));
    $('btn-node-fwd').addEventListener('click', () => state.selectedId && post({ type: 'slice', id: state.selectedId, direction: 'forward' }));
    $('btn-node-bwd').addEventListener('click', () => state.selectedId && post({ type: 'slice', id: state.selectedId, direction: 'backward' }));
  }

  // ---------------------------------------------------------------- overlays

  function resetOverlayClasses() {
    if (!state.cy) return;
    state.cy.elements().removeClass('overlay-target overlay-direct overlay-indirect overlay-dim overlay-edge');
  }

  function clearOverlay() {
    state.overlay = null;
    state.impact = null;
    state.slice = null;
    state.traversal = null;
    resetOverlayClasses();
    clearBanner();
    show('impact-content', false);
    show('impact-empty', true);
    show('slice-content', false);
    show('slice-empty', true);
    $('path-results').textContent = '';
    const section = $('traversal-section');
    if (section) section.remove();
    setStatus('Full graph');
  }

  function applyImpactOverlay(result) {
    if (!state.cy) return;
    resetOverlayClasses();
    const impacted = new Set([result.target.id]);
    for (const entry of result.direct) impacted.add(entry.id);
    for (const entry of result.indirect) impacted.add(entry.id);
    const directIds = new Set(result.direct.map((entry) => entry.id));
    const indirectIds = new Set(result.indirect.map((entry) => entry.id));
    const edgeIds = new Set();
    for (const explanation of Object.values(result.explanations || {})) {
      for (const edge of explanation.edges || []) edgeIds.add(edge.id);
    }
    state.cy.batch(() => {
      state.cy.nodes().forEach((node) => {
        if (!node.visible()) return;
        if (node.id() === result.target.id) node.addClass('overlay-target');
        else if (directIds.has(node.id())) node.addClass('overlay-direct');
        else if (indirectIds.has(node.id())) node.addClass('overlay-indirect');
        else node.addClass('overlay-dim');
      });
      state.cy.edges().forEach((edge) => {
        if (edge.style('display') === 'none') return;
        if (edgeIds.has(edge.id())) edge.addClass('overlay-edge');
        else edge.addClass('overlay-dim');
      });
    });
    state.overlay = { kind: 'impact', nodeIds: impacted, edgeIds: edgeIds };
  }

  function impactedFileCount(result) {
    const files = new Set();
    for (const entry of result.direct.concat(result.indirect)) {
      if (!entry.external) files.add(entry.filePath);
    }
    return files.size;
  }

  function renderImpact(result) {
    state.impact = result;
    state.lastTab = 'impact';
    show('impact-empty', false);
    show('impact-content', true);
    $('impact-target').textContent = result.target.name;
    $('impact-direct-count').textContent = String(result.direct.length);
    $('impact-indirect-count').textContent = String(result.indirect.length);
    $('impact-file-count').textContent = String(impactedFileCount(result));
    const confidence = result.confidence || { resolved: 0, inferred: 0, unresolved: 0 };
    $('impact-confirmed-count').textContent = String(confidence.resolved);
    $('impact-possible-count').textContent = String(confidence.inferred);
    $('impact-approximate-count').textContent = String(confidence.unresolved);
    show('impact-truncated', !!result.truncated);
    renderImpactRisk(result.risk);
    renderImpactTests(result.affectedTests || []);
    renderImpactList('impact-direct', result.direct, true);
    renderImpactList('impact-indirect', result.indirect, false);
    renderExplanations(result);
    applyImpactOverlay(result);
    switchTab('impact', false);
    const message =
      'Impact of ' + result.target.name + ': ' + result.direct.length + ' direct, ' +
      result.indirect.length + ' indirect across ' + impactedFileCount(result) + ' file(s).';
    setBanner(message);
    setStatus('Impact overlay active');
    showToast(message, 'info');
  }

  function renderImpactRisk(risk) {
    const host = $('impact-risk');
    host.textContent = '';
    host.className = 'notice';
    if (!risk) {
      host.classList.add('hidden');
      return;
    }
    host.classList.toggle('warning', risk.level === 'high' || risk.level === 'medium');
    const label = el('strong', '', 'Static impact risk: ' + risk.level + ' (' + risk.score + ') ');
    host.appendChild(label);
    host.appendChild(document.createTextNode(risk.reasons.join(' ')));
    host.appendChild(el('span', 'fineprint', ' ' + risk.methodology));
  }

  function renderImpactTests(tests) {
    const list = $('impact-tests');
    list.textContent = '';
    $('impact-test-count').textContent = tests.length ? '(' + tests.length + ')' : '';
    if (tests.length === 0) {
      list.appendChild(el('li', 'muted', 'No test-related element was identified among the affected nodes.'));
      return;
    }
    for (const test of tests) {
      const item = document.createElement('li');
      const button = el('button', 'relation');
      button.type = 'button';
      button.appendChild(el('span', 'edge-badge', 'test'));
      button.appendChild(el('span', 'relation-name', test.name));
      button.appendChild(el('span', 'relation-kind', test.kind));
      button.appendChild(el('span', 'relation-file', test.filePath + ':' + test.startLine));
      if (test.confidence === 'unresolved') button.appendChild(el('span', 'badge warning', 'unresolved'));
      button.title = test.reason;
      button.addEventListener('click', () => focusNode(test.id, true));
      item.appendChild(button);
      list.appendChild(item);
    }
  }

  function renderImpactList(listId, entries, direct) {
    const list = $(listId);
    list.textContent = '';
    if (entries.length === 0) {
      list.appendChild(el('li', 'muted', direct ? 'No direct dependents found.' : 'No indirect dependents found.'));
      return;
    }
    for (const entry of entries.slice(0, 120)) {
      const item = document.createElement('li');
      const button = el('button', 'relation');
      button.type = 'button';
      button.appendChild(el('span', 'edge-badge', entry.viaEdgeType));
      button.appendChild(el('span', 'relation-name', entry.name));
      button.appendChild(el('span', 'relation-kind', entry.kind));
      button.appendChild(el('span', 'relation-file', entry.filePath + ':' + entry.startLine));
      if (entry.confidence === 'unresolved') button.appendChild(el('span', 'badge warning', 'unresolved'));
      button.addEventListener('click', () => focusNode(entry.id, true));
      item.appendChild(button);
      list.appendChild(item);
    }
    if (entries.length > 120) {
      list.appendChild(el('li', 'muted', '+' + (entries.length - 120) + ' more impacted elements'));
    }
  }

  function renderExplanations(result) {
    const list = $('impact-explanations');
    list.textContent = '';
    const explanations = Object.entries(result.explanations || {});
    if (explanations.length === 0) {
      list.appendChild(el('li', 'muted', 'No paths were recorded for these results.'));
      return;
    }
    const entries = explanations.slice(0, 40);
    for (const [nodeId, explanation] of entries) {
      const item = document.createElement('li');
      const button = el('button', 'explanation');
      button.type = 'button';
      const chain = el('span', 'path-chain');
      explanation.nodes.forEach((node, index) => {
        if (index > 0) {
          const edge = explanation.edges[index - 1];
          chain.appendChild(el('span', 'path-edge', edge ? EDGE_LABELS[edge.type] || edge.type : '→'));
        }
        chain.appendChild(el('span', 'path-node', node.name));
      });
      button.appendChild(chain);
      button.addEventListener('click', () => focusNode(nodeId, true));
      item.appendChild(button);
      list.appendChild(item);
    }
    if (explanations.length > entries.length) {
      list.appendChild(el('li', 'muted', '+' + (explanations.length - entries.length) + ' more paths'));
    }
  }

  function renderSlice(result) {
    state.slice = result;
    state.lastTab = 'slice';
    show('slice-empty', false);
    show('slice-content', true);
    $('slice-title').textContent = result.target.name;
    $('slice-direction').textContent =
      (result.direction === 'forward' ? 'Forward' : 'Backward') +
      ' slice · edge types: ' + (result.edgeTypes.join(', ') || 'none');
    $('slice-count').textContent = String(result.count);
    const list = $('slice-list');
    list.textContent = '';
    if (result.components.length === 0) {
      list.appendChild(el('li', 'muted', 'No components found along data/control edges.'));
    }
    for (const component of result.components.slice(0, 150)) {
      const item = document.createElement('li');
      const button = el('button', 'relation');
      button.type = 'button';
      button.appendChild(el('span', 'edge-badge', component.viaEdgeType));
      button.appendChild(el('span', 'relation-name', component.name));
      button.appendChild(el('span', 'relation-kind', 'depth ' + component.depth));
      button.addEventListener('click', () => focusNode(component.id, true));
      item.appendChild(button);
      list.appendChild(item);
    }
    if (!state.cy) return;
    resetOverlayClasses();
    const ids = new Set([result.target.id]);
    for (const component of result.components) ids.add(component.id);
    const edgeIds = new Set(result.edges.map((edge) => edge.id));
    state.cy.batch(() => {
      state.cy.nodes().forEach((node) => {
        if (!node.visible()) return;
        if (node.id() === result.target.id) node.addClass('overlay-target');
        else if (ids.has(node.id())) node.addClass('overlay-direct');
        else node.addClass('overlay-dim');
      });
      state.cy.edges().forEach((edge) => {
        if (edge.style('display') === 'none') return;
        if (edgeIds.has(edge.id())) edge.addClass('overlay-edge');
        else edge.addClass('overlay-dim');
      });
    });
    switchTab('slice', false);
    setBanner(
      (result.direction === 'forward' ? 'Forward' : 'Backward') + ' slice: ' + result.count +
      ' component(s).'
    );
    setStatus('Slice overlay active');
  }

  function renderTraversal(message) {
    state.traversal = message;
    if (!state.cy) return;
    resetOverlayClasses();
    const ids = new Set(message.steps.map((step) => step.id));
    const edgeIds = new Set(message.steps.map((step) => step.viaEdgeId).filter(Boolean));
    state.cy.batch(() => {
      state.cy.nodes().forEach((node) => {
        if (!node.visible()) return;
        if (node.id() === message.start.id) node.addClass('overlay-target');
        else if (ids.has(node.id())) node.addClass('overlay-direct');
        else node.addClass('overlay-dim');
      });
      state.cy.edges().forEach((edge) => {
        if (edge.style('display') === 'none') return;
        if (edgeIds.has(edge.id())) edge.addClass('overlay-edge');
        else edge.addClass('overlay-dim');
      });
    });
    renderTraversalList(message);
    switchTab('element', false);
    setBanner(
      message.label + ' of ' + message.start.name + ': ' + message.steps.length +
      ' reachable element(s)' + (message.truncated ? ' (truncated)' : '') + '.'
    );
    setStatus(message.label + ' overlay active');
  }

  function renderTraversalList(message) {
    let section = $('traversal-section');
    if (!section) {
      section = el('section', 'relations');
      section.id = 'traversal-section';
      const content = $('details-content');
      const firstRelations = content.querySelector('.relations');
      content.insertBefore(section, firstRelations || null);
    }
    section.textContent = '';
    const heading = el('h3', null, message.label);
    heading.appendChild(el('span', 'count', '(' + message.steps.length + ')'));
    section.appendChild(heading);
    const list = el('ul', 'relation-list');
    if (message.steps.length === 0) {
      list.appendChild(el('li', 'muted', 'Nothing reachable with the current edge filters.'));
    }
    for (const step of message.steps.slice(0, 100)) {
      const item = document.createElement('li');
      const button = el('button', 'relation');
      button.type = 'button';
      button.appendChild(el('span', 'edge-badge', step.viaEdgeType));
      button.appendChild(el('span', 'relation-name', step.name));
      button.appendChild(el('span', 'relation-kind', 'depth ' + step.depth));
      button.addEventListener('click', () => focusNode(step.id, true));
      item.appendChild(button);
      list.appendChild(item);
    }
    section.appendChild(list);
  }

  // ------------------------------------------------------------------- paths

  function updatePathForm() {
    $('path-source').textContent = state.pathSource ? state.pathSource.name : '—';
    $('path-target').textContent = state.pathTarget ? state.pathTarget.name : '—';
    const ready =
      state.pathSource && state.pathTarget && state.pathSource.id !== state.pathTarget.id;
    $('btn-find-path').disabled = !ready;
  }

  function wirePaths() {
    $('btn-find-path').addEventListener('click', () => {
      if (!state.pathSource || !state.pathTarget) return;
      post({
        type: 'findPath',
        sourceId: state.pathSource.id,
        targetId: state.pathTarget.id
      });
    });
  }

  function renderPaths(message) {
    switchTab('paths', false);
    const container = $('path-results');
    container.textContent = '';
    if (!message.paths || message.paths.length === 0) {
      container.appendChild(
        el(
          'p',
          'muted',
          message.truncated
            ? 'The path search reached its exploration budget before finding a path. No path was proven absent.'
            : 'No path found in the direction from source to target with the current graph.'
        )
      );
      setBanner(
        'No dependency path found from ' + message.source.name + ' to ' + message.target.name + '.' +
          (message.truncated ? ' The search was truncated by its exploration budget.' : '')
      );
      return;
    }
    container.appendChild(
      el('p', 'muted', message.paths.length + ' path(s) from ' + message.source.name + ' to ' + message.target.name)
    );
    if (message.truncated) {
      container.appendChild(
        el('p', 'muted', 'The search stopped at its exploration budget; additional paths may exist.')
      );
    }
    message.paths.forEach((path, index) => {
      const card = el('div', 'path-card');
      const chain = el('div', 'path-chain');
      path.nodes.forEach((node, position) => {
        if (position > 0) {
          const edge = path.edges[position - 1];
          chain.appendChild(el('span', 'path-edge', edge ? EDGE_LABELS[edge.type] || edge.type : '→'));
        }
        const name = el('span', 'path-node', node.name);
        name.title = node.filePath + ':' + node.startLine;
        chain.appendChild(name);
      });
      card.appendChild(chain);
      const actions = el('div', 'path-actions');
      const highlight = el('button', 'btn ghost small', 'Highlight');
      highlight.type = 'button';
      highlight.addEventListener('click', () => {
        highlightPath(path, 'Path ' + (index + 1) + ' highlighted · ' + path.edges.length + ' edge(s)');
      });
      actions.appendChild(highlight);
      card.appendChild(actions);
      container.appendChild(card);
    });
    if (message.paths[0]) {
      highlightPath(
        message.paths[0],
        'Shortest path highlighted: ' + message.paths[0].nodes.map((node) => node.name).join(' → ')
      );
      setStatus('Path overlay active');
    }
  }

  function highlightPath(path, banner) {
    if (!state.cy) return;
    resetOverlayClasses();
    const ids = new Set(path.nodes.map((node) => node.id));
    const edgeIds = new Set(path.edges.map((edge) => edge.id));
    state.cy.batch(() => {
      state.cy.nodes().forEach((node) => {
        if (!node.visible()) return;
        if (ids.has(node.id())) node.addClass('overlay-direct');
        else node.addClass('overlay-dim');
      });
      state.cy.edges().forEach((edge) => {
        if (edge.style('display') === 'none') return;
        if (edgeIds.has(edge.id())) edge.addClass('overlay-edge');
        else edge.addClass('overlay-dim');
      });
    });
    const highlightIds = new Set([...ids, ...edgeIds]);
    state.cy.fit(
      state.cy.elements().filter((element) => highlightIds.has(element.id())),
      80
    );
    setBanner(banner);
  }

  // ------------------------------------------------------------------- tabs

  function switchTab(tab, announce) {
    state.lastTab = tab;
    document.querySelectorAll('.tab').forEach((button) => {
      const active = button.dataset.tab === tab;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    document.querySelectorAll('.panel').forEach((panel) => {
      panel.classList.toggle('active', panel.dataset.panel === tab);
    });
    if (announce) setStatus('Details tab: ' + tab);
  }

  function wireTabs() {
    document.querySelectorAll('.tab').forEach((button) => {
      button.addEventListener('click', () => switchTab(button.dataset.tab, true));
    });
  }

  // ------------------------------------------------------------------ chrome

  function closeFilters() {
    const popover = $('filters');
    if (!popover.classList.contains('hidden')) {
      popover.classList.add('hidden');
      $('btn-filters').setAttribute('aria-expanded', 'false');
    }
  }

  function toggleFilters() {
    const popover = $('filters');
    const open = popover.classList.contains('hidden');
    popover.classList.toggle('hidden', !open);
    $('btn-filters').setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) {
      const first = popover.querySelector('input');
      if (first) first.focus();
    }
  }

  function wireChrome() {
    $('btn-filters').addEventListener('click', toggleFilters);
    $('btn-fit').addEventListener('click', fitVisible);
    $('btn-zoom-in').addEventListener('click', () => state.cy && state.cy.zoom({ level: state.cy.zoom() * 1.25, renderedPosition: { x: $('cy').clientWidth / 2, y: $('cy').clientHeight / 2 } }));
    $('btn-zoom-out').addEventListener('click', () => state.cy && state.cy.zoom({ level: state.cy.zoom() / 1.25, renderedPosition: { x: $('cy').clientWidth / 2, y: $('cy').clientHeight / 2 } }));
    $('btn-expand-all').addEventListener('click', () => {
      state.collapsed.clear();
      applyFilters(true);
      showToast('All containers expanded.', 'info');
    });
    $('layout').addEventListener('change', (event) => runLayout(event.target.value));
    $('btn-details-toggle').addEventListener('click', () => {
      const content = document.querySelector('.content');
      const hidden = content.classList.toggle('details-hidden');
      $('btn-details-toggle').setAttribute('aria-expanded', hidden ? 'false' : 'true');
      if (state.cy) setTimeout(() => state.cy.resize(), 180);
    });
    $('hide-external').addEventListener('change', (event) => {
      state.filters.hideExternal = event.target.checked;
      applyFilters(true);
    });
    $('btn-filters-reset').addEventListener('click', () => {
      state.filtersInitialized = false;
      state.collapsed.clear();
      initializeFilters();
      $('hide-external').checked = true;
      applyFilters(true);
      showToast('Filters reset.', 'info');
    });
    $('banner-clear').addEventListener('click', clearOverlay);
    $('btn-details-toggle').setAttribute('aria-expanded', 'true');
    updateTabAvailability();
  }

  // ------------------------------------------------------------------- init

  function init() {
    handleEmptyActions();
    wireChrome();
    wireNodeActions();
    wirePaths();
    wireSearch();
    wireTabs();
    wireKeyboard();
    applyTheme('dark');
    updatePathForm();
    setStatus('Waiting for analysis…');
    let resizeTimer;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => state.cy && state.cy.resize(), 120);
    });
    post({ type: 'ready' });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
