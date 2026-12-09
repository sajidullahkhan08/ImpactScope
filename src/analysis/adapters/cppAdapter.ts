import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { ModelBuilder, makeNodeId, projectRelative } from '../model/builder';
import {
  AnalysisDiagnostic,
  AnalysisNode,
  Confidence,
  LanguageCapabilities,
  LanguageId,
  NodeKind,
  SourceLocation
} from '../model/types';
import { AdapterOptions, AdapterResult, LanguageAnalyzer } from './types';
import { createParser, SyntaxNode, SyntaxTree } from './treeSitter';

const TYPE_NODE_TYPES = new Set([
  'primitive_type',
  'type_identifier',
  'qualified_identifier',
  'sized_type_identifier',
  'template_type',
  'struct_specifier',
  'enum_specifier',
  'union_specifier'
]);

const NON_NAME_DECLARATOR_TYPES = new Set([
  'pointer_declarator',
  'reference_declarator',
  'array_declarator',
  'parenthesized_declarator'
]);

interface CppParameter {
  name: string;
  id: string;
  typeName?: string;
}

interface CppFunction {
  id: string;
  name: string;
  qualName: string;
  kind: Extract<NodeKind, 'function' | 'method' | 'constructor'>;
  module: CppModule;
  classInfo?: CppClassInfo;
  params: CppParameter[];
  body?: SyntaxNode;
  fieldInitializers?: SyntaxNode;
  declarationNode: SyntaxNode;
}

interface CppField {
  id: string;
  name: string;
  typeName?: string;
}

interface CppClassInfo {
  id: string;
  name: string;
  qualName: string;
  kind: Extract<NodeKind, 'class' | 'struct'>;
  module: CppModule;
  declarationNode: SyntaxNode;
  fields: Map<string, CppField>;
  methodsByName: Map<string, CppFunction[]>;
  allMethods?: Map<string, CppFunction[]>;
  bases: Array<{ name: string; id?: string }>;
}

interface CppGlobal {
  id: string;
  name: string;
  typeName?: string;
}

interface CppModule {
  abspath: string;
  relpath: string;
  fileId: string;
  tree: SyntaxTree;
  globals: Map<string, CppGlobal>;
}

interface FlowContext {
  module: CppModule;
  namespace: string;
  classInfo?: CppClassInfo;
  function?: CppFunction;
  locals: Map<string, string>;
  localTypes: Map<string, string>;
  container: string;
}

interface CallResolution {
  id: string;
  confidence: Confidence;
  params: CppParameter[];
  name: string;
}

function locationOf(node: SyntaxNode, relpath: string): SourceLocation {
  return {
    filePath: relpath,
    startLine: node.startPosition.row + 1,
    startColumn: node.startPosition.column + 1,
    endLine: node.endPosition.row + 1,
    endColumn: node.endPosition.column + 1
  };
}

function cleanTypeName(text: string | undefined): string | undefined {
  if (!text) return undefined;
  let value = text.trim();
  if (!value) return undefined;
  value = value
    .replace(/\b(const|volatile|static|constexpr|mutable|typename|struct|class|enum|unsigned|signed|long|short)\b/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[*&\[\]]/g, ' ')
    .trim();
  const words = value.split(/[\s:]+/).filter(Boolean);
  const last = words[words.length - 1];
  return last || undefined;
}

function isParameter(node: SyntaxNode): boolean {
  return node.type === 'parameter_declaration' || node.type === 'optional_parameter_declaration';
}

function declaratorName(node: SyntaxNode | null | undefined): string | undefined {
  if (!node) return undefined;
  switch (node.type) {
    case 'identifier':
    case 'field_identifier':
    case 'type_identifier':
    case 'operator_name':
    case 'destructor_name':
      return node.text;
    case 'qualified_identifier': {
      const name = node.childForFieldName('name');
      return name ? name.text : node.text.split('::').pop();
    }
    case 'init_declarator': {
      const declarator = node.childForFieldName('declarator');
      return declaratorName(declarator);
    }
    default:
      break;
  }
  const declarator = node.childForFieldName('declarator');
  if (declarator) {
    return declaratorName(declarator);
  }
  for (const child of node.namedChildren) {
    const name = declaratorName(child);
    if (name) return name;
  }
  return undefined;
}

function functionDeclarator(node: SyntaxNode | null | undefined): SyntaxNode | undefined {
  if (!node) return undefined;
  if (node.type === 'function_declarator') return node;
  const declarator = node.childForFieldName('declarator');
  if (declarator) {
    const nested = functionDeclarator(declarator);
    if (nested) return nested;
  }
  for (const child of node.namedChildren) {
    const nested = functionDeclarator(child);
    if (nested) return nested;
  }
  return undefined;
}

export interface TreeSitterAdapterConfig {
  language: LanguageId;
  label: string;
  extensions: readonly string[];
  grammarFile: string;
}

export class CppAdapter implements LanguageAnalyzer {
  readonly id: LanguageId;
  readonly languages: readonly LanguageId[];
  readonly label: string;
  readonly extensions: readonly string[];
  private readonly grammarFile: string;
  private builder!: ModelBuilder;
  private modules = new Map<string, CppModule>();
  private classByQualName = new Map<string, CppClassInfo>();
  private classesByName = new Map<string, CppClassInfo[]>();
  private functionsByQualName = new Map<string, CppFunction>();
  private functionsByName = new Map<string, CppFunction[]>();
  private globalVariables = new Map<string, CppGlobal[]>();
  private diagnostics: AnalysisDiagnostic[] = [];
  private externals = new Set<string>();
  private hasFlowDiagnostics = false;

  constructor(config: TreeSitterAdapterConfig) {
    this.id = config.language;
    this.languages = [config.language];
    this.label = config.label;
    this.extensions = config.extensions;
    this.grammarFile = config.grammarFile;
  }

  supports(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    return this.extensions.some(extension => lower.endsWith(extension));
  }

  async analyzeProject(options: AdapterOptions): Promise<AdapterResult> {
    this.builder = new ModelBuilder();
    this.modules.clear();
    this.classByQualName.clear();
    this.classesByName.clear();
    this.functionsByQualName.clear();
    this.functionsByName.clear();
    this.globalVariables.clear();
    this.diagnostics = [];
    this.externals.clear();

    const files = options.files.filter(file => this.supports(file));
    const parser = await createParser(this.grammarFile);
    let failedFiles = 0;
    try {
      for (const file of files) {
        if (options.signal?.isCancellationRequested) {
          throw new Error('Analysis cancelled.');
        }
        let source: string;
        try {
          source = await fs.readFile(file, 'utf8');
        } catch (error) {
          failedFiles += 1;
          this.diagnostics.push({
            severity: 'error',
            message: `Could not read ${file}: ${(error as Error).message}`,
            code: 'IMPACTSCOPE_READ_ERROR',
            filePath: file
          });
          continue;
        }
        const relpath = projectRelative(options.projectRoot, file);
        const tree = parser.parse(source);
        const fileNode = this.builder.addFileNode(this.id, relpath);
        const module: CppModule = {
          abspath: file,
          relpath,
          fileId: fileNode?.id ?? `file:${relpath}`,
          tree,
          globals: new Map()
        };
        this.modules.set(relpath, module);
        const hasError = (tree.rootNode as unknown as { hasError?: boolean }).hasError;
        if (hasError) {
          this.diagnostics.push({
            severity: 'warning',
            message: `${relpath} contains syntax errors; the graph for this file may be incomplete.`,
            code: 'IMPACTSCOPE_PARSE_WARNING',
            filePath: relpath
          });
        }
      }

      for (const module of this.modules.values()) {
        this.collectTopLevel(module.tree.rootNode, module, '', undefined, true);
      }
      for (const module of this.modules.values()) {
        this.collectTopLevel(module.tree.rootNode, module, '', undefined, false);
      }
      this.resolveIncludes();
      this.resolveInheritance();
      for (const module of this.modules.values()) {
        for (const classInfo of this.moduleClasses(module)) {
          this.allMethods(classInfo, new Set());
        }
      }
      for (const module of this.modules.values()) {
        this.analyzeModuleFlows(module);
      }
    } finally {
      for (const module of this.modules.values()) {
        module.tree.delete?.();
      }
    }

    const finalized = this.builder.finalize({ maxNodes: options.maxNodes, maxEdges: 120000 });
    const externalCount = finalized.nodes.filter(node => node.external).length;
    this.diagnostics.push({
      severity: 'info',
      message:
        `Analyzed ${this.modules.size} ${this.label} file(s): ${finalized.nodes.length} nodes, ` +
        `${finalized.edges.length} edges, ${externalCount} external references.`,
      code: 'IMPACTSCOPE_TREE_SITTER_SUMMARY'
    });
    if (failedFiles > 0) {
      this.diagnostics.push({
        severity: 'warning',
        message: `${failedFiles} file(s) could not be read and were skipped.`,
        code: 'IMPACTSCOPE_FILE_READ_FAILURES'
      });
    }

    return {
      language: this.id,
      languages: [this.id],
      filesAnalyzed: this.modules.size,
      nodes: finalized.nodes,
      edges: finalized.edges,
      capabilities: this.capabilities(),
      diagnostics: this.diagnostics,
      unsupported: this.unsupported(),
      droppedNodes: finalized.droppedNodes,
      droppedEdges: finalized.droppedEdges
    };
  }

  private capabilities(): LanguageCapabilities {
    return {
      functions: true,
      methods: this.id === 'cpp',
      calls: true,
      crossFileCalls: true,
      variables: true,
      parameters: true,
      dataDependencies: true,
      controlDependencies: true,
      classes: this.id === 'cpp',
      inheritance: this.id === 'cpp',
      imports: true,
      slicing: 'component',
      notes: [
        'Tree-sitter provides syntax-level structure; call targets are resolved by name, scope, arity, and simple type inference.',
        'Overloads and virtual dispatch are approximated as inferred edges; macros and templates are not expanded.',
        'Data dependencies are variable-level (declaration/assignment to identifier uses), not SSA.',
        'Control dependencies are coarse: condition reads to assignments/calls in controlled regions.'
      ]
    };
  }

  private unsupported(): string[] {
    return [
      'Macro expansion and template instantiation are not analyzed.',
      'Function-pointer calls and virtual dispatch are reported as inferred or unresolved.',
      'Preprocessor conditionals are treated as regular declarations; inactive branches may appear.',
      'Expression-level aliasing and pointer analysis are not performed.'
    ];
  }

  // ------------------------------------------------------------------
  // Declarations
  // ------------------------------------------------------------------
  private collectTopLevel(
    node: SyntaxNode,
    module: CppModule,
    namespaceName: string,
    classInfo: CppClassInfo | undefined,
    typesOnly: boolean
  ): void {
    for (const child of node.namedChildren) {
      switch (child.type) {
        case 'namespace_definition': {
          const name = child.childForFieldName('name')?.text ?? '';
          const prefix = namespaceName ? `${namespaceName}::${name}` : name;
          const body = child.childForFieldName('body');
          if (body) this.collectTopLevel(body, module, prefix, undefined, typesOnly);
          break;
        }
        case 'linkage_specification': {
          const body = child.childForFieldName('body') ?? child.namedChildren.find(c => c.type === 'declaration_list');
          if (body) this.collectTopLevel(body, module, namespaceName, undefined, typesOnly);
          break;
        }
        case 'template_declaration': {
          const declaration = child.namedChildren.filter(c => c.type !== 'template_parameter_list').pop();
          if (declaration) this.collectTopLevel({ ...child, namedChildren: [declaration] } as SyntaxNode, module, namespaceName, classInfo, typesOnly);
          break;
        }
        case 'class_specifier':
        case 'struct_specifier':
        case 'union_specifier':
          this.collectClass(child, module, namespaceName, undefined, typesOnly);
          break;
        case 'enum_specifier':
          if (!typesOnly) this.collectEnum(child, module, namespaceName);
          break;
        case 'type_definition':
          this.collectTypedef(child, module, namespaceName, typesOnly);
          break;
        case 'function_definition':
          if (!typesOnly) this.collectFunctionDefinition(child, module, namespaceName, undefined);
          break;
        case 'declaration':
          if (!typesOnly) this.collectTopLevelDeclaration(child, module, namespaceName);
          break;
        default:
          break;
      }
    }
  }

  private collectTypedef(
    node: SyntaxNode,
    module: CppModule,
    namespaceName: string,
    typesOnly: boolean
  ): void {
    const struct = node.namedChildren.find(
      child => child.type === 'struct_specifier' || child.type === 'union_specifier'
    );
    const declarator = node.childForFieldName('declarator');
    const typedefName = declaratorName(declarator);
    if (struct) {
      this.collectClass(struct, module, namespaceName, typedefName, typesOnly);
    }
  }

  private collectEnum(node: SyntaxNode, module: CppModule, namespaceName: string): void {
    const name = node.childForFieldName('name')?.text;
    if (!name) return;
    const qualName = namespaceName ? `${namespaceName}::${name}` : name;
    this.addNode(
      makeNodeId(this.id, 'enum', module.relpath, qualName, node.startPosition.row + 1, node.startPosition.column + 1),
      name,
      'enum',
      module,
      node,
      namespaceName || 'global'
    );
  }

  private collectClass(
    node: SyntaxNode,
    module: CppModule,
    namespaceName: string,
    nameOverride: string | undefined,
    typesOnly: boolean
  ): void {
    const name = nameOverride ?? node.childForFieldName('name')?.text;
    if (!name) return;
    const qualName = namespaceName ? `${namespaceName}::${name}` : name;
    const kind: Extract<NodeKind, 'class' | 'struct'> =
      node.type === 'class_specifier' ? 'class' : 'struct';
    let classInfo = this.classByQualName.get(qualName);
    if (!classInfo) {
      const id = makeNodeId(
        this.id,
        kind,
        module.relpath,
        qualName,
        node.startPosition.row + 1,
        node.startPosition.column + 1
      );
      const created = this.addNode(id, name, kind, module, node, namespaceName || 'global');
      if (!created) return;
      classInfo = {
        id,
        name,
        qualName,
        kind,
        module,
        declarationNode: node,
        fields: new Map(),
        methodsByName: new Map(),
        bases: []
      };
      this.classByQualName.set(qualName, classInfo);
      const list = this.classesByName.get(name) ?? [];
      list.push(classInfo);
      this.classesByName.set(name, list);
      this.builder.addEdge({
        source: module.fileId,
        target: id,
        type: 'CONTAINS',
        confidence: 'resolved',
        location: locationOf(node, module.relpath)
      });
    }

    if (classInfo.bases.length === 0) {
      const baseClause = node.namedChildren.find(child => child.type === 'base_class_clause');
      if (baseClause) {
        for (const base of baseClause.namedChildren) {
          if (base.type === 'type_identifier' || base.type === 'qualified_identifier' || base.type === 'template_type') {
            if (!classInfo.bases.some(existing => existing.name === base.text)) {
              classInfo.bases.push({ name: base.text });
            }
          }
        }
      }
    }

    const body = node.childForFieldName('body') ?? node.namedChildren.find(child => child.type === 'field_declaration_list');
    if (body) this.collectClassBody(body, module, namespaceName, classInfo, typesOnly);
  }

  private collectClassBody(
    body: SyntaxNode,
    module: CppModule,
    namespaceName: string,
    classInfo: CppClassInfo,
    typesOnly: boolean
  ): void {
    for (const member of body.namedChildren) {
      switch (member.type) {
        case 'access_specifier':
        case 'comment':
          break;
        case 'function_definition':
          if (!typesOnly) this.collectFunctionDefinition(member, module, namespaceName, classInfo);
          break;
        case 'field_declaration':
        case 'declaration': {
          const declarator = member.childForFieldName('declarator') ?? member.namedChildren.find(c => !TYPE_NODE_TYPES.has(c.type));
          const fnDeclarator = functionDeclarator(declarator);
          if (fnDeclarator) {
            if (!typesOnly) this.collectFunctionSignature(fnDeclarator, member, module, namespaceName, classInfo);
          } else {
            const typeName = cleanTypeName(member.childForFieldName('type')?.text ?? member.text);
            const names = this.declaratorNames(member);
            for (const fieldName of names) {
              this.ensureField(classInfo, fieldName, typeName, member, module);
            }
          }
          break;
        }
        case 'class_specifier':
        case 'struct_specifier':
        case 'union_specifier':
          this.collectClass(member, module, classInfo.qualName, undefined, typesOnly);
          break;
        case 'template_declaration': {
          if (typesOnly) break;
          const declaration = member.namedChildren.filter(c => c.type !== 'template_parameter_list').pop();
          if (declaration) {
            if (declaration.type === 'function_definition') {
              this.collectFunctionDefinition(declaration, module, namespaceName, classInfo);
            } else if (declaration.type === 'declaration' || declaration.type === 'field_declaration') {
              const declarator = declaration.childForFieldName('declarator');
              const fnDeclarator = functionDeclarator(declarator);
              if (fnDeclarator) this.collectFunctionSignature(fnDeclarator, declaration, module, namespaceName, classInfo);
            }
          }
          break;
        }
        default:
          break;
      }
    }
  }

  private declaratorNames(node: SyntaxNode): string[] {
    const names: string[] = [];
    const direct = node.childForFieldName('declarator');
    if (direct) {
      const name = declaratorName(direct);
      if (name) names.push(name);
    }
    for (const child of node.namedChildren) {
      if (direct && child === direct) continue;
      if (child.type === 'identifier' || child.type === 'field_identifier' || child.type === 'init_declarator' || NON_NAME_DECLARATOR_TYPES.has(child.type)) {
        const name = declaratorName(child);
        if (name && !names.includes(name)) names.push(name);
      }
    }
    return names;
  }

  private ensureField(
    classInfo: CppClassInfo,
    name: string,
    typeName: string | undefined,
    node: SyntaxNode,
    module: CppModule
  ): CppField {
    const existing = classInfo.fields.get(name);
    if (existing) return existing;
    const id = makeNodeId(
      this.id,
      'field',
      module.relpath,
      `${classInfo.qualName}::${name}`,
      node.startPosition.row + 1,
      node.startPosition.column + 1
    );
    this.addNode(id, name, 'field', module, node, classInfo.qualName, { typeName: typeName ?? '' });
    this.builder.addEdge({
      source: classInfo.id,
      target: id,
      type: 'CONTAINS',
      confidence: 'resolved',
      location: locationOf(node, module.relpath)
    });
    const field: CppField = { id, name, typeName };
    classInfo.fields.set(name, field);
    return field;
  }

  private collectTopLevelDeclaration(node: SyntaxNode, module: CppModule, namespaceName: string): void {
    const declarator = node.childForFieldName('declarator');
    const fnDeclarator = functionDeclarator(declarator);
    if (fnDeclarator) {
      this.collectFunctionSignature(fnDeclarator, node, module, namespaceName, undefined);
      return;
    }
    const typeName = cleanTypeName(node.childForFieldName('type')?.text);
    const names = this.declaratorNames(node);
    for (const name of names) {
      if (module.globals.has(name)) continue;
      const id = makeNodeId(
        this.id,
        'variable',
        module.relpath,
        namespaceName ? `${namespaceName}::${name}` : name,
        node.startPosition.row + 1,
        node.startPosition.column + 1
      );
      this.addNode(id, name, 'variable', module, node, namespaceName || 'global', { typeName: typeName ?? '' });
      this.builder.addEdge({
        source: module.fileId,
        target: id,
        type: 'CONTAINS',
        confidence: 'resolved',
        location: locationOf(node, module.relpath)
      });
      const global: CppGlobal = { id, name, typeName };
      module.globals.set(name, global);
      const existing = this.globalVariables.get(name) ?? [];
      existing.push(global);
      this.globalVariables.set(name, existing);
    }
  }

  private collectFunctionDefinition(
    node: SyntaxNode,
    module: CppModule,
    namespaceName: string,
    classInfo: CppClassInfo | undefined
  ): CppFunction | undefined {
    const declarator = functionDeclarator(node.childForFieldName('declarator') ?? node.namedChildren.find(c => c.type === 'function_declarator'));
    if (!declarator) return undefined;
    const info = this.registerFunction(declarator, node, module, namespaceName, classInfo);
    if (!info) return undefined;
    const body = node.childForFieldName('body') ?? node.namedChildren.find(c => c.type === 'compound_statement');
    if (body) info.body = body;
    const initializers = node.namedChildren.find(c => c.type === 'field_initializer_list');
    if (initializers) info.fieldInitializers = initializers;
    return info;
  }

  private collectFunctionSignature(
    declarator: SyntaxNode,
    node: SyntaxNode,
    module: CppModule,
    namespaceName: string,
    classInfo: CppClassInfo | undefined
  ): CppFunction | undefined {
    return this.registerFunction(declarator, node, module, namespaceName, classInfo);
  }

  private registerFunction(
    declarator: SyntaxNode,
    declarationNode: SyntaxNode,
    module: CppModule,
    namespaceName: string,
    classInfo: CppClassInfo | undefined
  ): CppFunction | undefined {
    const nameNode = declarator.childForFieldName('declarator') ?? declarator.namedChildren[0];
    if (!nameNode) return undefined;
    let name = nameNode.type === 'destructor_name' ? nameNode.text : declaratorName(nameNode) ?? nameNode.text;
    if (name.startsWith('~')) {
      name = name; // keep destructor marker
    }
    let resolvedClass = classInfo;
    let qualName: string;
    if (nameNode.type === 'qualified_identifier') {
      const parts = nameNode.text.split('::');
      const shortName = parts.pop() ?? name;
      name = shortName;
      const scopeText = parts.join('::');
      resolvedClass =
        this.classByQualName.get(scopeText) ??
        this.classByQualName.get(namespaceName ? `${namespaceName}::${scopeText}` : scopeText) ??
        (this.classesByName.get(scopeText.split('::').pop() ?? '') ?? [])[0] ??
        resolvedClass;
      if (resolvedClass) {
        qualName = `${resolvedClass.qualName}::${name}`;
      } else {
        qualName = scopeText ? `${scopeText}::${name}` : name;
        if (namespaceName && !qualName.startsWith(`${namespaceName}::`)) {
          qualName = `${namespaceName}::${qualName}`;
        }
      }
    } else if (resolvedClass) {
      qualName = `${resolvedClass.qualName}::${name}`;
    } else {
      qualName = namespaceName ? `${namespaceName}::${name}` : name;
    }

    const paramsNode = declarator.childForFieldName('parameters') ?? declarator.namedChildren.find(c => c.type === 'parameter_list');
    const parameters = paramsNode ? paramsNode.namedChildren.filter(isParameter) : [];
    const arity = parameters.length;
    const isConstructor = resolvedClass !== undefined && name === resolvedClass.name;
    const kind: CppFunction['kind'] = isConstructor
      ? 'constructor'
      : resolvedClass
        ? 'method'
        : 'function';

    const lookupKey = `${qualName}/${arity}`;
    let info = resolvedClass
      ? (resolvedClass.methodsByName.get(name) ?? []).find(existing => existing.params.length === arity)
      : this.functionsByQualName.get(lookupKey);
    if (!info) {
      const id = makeNodeId(
        this.id,
        kind,
        module.relpath,
        qualName,
        declarationNode.startPosition.row + 1,
        declarationNode.startPosition.column + 1
      );
      const created = this.addNode(
        id,
        name,
        kind,
        module,
        declarationNode,
        resolvedClass?.qualName ?? (namespaceName || 'global'),
        { arity: String(arity) }
      );
      if (!created) return undefined;
      info = {
        id,
        name,
        qualName,
        kind,
        module,
        classInfo: resolvedClass,
        params: [],
        declarationNode
      };
      this.registerParameters(info, parameters, module);
      this.builder.addEdge({
        source: resolvedClass?.id ?? module.fileId,
        target: id,
        type: 'CONTAINS',
        confidence: 'resolved',
        location: locationOf(declarationNode, module.relpath)
      });
      if (resolvedClass) {
        const list = resolvedClass.methodsByName.get(name) ?? [];
        list.push(info);
        resolvedClass.methodsByName.set(name, list);
      } else {
        this.functionsByQualName.set(lookupKey, info);
      }
      const byName = this.functionsByName.get(name) ?? [];
      byName.push(info);
      this.functionsByName.set(name, byName);
    }
    if (!info.body && declarationNode.type === 'function_definition') {
      const body = declarationNode.childForFieldName('body');
      if (body) info.body = body;
    }
    return info;
  }

  private registerParameters(functionInfo: CppFunction, parameters: SyntaxNode[], module: CppModule): void {
    for (const parameter of parameters) {
      const name = declaratorName(parameter.childForFieldName('declarator') ?? parameter.namedChildren.find(isParameter) ?? parameter);
      if (!name || name === 'void') continue;
      const typeName = cleanTypeName(parameter.childForFieldName('type')?.text);
      const id = makeNodeId(
        this.id,
        'parameter',
        module.relpath,
        `${functionInfo.qualName}::${name}`,
        parameter.startPosition.row + 1,
        parameter.startPosition.column + 1
      );
      this.addNode(id, name, 'parameter', module, parameter, functionInfo.qualName, { typeName: typeName ?? '' });
      this.builder.addEdge({
        source: functionInfo.id,
        target: id,
        type: 'CONTAINS',
        confidence: 'resolved',
        location: locationOf(parameter, module.relpath)
      });
      functionInfo.params.push({ name, id, typeName });
    }
  }

  private addNode(
    id: string,
    name: string,
    kind: NodeKind,
    module: CppModule,
    node: SyntaxNode,
    scope: string,
    metadata?: Record<string, string>
  ): AnalysisNode | undefined {
    return this.builder.addNode({
      id,
      name,
      kind,
      language: this.id,
      filePath: module.relpath,
      scope,
      location: locationOf(node, module.relpath),
      metadata
    });
  }

  // ------------------------------------------------------------------
  // Resolution
  // ------------------------------------------------------------------
  private moduleClasses(module: CppModule): CppClassInfo[] {
    const result: CppClassInfo[] = [];
    for (const classInfo of this.classByQualName.values()) {
      if (classInfo.module === module) result.push(classInfo);
    }
    return result;
  }

  private resolveIncludes(): void {
    for (const module of this.modules.values()) {
      const visit = (node: SyntaxNode): void => {
        if (node.type === 'preproc_include') {
          const pathNode = node.childForFieldName('path') ?? node.namedChildren[0];
          const raw = pathNode?.text;
          if (raw) {
            const includeName = raw.replace(/^["<]|[">]$/g, '');
            const target = this.resolveIncludePath(module, includeName);
            if (target) {
              this.builder.addEdge({
                source: module.fileId,
                target: target.fileId,
                type: 'IMPORTS',
                confidence: 'resolved',
                location: locationOf(node, module.relpath),
                metadata: { include: includeName }
              });
            }
          }
        }
        for (const child of node.namedChildren) {
          if (node.type === 'preproc_include') continue;
          visit(child);
        }
      };
      visit(module.tree.rootNode);
    }
  }

  private resolveIncludePath(from: CppModule, includeName: string): CppModule | undefined {
    const normalized = includeName.replace(/\\/g, '/');
    const direct = path.posix.normalize(path.posix.join(path.posix.dirname(from.relpath), normalized));
    const candidates = [direct, normalized];
    for (const candidate of candidates) {
      const module = this.modules.get(candidate);
      if (module) return module;
    }
    const matches = Array.from(this.modules.values()).filter(
      module => module.relpath.endsWith(`/${normalized}`) || path.posix.basename(module.relpath) === path.posix.basename(normalized)
    );
    return matches.length === 1 ? matches[0] : undefined;
  }

  private resolveInheritance(): void {
    for (const classInfo of this.classByQualName.values()) {
      for (const base of classInfo.bases) {
        const baseClass =
          this.classByQualName.get(base.name) ??
          this.classByQualName.get(`${classInfo.qualName.split('::').slice(0, -1).join('::')}::${base.name}`) ??
          (this.classesByName.get(base.name.split('::').pop() ?? '') ?? [])[0];
        if (baseClass) {
          base.id = baseClass.id;
          this.builder.addEdge({
            source: classInfo.id,
            target: baseClass.id,
            type: 'INHERITS',
            confidence: base.name.includes('::') ? 'resolved' : 'inferred',
            location: locationOf(classInfo.declarationNode, classInfo.module.relpath)
          });
        }
      }
    }
  }

  private allMethods(classInfo: CppClassInfo, seen: Set<string>): Map<string, CppFunction[]> {
    if (classInfo.allMethods) return classInfo.allMethods;
    if (seen.has(classInfo.id)) return new Map();
    seen.add(classInfo.id);
    const merged = new Map<string, CppFunction[]>();
    for (const [name, methods] of classInfo.methodsByName) {
      merged.set(name, [...methods]);
    }
    for (const base of classInfo.bases) {
      const baseClass = base.id ? this.classList().find(candidate => candidate.id === base.id) : undefined;
      if (!baseClass) continue;
      for (const [name, methods] of this.allMethods(baseClass, seen)) {
        const existing = merged.get(name) ?? [];
        for (const method of methods) {
          if (!existing.some(candidate => candidate.params.length === method.params.length)) {
            existing.push(method);
          }
        }
        merged.set(name, existing);
      }
    }
    classInfo.allMethods = merged;
    return merged;
  }

  private classList(): CppClassInfo[] {
    return Array.from(this.classByQualName.values());
  }

  private lookupClass(typeName: string | undefined): CppClassInfo | undefined {
    if (!typeName) return undefined;
    const short = typeName.split('::').pop() ?? typeName;
    return (
      this.classByQualName.get(typeName) ??
      (this.classesByName.get(short) ?? [])[0]
    );
  }

  private pickMethod(className: CppClassInfo | undefined, name: string, arity: number): CppFunction | undefined {
    if (!className) return undefined;
    const methods = (className.allMethods ?? className.methodsByName).get(name) ?? [];
    if (methods.length === 0) {
      return (className.methodsByName.get(`~${name}`) ?? [])[0];
    }
    return methods.find(method => method.params.length === arity) ?? methods[0];
  }

  private resolveFreeFunction(name: string, arity: number, namespaceName: string): CppFunction | undefined {
    const qualified = namespaceName ? `${namespaceName}::${name}` : name;
    return (
      this.functionsByQualName.get(`${qualified}/${arity}`) ??
      this.functionsByQualName.get(`${name}/${arity}`) ??
      (this.functionsByName.get(name) ?? []).find(fn => fn.params.length === arity) ??
      (this.functionsByName.get(name) ?? [])[0]
    );
  }

  private external(name: string, module: CppModule, node: SyntaxNode, kind: NodeKind = 'function'): string | undefined {
    const clean = name.replace(/\s+/g, ' ').slice(0, 120);
    if (!clean || this.externals.size >= 400) return undefined;
    const created = this.builder.externalNode(
      this.id,
      clean,
      kind,
      module.relpath,
      node.startPosition.row + 1
    );
    if (created) this.externals.add(clean);
    return created?.id;
  }

  // ------------------------------------------------------------------
  // Flow analysis
  // ------------------------------------------------------------------
  private analyzeModuleFlows(module: CppModule): void {
    for (const classInfo of this.moduleClasses(module)) {
      for (const methods of classInfo.methodsByName.values()) {
        for (const method of methods) {
          // An out-of-class definition lives in `method.module`, which can differ
          // from the module that declares the class. Locals must be attributed to
          // the definition file, not the header.
          if (method.body) this.analyzeFunction(method, method.module);
        }
      }
    }
    for (const fn of this.functionsByName.values()) {
      for (const info of fn) {
        if (info.module === module && !info.classInfo && info.body) {
          this.analyzeFunction(info, module);
        }
      }
    }
    for (const child of module.tree.rootNode.namedChildren) {
      if (child.type === 'declaration') {
        this.analyzeGlobalDeclaration(child, module);
      } else if (child.type === 'namespace_definition') {
        const body = child.childForFieldName('body');
        if (body) {
          for (const inner of body.namedChildren) {
            if (inner.type === 'declaration') this.analyzeGlobalDeclaration(inner, module);
          }
        }
      }
    }
  }

  private analyzeFunction(functionInfo: CppFunction, module: CppModule): void {
    const namespaceName = functionInfo.qualName.includes('::')
      ? functionInfo.qualName.split('::').slice(0, -1).join('::')
      : '';
    const locals = new Map<string, string>();
    const localTypes = new Map<string, string>();
    for (const parameter of functionInfo.params) {
      locals.set(parameter.name, parameter.id);
      if (parameter.typeName) localTypes.set(parameter.name, parameter.typeName);
    }
    const context: FlowContext = {
      module,
      namespace: functionInfo.classInfo ? '' : namespaceName,
      classInfo: functionInfo.classInfo,
      function: functionInfo,
      locals,
      localTypes,
      container: functionInfo.id
    };
    if (functionInfo.fieldInitializers) {
      this.analyzeFieldInitializers(functionInfo.fieldInitializers, context);
    }
    if (functionInfo.body) {
      this.walkFlow(functionInfo.body, context);
    }
  }

  private analyzeFieldInitializers(initializers: SyntaxNode, context: FlowContext): void {
    for (const initializer of initializers.namedChildren) {
      if (initializer.type !== 'field_initializer') continue;
      const target = initializer.namedChildren[0];
      const args = initializer.namedChildren.find(child => child.type === 'argument_list');
      if (!target) continue;
      const targetName = target.text;
      if (context.classInfo) {
        const field = this.resolveFieldByName(context.classInfo, targetName);
        if (field && args) {
          for (const read of this.readsOf(args, context)) {
            this.builder.addEdge({
              source: read,
              target: field.id,
              type: 'DATA_DEPENDENCY',
              confidence: 'inferred',
              location: locationOf(initializer, context.module.relpath),
              metadata: { relationship: 'constructor-initializer' }
            });
          }
        }
        if (!field) {
          const baseClass = this.lookupClass(targetName);
          if (baseClass) {
            this.builder.addEdge({
              source: context.container,
              target: baseClass.id,
              type: 'CALLS',
              confidence: 'inferred',
              location: locationOf(initializer, context.module.relpath),
              metadata: { callee: baseClass.name, relationship: 'base-constructor' }
            });
          }
        }
      }
      if (args) {
        for (const arg of args.namedChildren) this.walkFlow(arg, context);
      }
    }
  }

  private analyzeGlobalDeclaration(node: SyntaxNode, module: CppModule): void {
    const declarator = node.childForFieldName('declarator');
    if (functionDeclarator(declarator)) return;
    const context: FlowContext = {
      module,
      namespace: '',
      locals: new Map(),
      localTypes: new Map(),
      container: module.fileId
    };
    this.handleDeclaration(node, context);
  }

  private walkFlow(node: SyntaxNode, context: FlowContext): void {
    switch (node.type) {
      case 'function_definition':
      case 'class_specifier':
      case 'struct_specifier':
      case 'namespace_definition':
      case 'lambda_expression':
      case 'template_declaration':
        return;
      case 'declaration':
        this.handleDeclaration(node, context);
        return;
      case 'assignment_expression':
        this.handleAssignment(node, context);
        return;
      case 'update_expression': {
        for (const read of this.readsOf(node, context)) {
          this.builder.addEdge({
            source: read,
            target: read,
            type: 'DATA_DEPENDENCY',
            confidence: 'inferred',
            metadata: { relationship: 'increment' }
          });
        }
        break;
      }
      case 'return_statement': {
        if (context.function) {
          const expression = node.namedChildren[0];
          if (expression) {
            for (const read of this.readsOf(expression, context)) {
              this.builder.addEdge({
                source: read,
                target: context.function.id,
                type: 'DATA_DEPENDENCY',
                confidence: 'inferred',
                location: locationOf(node, context.module.relpath),
                metadata: { relationship: 'return-value-source' }
              });
            }
          }
        }
        break;
      }
      case 'call_expression':
        this.handleCall(node, context);
        break;
      case 'new_expression':
        this.handleNew(node, context);
        break;
      case 'if_statement':
        this.addControl(node, context, 'condition', ['consequence', 'alternative']);
        break;
      case 'while_statement':
        this.addControl(node, context, 'condition', ['body']);
        break;
      case 'do_statement':
        this.addControl(node, context, 'condition', ['body']);
        break;
      case 'for_statement': {
        const condition = node.childForFieldName('condition');
        const body = node.childForFieldName('body');
        if (condition && body) this.controlEdges(condition, [body], context, node);
        break;
      }
      case 'switch_statement':
        this.addControl(node, context, 'condition', ['body']);
        break;
      default:
        break;
    }
    for (const child of node.namedChildren) {
      if (node.type === 'call_expression' && child === node.childForFieldName('function')) continue;
      if (node.type === 'new_expression' && (child === node.childForFieldName('type') || child.type === 'type_identifier')) continue;
      this.walkFlow(child, context);
    }
  }

  private addControl(node: SyntaxNode, context: FlowContext, conditionField: string, bodyFields: string[]): void {
    const condition = node.childForFieldName(conditionField) ?? node.namedChildren[0];
    const bodies: SyntaxNode[] = [];
    for (const field of bodyFields) {
      const body = node.childForFieldName(field);
      if (body) bodies.push(body);
    }
    if (!condition || bodies.length === 0) return;
    this.controlEdges(condition, bodies, context, node);
  }

  private controlEdges(
    condition: SyntaxNode,
    bodies: SyntaxNode[],
    context: FlowContext,
    owner: SyntaxNode
  ): void {
    const reads = Array.from(this.readsOf(condition, context));
    if (reads.length === 0) return;
    const targets = new Set<string>();
    for (const body of bodies) this.collectControlTargets(body, context, targets);
    let count = 0;
    for (const read of reads) {
      for (const target of targets) {
        if (read === target) continue;
        this.builder.addEdge({
          source: read,
          target,
          type: 'CONTROL_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(owner, context.module.relpath),
          metadata: { relationship: 'coarse-control-dependence' }
        });
        count += 1;
        if (count >= 40) return;
      }
    }
  }

  private collectControlTargets(node: SyntaxNode, context: FlowContext, targets: Set<string>): void {
    if (node.type === 'function_definition' || node.type === 'class_specifier' || node.type === 'lambda_expression') return;
    if (node.type === 'assignment_expression') {
      const left = node.childForFieldName('left') ?? node.namedChildren[0];
      if (left) {
        const target = this.resolveAssignmentTarget(left, context, false);
        if (target) targets.add(target);
      }
    } else if (node.type === 'declaration') {
      for (const name of this.declaratorNames(node)) {
        const existing = context.locals.get(name);
        if (existing) targets.add(existing);
      }
    } else if (node.type === 'call_expression') {
      const resolution = this.resolveCallee(node, context);
      if (resolution) targets.add(resolution.id);
    } else if (node.type === 'new_expression') {
      const resolution = this.resolveNewTarget(node, context);
      if (resolution) targets.add(resolution.id);
    }
    for (const child of node.namedChildren) this.collectControlTargets(child, context, targets);
  }

  private handleDeclaration(node: SyntaxNode, context: FlowContext): void {
    const declarator = node.childForFieldName('declarator') ?? node.namedChildren.find(c => !TYPE_NODE_TYPES.has(c.type));
    const typeName = cleanTypeName(node.childForFieldName('type')?.text);
    if (declarator && context.function && this.handleConstructionDeclaration(node, declarator, typeName, context)) {
      return;
    }
    const targets: string[] = [];
    if (declarator) {
      if (declarator.type === 'init_declarator') {
        const name = declaratorName(declarator.childForFieldName('declarator'));
        if (name) {
          const target = this.ensureVariable(name, context, node, typeName);
          if (target) targets.push(target);
          const value = declarator.childForFieldName('value') ?? declarator.namedChildren[declarator.namedChildren.length - 1];
          if (value && value !== declarator.childForFieldName('declarator')) {
            if (value.type === 'argument_list') {
              this.constructorCall(value, typeName, context, node);
            } else {
              this.handleInitializer(value, targets, context, node);
            }
          }
        }
      } else if (!functionDeclarator(declarator)) {
        for (const name of this.declaratorNames(node)) {
          const target = this.ensureVariable(name, context, node, typeName);
          if (target) targets.push(target);
        }
      }
    }
    for (const init of node.namedChildren.filter(child => child.type === 'init_declarator')) {
      if (init === declarator) continue;
      const name = declaratorName(init.childForFieldName('declarator'));
      if (!name) continue;
      const target = this.ensureVariable(name, context, node, typeName);
      const value = init.childForFieldName('value');
      if (target && value) this.handleInitializer(value, [target], context, node);
    }
  }

  /**
   * `Circle circle(radius);` is ambiguous: the grammar parses it as a function
   * declaration whose parameter is the unnamed type `radius`. Inside a function
   * body, when the declared type is a known class and every "parameter" is
   * unnamed, treat it as object construction.
   */
  private handleConstructionDeclaration(
    node: SyntaxNode,
    declarator: SyntaxNode,
    typeName: string | undefined,
    context: FlowContext
  ): boolean {
    if (declarator.type !== 'function_declarator') return false;
    const classInfo = this.lookupClass(typeName);
    if (!classInfo) return false;
    const paramsNode = declarator.childForFieldName('parameters') ?? declarator.namedChildren.find(c => c.type === 'parameter_list');
    const pseudoParameters = paramsNode ? paramsNode.namedChildren.filter(isParameter) : [];
    if (pseudoParameters.length === 0) return false;
    const argumentNames: string[] = [];
    for (const pseudo of pseudoParameters) {
      const nestedDeclarator = pseudo.childForFieldName('declarator');
      if (nestedDeclarator) return false;
      const typeNode = pseudo.childForFieldName('type') ?? pseudo.namedChildren[0];
      if (!typeNode) return false;
      argumentNames.push(typeNode.text);
    }
    const name = declaratorName(declarator.childForFieldName('declarator'));
    if (!name) return false;
    const target = this.ensureVariable(name, context, node, typeName);
    this.builder.addEdge({
      source: context.container,
      target: classInfo.id,
      type: 'CALLS',
      confidence: 'resolved',
      location: locationOf(node, context.module.relpath),
      metadata: { callee: classInfo.name, relationship: 'constructor' }
    });
    const constructor = this.pickMethod(classInfo, classInfo.name, argumentNames.length);
    if (constructor) {
      argumentNames.forEach((argumentName, index) => {
        const read = this.resolveVariable(argumentName, context);
        const parameter = constructor.params[index];
        if (read && parameter) {
          this.builder.addEdge({
            source: read,
            target: parameter.id,
            type: 'DATA_DEPENDENCY',
            confidence: 'inferred',
            location: locationOf(node, context.module.relpath),
            metadata: { relationship: 'argument', index: String(index) }
          });
        }
      });
    }
    if (target) {
      for (const argumentName of argumentNames) {
        const read = this.resolveVariable(argumentName, context);
        if (read) {
          this.builder.addEdge({
            source: read,
            target,
            type: 'DATA_DEPENDENCY',
            confidence: 'inferred',
            location: locationOf(node, context.module.relpath),
            metadata: { relationship: 'constructor-argument' }
          });
        }
      }
    }
    return true;
  }

  private ensureVariable(
    name: string,
    context: FlowContext,
    node: SyntaxNode,
    typeName: string | undefined
  ): string | undefined {
    if (context.function) {
      const existing = context.locals.get(name) ?? findParameter(context, name);
      if (existing) {
        if (typeName) context.localTypes.set(name, typeName);
        return existing;
      }
      const id = makeNodeId(
        this.id,
        'variable',
        context.module.relpath,
        `${context.function.qualName}::${name}`,
        node.startPosition.row + 1,
        node.startPosition.column + 1
      );
      this.addNode(id, name, 'variable', context.module, node, context.function.qualName, { typeName: typeName ?? '' });
      this.builder.addEdge({
        source: context.function.id,
        target: id,
        type: 'CONTAINS',
        confidence: 'resolved',
        location: locationOf(node, context.module.relpath)
      });
      context.locals.set(name, id);
      if (typeName) context.localTypes.set(name, typeName);
      return id;
    }
    const existing = context.module.globals.get(name);
    if (existing) {
      if (typeName) existing.typeName = typeName;
      return existing.id;
    }
    const id = makeNodeId(
      this.id,
      'variable',
      context.module.relpath,
      name,
      node.startPosition.row + 1,
      node.startPosition.column + 1
    );
    this.addNode(id, name, 'variable', context.module, node, 'global', { typeName: typeName ?? '' });
    this.builder.addEdge({
      source: context.module.fileId,
      target: id,
      type: 'CONTAINS',
      confidence: 'resolved',
      location: locationOf(node, context.module.relpath)
    });
    const global: CppGlobal = { id, name, typeName };
    context.module.globals.set(name, global);
    const list = this.globalVariables.get(name) ?? [];
    list.push(global);
    this.globalVariables.set(name, list);
    return id;
  }

  private handleInitializer(
    value: SyntaxNode,
    targets: string[],
    context: FlowContext,
    owner: SyntaxNode
  ): void {
    const reads = this.readsOf(value, context);
    for (const read of reads) {
      for (const target of targets) {
        if (read === target) continue;
        this.builder.addEdge({
          source: read,
          target,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(owner, context.module.relpath),
          metadata: { relationship: 'initializer' }
        });
      }
    }
    for (const call of this.callTargets(value, context)) {
      for (const target of targets) {
        this.builder.addEdge({
          source: call,
          target,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(owner, context.module.relpath),
          metadata: { relationship: 'return-value' }
        });
      }
    }
    this.walkFlow(value, context);
  }

  private handleAssignment(node: SyntaxNode, context: FlowContext): void {
    const left = node.childForFieldName('left') ?? node.namedChildren[0];
    const right = node.childForFieldName('right') ?? node.namedChildren[1];
    if (!left || !right) return;
    const target = this.resolveAssignmentTarget(left, context, true);
    if (target) {
      for (const read of this.readsOf(right, context)) {
        if (read === target) continue;
        this.builder.addEdge({
          source: read,
          target,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(node, context.module.relpath),
          metadata: { relationship: 'assignment' }
        });
      }
      for (const call of this.callTargets(right, context)) {
        this.builder.addEdge({
          source: call,
          target,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(node, context.module.relpath),
          metadata: { relationship: 'return-value' }
        });
      }
    }
    this.walkFlow(right, context);
    if (left.type === 'subscript_expression') this.walkFlow(left, context);
  }

  private resolveAssignmentTarget(
    left: SyntaxNode,
    context: FlowContext,
    create: boolean
  ): string | undefined {
    if (left.type === 'identifier') {
      const existing = this.resolveVariable(left.text, context);
      if (existing) return existing;
      if (create) return this.ensureVariable(left.text, context, left, undefined);
      return undefined;
    }
    if (left.type === 'field_expression') {
      const field = this.resolveFieldExpression(left, context);
      return field?.id;
    }
    if (left.type === 'pointer_expression' || left.type === 'unary_expression') {
      const inner = left.namedChildren[0];
      if (inner) return this.resolveAssignmentTarget(inner, context, create);
    }
    return undefined;
  }

  private resolveVariable(name: string, context: FlowContext): string | undefined {
    if (!name || name === 'this') return undefined;
    const local = context.locals.get(name) ?? findParameter(context, name);
    if (local) return local;
    const classField = context.classInfo ? this.resolveFieldByName(context.classInfo, name) : undefined;
    if (classField) return classField.id;
    const global = context.module.globals.get(name);
    if (global) return global.id;
    const projectGlobals = this.globalVariables.get(name);
    if (projectGlobals && projectGlobals.length === 1) return projectGlobals[0]!.id;
    return undefined;
  }

  private resolveFieldByName(classInfo: CppClassInfo, name: string): CppField | undefined {
    const direct = classInfo.fields.get(name);
    if (direct) return direct;
    for (const base of classInfo.bases) {
      const baseClass = base.id ? this.classList().find(candidate => candidate.id === base.id) : this.lookupClass(base.name);
      if (baseClass) {
        const field = this.resolveFieldByName(baseClass, name);
        if (field) return field;
      }
    }
    return undefined;
  }

  private resolveFieldExpression(node: SyntaxNode, context: FlowContext): CppField | undefined {
    const argument = node.childForFieldName('argument') ?? node.namedChildren[0];
    const fieldNode = node.childForFieldName('field') ?? node.namedChildren[node.namedChildren.length - 1];
    const fieldName = fieldNode?.text;
    if (!argument || !fieldName) return undefined;
    if (argument.text === 'this' || argument.text === '*this' || argument.text === '(*this)') {
      return context.classInfo ? this.resolveFieldByName(context.classInfo, fieldName) : undefined;
    }
    const typeName = this.inferTypeName(argument, context);
    const classInfo = this.lookupClass(typeName);
    if (classInfo) {
      return this.resolveFieldByName(classInfo, fieldName);
    }
    return undefined;
  }

  private inferTypeName(node: SyntaxNode, context: FlowContext): string | undefined {
    if (node.type === 'identifier') {
      if (node.text === 'this') return context.classInfo?.name;
      return context.localTypes.get(node.text) ??
        (context.classInfo ? this.resolveFieldByName(context.classInfo, node.text)?.typeName : undefined) ??
        context.module.globals.get(node.text)?.typeName ??
        (this.globalVariables.get(node.text)?.length === 1 ? this.globalVariables.get(node.text)?.[0]?.typeName : undefined);
    }
    if (node.type === 'field_expression') {
      const argument = node.childForFieldName('argument') ?? node.namedChildren[0];
      const fieldNode = node.childForFieldName('field') ?? node.namedChildren[node.namedChildren.length - 1];
      if (!argument || !fieldNode) return undefined;
      if (argument.text === 'this' || argument.text === '*this') {
        return context.classInfo ? this.resolveFieldByName(context.classInfo, fieldNode.text)?.typeName : undefined;
      }
      const ownerType = this.inferTypeName(argument, context);
      const ownerClass = this.lookupClass(ownerType);
      return ownerClass ? this.resolveFieldByName(ownerClass, fieldNode.text)?.typeName : undefined;
    }
    if (node.type === 'new_expression') {
      return cleanTypeName(node.childForFieldName('type')?.text ?? node.namedChildren[0]?.text);
    }
    if (node.type === 'call_expression') {
      const resolution = this.resolveCallee(node, context);
      if (!resolution) return undefined;
      return this.classList().find(classInfo => classInfo.id === resolution.id)?.name;
    }
    if (node.type === 'parenthesized_expression') {
      const inner = node.namedChildren[0];
      return inner ? this.inferTypeName(inner, context) : undefined;
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // Calls and reads
  // ------------------------------------------------------------------
  private handleCall(node: SyntaxNode, context: FlowContext): void {
    const resolution = this.resolveCallee(node, context);
    const args = node.childForFieldName('arguments') ?? node.namedChildren.find(child => child.type === 'argument_list');
    if (resolution) {
      this.builder.addEdge({
        source: context.container,
        target: resolution.id,
        type: 'CALLS',
        confidence: resolution.confidence,
        location: locationOf(node, context.module.relpath),
        metadata: { callee: resolution.name }
      });
      if (args) this.argumentData(args, resolution.params, context);
    }
    if (args) {
      for (const argument of args.namedChildren) {
        this.walkFlow(argument, context);
      }
    }
  }

  private handleNew(node: SyntaxNode, context: FlowContext): void {
    const resolution = this.resolveNewTarget(node, context);
    if (resolution) {
      this.builder.addEdge({
        source: context.container,
        target: resolution.id,
        type: 'CALLS',
        confidence: resolution.confidence,
        location: locationOf(node, context.module.relpath),
        metadata: { callee: resolution.name, relationship: 'constructor' }
      });
      const args = node.namedChildren.find(child => child.type === 'argument_list');
      if (args) this.argumentData(args, resolution.params, context);
    }
    const args = node.namedChildren.find(child => child.type === 'argument_list');
    if (args) {
      for (const argument of args.namedChildren) this.walkFlow(argument, context);
    }
  }

  private constructorCall(
    args: SyntaxNode,
    typeName: string | undefined,
    context: FlowContext,
    owner: SyntaxNode
  ): void {
    const classInfo = this.lookupClass(typeName);
    if (!classInfo) return;
    this.builder.addEdge({
      source: context.container,
      target: classInfo.id,
      type: 'CALLS',
      confidence: 'resolved',
      location: locationOf(owner, context.module.relpath),
      metadata: { callee: classInfo.name, relationship: 'constructor' }
    });
    const constructor = this.pickMethod(classInfo, classInfo.name, args.namedChildren.length) ?? this.pickMethod(classInfo, `~${classInfo.name}`, args.namedChildren.length);
    if (constructor) this.argumentData(args, constructor.params, context);
    for (const argument of args.namedChildren) this.walkFlow(argument, context);
  }

  private resolveNewTarget(node: SyntaxNode, context: FlowContext): CallResolution | undefined {
    const typeNode = node.childForFieldName('type') ?? node.namedChildren[0];
    const typeName = cleanTypeName(typeNode?.text);
    const classInfo = this.lookupClass(typeName);
    if (!classInfo) return undefined;
    const args = node.namedChildren.find(child => child.type === 'argument_list');
    const constructor = args ? this.pickMethod(classInfo, classInfo.name, args.namedChildren.length) : undefined;
    return {
      id: classInfo.id,
      confidence: 'resolved',
      params: constructor?.params ?? [],
      name: classInfo.name
    };
  }

  private resolveCallee(node: SyntaxNode, context: FlowContext): CallResolution | undefined {
    const callee = node.childForFieldName('function') ?? node.namedChildren[0];
    const args = node.childForFieldName('arguments') ?? node.namedChildren.find(child => child.type === 'argument_list');
    const arity = args ? args.namedChildren.length : 0;
    if (!callee) return undefined;
    if (callee.type === 'identifier' || callee.type === 'type_identifier') {
      const name = callee.text;
      const classInfo = this.lookupClass(name);
      if (classInfo && callee.type === 'type_identifier') {
        const constructor = this.pickMethod(classInfo, classInfo.name, arity);
        return { id: classInfo.id, confidence: 'resolved', params: constructor?.params ?? [], name };
      }
      const method = this.pickMethod(context.classInfo, name, arity);
      if (method) {
        return { id: method.id, confidence: 'resolved', params: method.params, name };
      }
      const free = this.resolveFreeFunction(name, arity, context.namespace);
      if (free) {
        return { id: free.id, confidence: free.params.length === arity ? 'resolved' : 'inferred', params: free.params, name };
      }
      if (classInfo) {
        const constructor = this.pickMethod(classInfo, classInfo.name, arity);
        return { id: classInfo.id, confidence: 'inferred', params: constructor?.params ?? [], name };
      }
      const external = this.external(name, context.module, node);
      return external ? { id: external, confidence: 'unresolved', params: [], name } : undefined;
    }
    if (callee.type === 'field_expression') {
      const argument = callee.childForFieldName('argument') ?? callee.namedChildren[0];
      const fieldNode = callee.childForFieldName('field') ?? callee.namedChildren[callee.namedChildren.length - 1];
      const name = fieldNode?.text ?? '';
      if (!argument) return undefined;
      if (argument.text === 'this' || argument.text === '*this') {
        const method = this.pickMethod(context.classInfo, name, arity);
        if (method) return { id: method.id, confidence: 'resolved', params: method.params, name };
      }
      const typeName = this.inferTypeName(argument, context);
      const owner = this.lookupClass(typeName);
      const method = this.pickMethod(owner, name, arity);
      if (method) return { id: method.id, confidence: typeName ? 'resolved' : 'inferred', params: method.params, name };
      const candidates = this.functionsByName.get(name) ?? [];
      if (candidates.length === 1) {
        return { id: candidates[0]!.id, confidence: 'inferred', params: candidates[0]!.params, name };
      }
      const external = this.external(name, context.module, node);
      return external ? { id: external, confidence: 'unresolved', params: [], name } : undefined;
    }
    if (callee.type === 'qualified_identifier') {
      const parts = callee.text.split('::').filter(Boolean);
      const name = parts.pop() ?? callee.text;
      const scopeText = parts.join('::');
      const classInfo =
        this.classByQualName.get(scopeText) ??
        this.classByQualName.get(context.namespace ? `${context.namespace}::${scopeText}` : scopeText) ??
        this.lookupClass(scopeText);
      const method = this.pickMethod(classInfo, name, arity);
      if (method) return { id: method.id, confidence: 'resolved', params: method.params, name };
      const free = this.functionsByQualName.get(`${callee.text}/${arity}`) ??
        this.functionsByQualName.get(`${context.namespace ? `${context.namespace}::${callee.text}` : callee.text}/${arity}`);
      if (free) return { id: free.id, confidence: 'resolved', params: free.params, name };
      const fallback = this.resolveFreeFunction(name, arity, scopeText || context.namespace);
      if (fallback) return { id: fallback.id, confidence: 'inferred', params: fallback.params, name };
      const external = this.external(callee.text, context.module, node);
      return external ? { id: external, confidence: 'unresolved', params: [], name } : undefined;
    }
    if (callee.type === 'template_function' || callee.type === 'template_method') {
      const nameNode = callee.namedChildren[0];
      if (nameNode) {
        const synthetic: SyntaxNode = { ...callee, type: 'identifier', text: nameNode.text };
        return this.resolveCallee({ ...node, childForFieldName: (field: string) => (field === 'function' ? synthetic : node.childForFieldName(field)) } as SyntaxNode, context);
      }
      return undefined;
    }
    const external = this.external(callee.text, context.module, node);
    return external ? { id: external, confidence: 'unresolved', params: [], name: callee.text } : undefined;
  }

  private argumentData(args: SyntaxNode, params: CppParameter[], context: FlowContext): void {
    const values = args.namedChildren;
    for (let index = 0; index < values.length && index < params.length; index += 1) {
      const argument = values[index]!;
      const parameter = params[index]!;
      for (const read of this.readsOf(argument, context)) {
        this.builder.addEdge({
          source: read,
          target: parameter.id,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(argument, context.module.relpath),
          metadata: { relationship: 'argument', index: String(index) }
        });
      }
    }
  }

  private callTargets(node: SyntaxNode, context: FlowContext): string[] {
    const targets: string[] = [];
    const visit = (child: SyntaxNode): void => {
      if (child.type === 'call_expression') {
        const resolution = this.resolveCallee(child, context);
        if (resolution) targets.push(resolution.id);
      } else if (child.type === 'new_expression') {
        const resolution = this.resolveNewTarget(child, context);
        if (resolution) targets.push(resolution.id);
      } else if (child.type === 'lambda_expression' || child.type === 'function_definition') {
        return;
      }
      for (const nested of child.namedChildren) visit(nested);
    };
    visit(node);
    return targets;
  }

  private readsOf(node: SyntaxNode, context: FlowContext): Set<string> {
    const reads = new Set<string>();
    this.collectReads(node, context, reads);
    for (const read of reads) {
      if (read !== context.container) {
        this.builder.addEdge({
          source: context.container,
          target: read,
          type: 'USES',
          confidence: 'resolved',
          location: locationOf(node, context.module.relpath)
        });
      }
    }
    return reads;
  }

  private collectReads(node: SyntaxNode, context: FlowContext, reads: Set<string>): void {
    switch (node.type) {
      case 'identifier': {
        if (node.text === 'this') return;
        const variable = this.resolveVariable(node.text, context);
        if (variable) reads.add(variable);
        return;
      }
      case 'field_expression': {
        const field = this.resolveFieldExpression(node, context);
        if (field) reads.add(field.id);
        const argument = node.childForFieldName('argument') ?? node.namedChildren[0];
        if (argument) this.collectReads(argument, context, reads);
        return;
      }
      case 'call_expression': {
        const args = node.childForFieldName('arguments') ?? node.namedChildren.find(child => child.type === 'argument_list');
        if (args) for (const argument of args.namedChildren) this.collectReads(argument, context, reads);
        return;
      }
      case 'new_expression': {
        const args = node.namedChildren.find(child => child.type === 'argument_list');
        if (args) for (const argument of args.namedChildren) this.collectReads(argument, context, reads);
        return;
      }
      case 'declaration':
      case 'parameter_declaration':
      case 'optional_parameter_declaration':
      case 'type_identifier':
      case 'primitive_type':
      case 'qualified_identifier':
      case 'sized_type_identifier':
      case 'number_literal':
      case 'string_literal':
      case 'char_literal':
      case 'true':
      case 'false':
      case 'null':
      case 'nullptr':
      case 'this':
      case 'comment':
      case 'function_definition':
      case 'lambda_expression':
      case 'namespace_definition':
      case 'class_specifier':
      case 'struct_specifier':
        return;
      default:
        break;
    }
    for (const child of node.namedChildren) {
      this.collectReads(child, context, reads);
    }
  }
}

function findParameter(context: FlowContext, name: string): string | undefined {
  if (!context.function) return undefined;
  return context.function.params.find(parameter => parameter.name === name)?.id;
}

export function createCAdapters(): LanguageAnalyzer[] {
  return [
    new CppAdapter({
      language: 'c',
      label: 'C',
      extensions: ['.c', '.h'],
      grammarFile: 'tree-sitter-cpp.wasm'
    }),
    new CppAdapter({
      language: 'cpp',
      label: 'C++',
      extensions: ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx'],
      grammarFile: 'tree-sitter-cpp.wasm'
    })
  ];
}
