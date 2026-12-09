import * as fs from 'node:fs/promises';
import { ModelBuilder, projectRelative } from '../model/builder';
import {
  AnalysisDiagnostic,
  Confidence,
  LanguageCapabilities,
  NodeKind,
  SourceLocation
} from '../model/types';
import { AdapterOptions, AdapterResult, LanguageAnalyzer } from './types';
import { createParser, ParserInstance, SyntaxNode, SyntaxTree } from './treeSitter';

interface JavaParameter {
  name: string;
  id: string;
  typeName?: string;
}

interface JavaMethod {
  id: string;
  name: string;
  qualName: string;
  kind: Extract<NodeKind, 'method' | 'constructor'>;
  classInfo: JavaClassInfo;
  module: JavaModule;
  params: JavaParameter[];
  body?: SyntaxNode;
  declarationNode: SyntaxNode;
}

interface JavaField {
  id: string;
  name: string;
  typeName?: string;
  initializer?: SyntaxNode;
}

interface JavaImport {
  name: string;
  isStatic: boolean;
  wildcard: boolean;
}

interface JavaClassInfo {
  id: string;
  name: string;
  qualName: string;
  kind: Extract<NodeKind, 'class' | 'interface' | 'enum'>;
  module: JavaModule;
  declarationNode: SyntaxNode;
  fields: Map<string, JavaField>;
  methodsByName: Map<string, JavaMethod[]>;
  allMethodsCache?: Map<string, JavaMethod[]>;
  superName?: string;
  interfaceNames: string[];
  superId?: string;
  interfaceIds: string[];
}

interface JavaModule {
  abspath: string;
  relpath: string;
  fileId: string;
  packageName: string;
  tree: SyntaxTree;
  imports: JavaImport[];
}

interface FlowContext {
  module: JavaModule;
  classInfo: JavaClassInfo;
  method?: JavaMethod;
  locals: Map<string, string>;
  localTypes: Map<string, string>;
  container: string;
  controlSources: string[];
  controlTargets: Set<string>;
}

interface CallResolution {
  id: string;
  confidence: Confidence;
  params: JavaParameter[];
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

function stripGenerics(text: string): string {
  let depth = 0;
  let result = '';
  for (const char of text) {
    if (char === '<') {
      depth += 1;
      continue;
    }
    if (char === '>') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) result += char;
  }
  return result;
}

function cleanJavaType(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const value = stripGenerics(text)
    .replace(/\[\s*\]/g, '')
    .replace(/@\w+/g, '')
    .replace(/\b(final|volatile|transient)\b/g, ' ')
    .trim();
  if (!value || value === 'var') return undefined;
  const last = value.split('.').pop();
  return last || undefined;
}

function classKind(node: SyntaxNode): Extract<NodeKind, 'class' | 'interface' | 'enum'> {
  if (node.type === 'interface_declaration') return 'interface';
  if (node.type === 'enum_declaration') return 'enum';
  return 'class';
}

function isTypeDeclaration(node: SyntaxNode): boolean {
  return (
    node.type === 'class_declaration' ||
    node.type === 'interface_declaration' ||
    node.type === 'enum_declaration' ||
    node.type === 'record_declaration'
  );
}

function isParameter(node: SyntaxNode): boolean {
  return node.type === 'formal_parameter' || node.type === 'spread_parameter' || node.type === 'receiver_parameter';
}

export class JavaAdapter implements LanguageAnalyzer {
  readonly id = 'java' as const;
  readonly label = 'Java';
  readonly extensions = ['.java'] as const;

  supports(filePath: string): boolean {
    return filePath.toLowerCase().endsWith('.java');
  }

  async analyzeProject(options: AdapterOptions): Promise<AdapterResult> {
    const builder = new ModelBuilder();
    const diagnostics: AnalysisDiagnostic[] = [];
    const parser: ParserInstance = await createParser('tree-sitter-java.wasm');
    const modules: JavaModule[] = [];
    const classes: JavaClassInfo[] = [];
    const classesByFqn = new Map<string, JavaClassInfo>();
    const classesByName = new Map<string, JavaClassInfo[]>();
    let filesAnalyzed = 0;

    const registerClass = (info: JavaClassInfo): void => {
      classes.push(info);
      const bucket = classesByName.get(info.name) ?? [];
      bucket.push(info);
      classesByName.set(info.name, bucket);
      classesByFqn.set(info.module.packageName ? `${info.module.packageName}.${info.qualName}` : info.qualName, info);
    };

    const walkForErrors = (node: SyntaxNode): number => {
      let count = node.type === 'ERROR' ? 1 : 0;
      for (const child of node.namedChildren) count += walkForErrors(child);
      return count;
    };

    for (const file of options.files) {
      if (options.signal?.isCancellationRequested) break;
      const relpath = projectRelative(options.projectRoot, file);
      let tree: SyntaxTree;
      try {
        const source = await fs.readFile(file, 'utf8');
        tree = parser.parse(source);
      } catch (error) {
        diagnostics.push({
          severity: 'error',
          message: `Failed to read ${relpath}: ${(error as Error).message}`,
          code: 'java-read-error',
          filePath: relpath
        });
        continue;
      }
      filesAnalyzed += 1;
      const module: JavaModule = {
        abspath: file,
        relpath,
        fileId: `file:${relpath}`,
        packageName: '',
        tree,
        imports: []
      };
      modules.push(module);
      const fileNode = builder.addFileNode('java', relpath);
      if (!fileNode) continue;

      const errors = walkForErrors(tree.rootNode);
      if (errors > 0) {
        diagnostics.push({
          severity: 'warning',
          message: `Java parser reported ${errors} syntax error node(s) in ${relpath}; analysis of this file is partial.`,
          code: 'java-syntax-error',
          filePath: relpath
        });
      }

      for (const child of tree.rootNode.namedChildren) {
        if (child.type === 'package_declaration') {
          const nameNode = child.namedChildren[0];
          module.packageName = nameNode ? nameNode.text.replace(/;/g, '').trim() : '';
        } else if (child.type === 'import_declaration') {
          this.collectImport(child, module);
        }
      }

      const collectTypes = (node: SyntaxNode, prefix: string): void => {
        for (const child of node.namedChildren) {
          if (isTypeDeclaration(child)) {
            this.collectClass(child, module, prefix, builder, registerClass);
          } else if (child.type === 'program' || child.type === 'block' || child.type === 'class_body') {
            collectTypes(child, prefix);
          }
        }
      };
      collectTypes(tree.rootNode, '');
    }

    for (const module of modules) {
      for (const imported of module.imports) {
        const ownerName = imported.wildcard
          ? imported.name
          : imported.isStatic
            ? imported.name.split('.').slice(0, -1).join('.')
            : imported.name;
        const target = imported.wildcard
          ? undefined
          : classesByFqn.get(ownerName) ??
            this.resolveClass(ownerName.split('.').pop(), module, classesByFqn, classesByName);
        if (target && target.module.relpath !== module.relpath) {
          builder.addEdge({
            source: module.fileId,
            target: target.module.fileId,
            type: 'IMPORTS',
            confidence: 'resolved',
            metadata: { import: imported.name, static: String(imported.isStatic) }
          });
        }
      }
    }

    for (const info of classes) {
      if (info.superName) {        const target = this.resolveClass(info.superName, info.module, classesByFqn, classesByName);
        if (target) {
          info.superId = target.id;
          builder.addEdge({
            source: info.id,
            target: target.id,
            type: 'INHERITS',
            confidence: 'resolved',
            location: locationOf(info.declarationNode, info.module.relpath)
          });
        } else {
          const external = this.externalType(builder, info.superName, info.module);
          if (external) {
            info.superId = external;
            builder.addEdge({
              source: info.id,
              target: external,
              type: 'INHERITS',
              confidence: info.superName.includes('.') ? 'inferred' : 'unresolved',
              location: locationOf(info.declarationNode, info.module.relpath)
            });
          }
        }
      }
      for (const interfaceName of info.interfaceNames) {
        const target = this.resolveClass(interfaceName, info.module, classesByFqn, classesByName);
        if (target) {
          info.interfaceIds.push(target.id);
          builder.addEdge({
            source: info.id,
            target: target.id,
            type: 'IMPLEMENTS',
            confidence: 'resolved',
            location: locationOf(info.declarationNode, info.module.relpath)
          });
        } else {
          const external = this.externalType(builder, interfaceName, info.module);
          if (external) {
            info.interfaceIds.push(external);
            builder.addEdge({
              source: info.id,
              target: external,
              type: 'IMPLEMENTS',
              confidence: 'inferred',
              location: locationOf(info.declarationNode, info.module.relpath)
            });
          }
        }
      }
    }

    for (const info of classes) {
      this.analyzeFieldInitializers(info, builder, classesByFqn, classesByName);
      for (const methods of info.methodsByName.values()) {
        for (const method of methods) {
          if (!method.body) continue;
          this.analyzeMethod(method, builder, classesByFqn, classesByName);
        }
      }
    }

    if (classes.length === 0) {
      diagnostics.push({
        severity: 'info',
        message: 'No Java type declarations were found in the analyzed files.',
        code: 'java-no-types'
      });
    }

    const finalized = builder.finalize({ maxNodes: options.maxNodes });
    const capabilities: LanguageCapabilities = {
      functions: true,
      methods: true,
      calls: true,
      crossFileCalls: true,
      variables: true,
      parameters: true,
      dataDependencies: true,
      controlDependencies: true,
      classes: true,
      inheritance: true,
      imports: true,
      slicing: 'component',
      notes: [
        'Java analysis is syntax-level (tree-sitter): overloads are matched by name and arity, not by full type checking.',
        'Virtual and interface dispatch are approximated: calls resolve to the declared method; overrides remain related only through INHERITS/IMPLEMENTS.',
        'Data dependencies are variable-level, not SSA; lambdas and anonymous classes are traversed best-effort.',
        'No Java program is executed and no source is transmitted externally.'
      ]
    };

    return {
      language: 'java',
      filesAnalyzed,
      nodes: finalized.nodes,
      edges: finalized.edges,
      capabilities,
      diagnostics,
      unsupported: [
        'Reflection, dynamic proxies, and generated code',
        'Full generic type substitution and overload selection by parameter types',
        'Precise virtual dispatch target sets',
        'Annotation processing and module-info graph edges'
      ],
      droppedNodes: finalized.droppedNodes,
      droppedEdges: finalized.droppedEdges
    };
  }

  private collectImport(child: SyntaxNode, module: JavaModule): void {
    const text = child.text.replace(/\s+/g, ' ').trim().replace(/;$/, '');
    const isStatic = /^import\s+static\s/.test(text);
    const namePart = text.replace(/^import\s+(static\s+)?/, '').trim();
    const wildcard = namePart.endsWith('.*');
    const name = (wildcard ? namePart.slice(0, -2) : namePart).trim();
    if (!name) return;
    module.imports.push({ name, isStatic, wildcard });
  }

  private collectClass(
    node: SyntaxNode,
    module: JavaModule,
    prefix: string,
    builder: ModelBuilder,
    registerClass: (info: JavaClassInfo) => void
  ): void {
    const nameNode = node.childForFieldName('name');
    const name = nameNode?.text;
    if (!name) return;
    const kind = classKind(node);
    const qualName = prefix ? `${prefix}.${name}` : name;
    const classNode = builder.addNode({
      name,
      kind,
      language: 'java',
      filePath: module.relpath,
      scope: module.packageName || undefined,
      location: locationOf(node, module.relpath),
      metadata: { qualifiedName: qualName, package: module.packageName || '<default>' }
    });
    if (!classNode) return;
    builder.addEdge({
      source: module.fileId,
      target: classNode.id,
      type: 'CONTAINS',
      confidence: 'resolved',
      location: locationOf(node, module.relpath)
    });

    const info: JavaClassInfo = {
      id: classNode.id,
      name,
      qualName,
      kind,
      module,
      declarationNode: node,
      fields: new Map(),
      methodsByName: new Map(),
      interfaceNames: [],
      interfaceIds: []
    };
    registerClass(info);

    const superclass = node.childForFieldName('superclass');
    if (superclass) {
      const superName = superclass.namedChildren.find(child => child.type.endsWith('type_identifier'));
      info.superName = superName?.text.replace(/<.*$/, '').trim();
    }
    const interfaces = node.childForFieldName('interfaces');
    if (interfaces) {
      for (const typeNode of interfaces.namedChildren) {
        if (typeNode.type === 'type_identifier' || typeNode.type === 'scoped_type_identifier') {
          info.interfaceNames.push(typeNode.text);
        } else if (typeNode.type === 'type_list') {
          for (const listed of typeNode.namedChildren) {
            if (listed.type === 'type_identifier' || listed.type === 'scoped_type_identifier') {
              info.interfaceNames.push(listed.text);
            }
          }
        }
      }
    }
    for (const child of node.namedChildren) {
      if (child.type === 'extends_interfaces') {
        for (const listed of child.namedChildren) {
          if (listed.type === 'type_list') {
            for (const typeNode of listed.namedChildren) {
              info.interfaceNames.push(typeNode.text);
            }
          } else if (listed.type === 'type_identifier') {
            info.interfaceNames.push(listed.text);
          }
        }
      }
    }

    const body = node.childForFieldName('body');
    if (!body) return;
    if (node.type === 'record_declaration') {
      const parameters = node.childForFieldName('parameters');
      if (parameters) {
        for (const parameter of parameters.namedChildren.filter(isParameter)) {
          const parameterName = parameter.childForFieldName('name')?.text;
          if (!parameterName) continue;
          const typeName = cleanJavaType(parameter.childForFieldName('type')?.text);
          this.registerField(parameterName, typeName, parameter, info, builder);
        }
      }
      const constructor = builder.addNode({
        name,
        kind: 'constructor',
        language: 'java',
        filePath: module.relpath,
        scope: info.qualName,
        location: locationOf(node, module.relpath),
        metadata: { implicit: 'true' }
      });
      if (constructor) {
        builder.addEdge({
          source: info.id,
          target: constructor.id,
          type: 'CONTAINS',
          confidence: 'resolved',
          location: locationOf(node, module.relpath)
        });
      }
    }

    const collectBody = (container: SyntaxNode): void => {
      for (const member of container.namedChildren) {
        switch (member.type) {
          case 'field_declaration':
          case 'constant_declaration':
            this.collectFieldDeclaration(member, info, builder);
            break;
          case 'method_declaration':
            this.collectMethod(member, info, builder, false);
            break;
          case 'constructor_declaration':
            this.collectMethod(member, info, builder, true);
            break;
          case 'enum_constant': {
            const constantName = member.childForFieldName('name')?.text;
            if (constantName) this.registerField(constantName, name, member, info, builder);
            break;
          }
          case 'enum_body_declarations':
            collectBody(member);
            break;
          default:
            if (isTypeDeclaration(member)) {
              this.collectClass(member, module, `${qualName}.`, builder, registerClass);
            }
        }
      }
    };
    collectBody(body);
  }

  private collectFieldDeclaration(node: SyntaxNode, info: JavaClassInfo, builder: ModelBuilder): void {
    const typeName = cleanJavaType(node.childForFieldName('type')?.text);
    for (const declarator of node.namedChildren.filter(child => child.type === 'variable_declarator')) {
      const name = declarator.childForFieldName('name')?.text;
      if (!name) continue;
      const field = this.registerField(name, typeName, declarator, info, builder);
      const value = declarator.childForFieldName('value');
      if (field && value) field.initializer = value;
    }
  }

  private registerField(
    name: string,
    typeName: string | undefined,
    declarationNode: SyntaxNode,
    info: JavaClassInfo,
    builder: ModelBuilder
  ): JavaField | undefined {
    const fieldName = builder.addNode({
      name,
      kind: 'field',
      language: 'java',
      filePath: info.module.relpath,
      scope: info.qualName,
      location: locationOf(declarationNode, info.module.relpath),
      metadata: typeName ? { typeName } : undefined
    });
    if (!fieldName) return undefined;
    builder.addEdge({
      source: info.id,
      target: fieldName.id,
      type: 'CONTAINS',
      confidence: 'resolved',
      location: locationOf(declarationNode, info.module.relpath)
    });
    const field: JavaField = { id: fieldName.id, name, typeName };
    info.fields.set(name, field);
    return field;
  }

  private collectMethod(node: SyntaxNode, info: JavaClassInfo, builder: ModelBuilder, isConstructor: boolean): void {
    const nameNode = node.childForFieldName('name');
    const name = nameNode?.text ?? (isConstructor ? info.name : undefined);
    if (!name) return;
    const parametersNode = node.childForFieldName('parameters');
    const parameterNodes = parametersNode ? parametersNode.namedChildren.filter(isParameter) : [];
    const method = builder.addNode({
      name,
      kind: isConstructor ? 'constructor' : 'method',
      language: 'java',
      filePath: info.module.relpath,
      scope: info.qualName,
      location: locationOf(node, info.module.relpath),
      metadata: { arity: String(parameterNodes.length) }
    });
    if (!method) return;
    builder.addEdge({
      source: info.id,
      target: method.id,
      type: 'CONTAINS',
      confidence: 'resolved',
      location: locationOf(node, info.module.relpath)
    });
    const entry: JavaMethod = {
      id: method.id,
      name,
      qualName: `${info.qualName}.${name}`,
      kind: isConstructor ? 'constructor' : 'method',
      classInfo: info,
      module: info.module,
      params: [],
      body: node.childForFieldName('body') ?? undefined,
      declarationNode: node
    };
    for (const parameterNode of parameterNodes) {
      const parameterName = parameterNode.childForFieldName('name')?.text;
      if (!parameterName) continue;
      const typeName = cleanJavaType(parameterNode.childForFieldName('type')?.text);
      const parameter = builder.addNode({
        name: parameterName,
        kind: 'parameter',
        language: 'java',
        filePath: info.module.relpath,
        scope: entry.qualName,
        location: locationOf(parameterNode, info.module.relpath),
        metadata: typeName ? { typeName } : undefined
      });
      if (!parameter) continue;
      builder.addEdge({
        source: method.id,
        target: parameter.id,
        type: 'CONTAINS',
        confidence: 'resolved',
        location: locationOf(parameterNode, info.module.relpath)
      });
      entry.params.push({ name: parameterName, id: parameter.id, typeName });
    }
    const bucket = info.methodsByName.get(name) ?? [];
    bucket.push(entry);
    info.methodsByName.set(name, bucket);
  }

  private resolveClass(
    typeName: string | undefined,
    module: JavaModule,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): JavaClassInfo | undefined {
    if (!typeName) return undefined;
    const cleaned = stripGenerics(typeName).replace(/\[\s*\]/g, '').split('.').pop()?.trim();
    if (!cleaned) return undefined;
    const exact = classesByFqn.get(stripGenerics(typeName).trim());
    if (exact) return exact;
    for (const imported of module.imports) {
      if (imported.isStatic) continue;
      const last = imported.wildcard ? '' : imported.name.split('.').pop();
      if (imported.wildcard) {
        const candidate = classesByFqn.get(`${imported.name}.${cleaned}`);
        if (candidate) return candidate;
      } else if (last === cleaned) {
        const candidate = classesByFqn.get(imported.name);
        if (candidate) return candidate;
      }
    }
    if (module.packageName) {
      const samePackage = classesByFqn.get(`${module.packageName}.${cleaned}`);
      if (samePackage) return samePackage;
    }
    const candidates = classesByName.get(cleaned);
    if (!candidates || candidates.length === 0) return undefined;
    return candidates[0];
  }

  private externalType(builder: ModelBuilder, name: string, module: JavaModule): string | undefined {
    const node = builder.externalNode('java', name, 'class', module.relpath, 0, 'external');
    return node?.id;
  }

  private allMethods(
    classInfo: JavaClassInfo,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>,
    seen = new Set<string>()
  ): Map<string, JavaMethod[]> {
    if (classInfo.allMethodsCache) return classInfo.allMethodsCache;
    if (seen.has(classInfo.id)) return new Map();
    seen.add(classInfo.id);
    const merged = new Map<string, JavaMethod[]>();
    for (const [name, methods] of classInfo.methodsByName) merged.set(name, [...methods]);
    if (classInfo.superName) {
      const base = this.resolveClass(classInfo.superName, classInfo.module, classesByFqn, classesByName);
      if (base) {
        for (const [name, methods] of this.allMethods(base, classesByFqn, classesByName, seen)) {
          const existing = merged.get(name) ?? [];
          merged.set(name, existing.concat(methods.filter(method => !existing.some(item => item.id === method.id))));
        }
      }
    }
    for (const interfaceName of classInfo.interfaceNames) {
      const iface = this.resolveClass(interfaceName, classInfo.module, classesByFqn, classesByName);
      if (!iface) continue;
      for (const [name, methods] of this.allMethods(iface, classesByFqn, classesByName, seen)) {
        const existing = merged.get(name) ?? [];
        merged.set(name, existing.concat(methods.filter(method => !existing.some(item => item.id === method.id))));
      }
    }
    classInfo.allMethodsCache = merged;
    return merged;
  }

  private pickMethod(
    classInfo: JavaClassInfo,
    name: string,
    arity: number,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): { method: JavaMethod; confidence: Confidence } | undefined {
    const methods = this.allMethods(classInfo, classesByFqn, classesByName).get(name);
    if (!methods || methods.length === 0) return undefined;
    const exact = methods.find(method => method.params.length === arity);
    if (exact) return { method: exact, confidence: 'resolved' };
    return { method: methods[0]!, confidence: 'inferred' };
  }

  private analyzeFieldInitializers(
    info: JavaClassInfo,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): void {
    for (const field of info.fields.values()) {
      if (!field.initializer) continue;
      const context: FlowContext = {
        module: info.module,
        classInfo: info,
        locals: new Map(),
        localTypes: new Map(),
        container: info.id,
        controlSources: [],
        controlTargets: new Set()
      };
      const sources = this.analyzeExpression(field.initializer, context, builder, classesByFqn, classesByName);
      for (const source of sources) {
        if (source === field.id) continue;
        builder.addEdge({
          source,
          target: field.id,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(field.initializer, info.module.relpath),
          metadata: { relationship: 'field-initializer' }
        });
      }
    }
  }

  private analyzeMethod(
    method: JavaMethod,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): void {
    const context: FlowContext = {
      module: method.module,
      classInfo: method.classInfo,
      method,
      locals: new Map(),
      localTypes: new Map(),
      container: method.id,
      controlSources: [],
      controlTargets: new Set()
    };
    for (const parameter of method.params) {
      context.locals.set(parameter.name, parameter.id);
      if (parameter.typeName) context.localTypes.set(parameter.name, parameter.typeName);
    }
    if (method.body) this.walkFlow(method.body, context, builder, classesByFqn, classesByName);
  }

  private ensureVariable(
    name: string,
    typeName: string | undefined,
    context: FlowContext,
    node: SyntaxNode,
    builder: ModelBuilder
  ): string | undefined {
    const existing = context.locals.get(name);
    if (existing) return existing;
    const scope = context.method ? context.method.qualName : context.classInfo.qualName;
    const variable = builder.addNode({
      name,
      kind: 'variable',
      language: 'java',
      filePath: context.module.relpath,
      scope,
      location: locationOf(node, context.module.relpath),
      metadata: typeName ? { typeName } : undefined
    });
    if (!variable) return undefined;
    builder.addEdge({
      source: context.container,
      target: variable.id,
      type: 'CONTAINS',
      confidence: 'resolved',
      location: locationOf(node, context.module.relpath)
    });
    context.locals.set(name, variable.id);
    if (typeName) context.localTypes.set(name, typeName);
    return variable.id;
  }

  private resolveField(
    classInfo: JavaClassInfo,
    name: string,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>,
    seen = new Set<string>()
  ): JavaField | undefined {
    const direct = classInfo.fields.get(name);
    if (direct) return direct;
    if (seen.has(classInfo.id)) return undefined;
    seen.add(classInfo.id);
    if (classInfo.superName) {
      const base = this.resolveClass(classInfo.superName, classInfo.module, classesByFqn, classesByName);
      if (base) {
        const inherited = this.resolveField(base, name, classesByFqn, classesByName, seen);
        if (inherited) return inherited;
      }
    }
    return undefined;
  }

  private resolveExpressionType(
    expression: SyntaxNode | null | undefined,
    context: FlowContext
  ): string | undefined {
    if (!expression) return undefined;
    if (expression.type === 'identifier') {
      const localType = context.localTypes.get(expression.text);
      if (localType) return localType;
      const field = context.classInfo.fields.get(expression.text);
      if (field?.typeName) return field.typeName;
      return undefined;
    }
    if (expression.type === 'object_creation_expression') {
      return cleanJavaType(expression.childForFieldName('type')?.text);
    }
    if (expression.type === 'this') return context.classInfo.name;
    if (expression.type === 'super') return context.classInfo.superName;
    return undefined;
  }

  private walkFlow(
    node: SyntaxNode,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): void {
    switch (node.type) {
      case 'local_variable_declaration':
        this.handleLocalDeclaration(node, context, builder, classesByFqn, classesByName);
        return;
      case 'expression_statement':
        for (const child of node.namedChildren) {
          this.analyzeExpression(child, context, builder, classesByFqn, classesByName);
        }
        return;
      case 'return_statement': {
        const expression = node.namedChildren[0];
        if (!expression || !context.method) return;
        const sources = this.analyzeExpression(expression, context, builder, classesByFqn, classesByName);
        for (const source of sources) {
          if (source === context.method.id) continue;
          builder.addEdge({
            source,
            target: context.method.id,
            type: 'DATA_DEPENDENCY',
            confidence: 'inferred',
            location: locationOf(node, context.module.relpath),
            metadata: { relationship: 'return-value-source' }
          });
        }
        return;
      }
      case 'if_statement':
      case 'while_statement':
      case 'do_statement':
      case 'for_statement':
      case 'enhanced_for_statement':
      case 'switch_expression': {
        const condition =
          node.childForFieldName('condition') ??
          node.childForFieldName('value') ??
          node.namedChildren[0];
        const previousSources = context.controlSources;
        const previousTargets = context.controlTargets;
        context.controlSources =
          condition && condition.type !== 'block'
            ? this.analyzeExpression(condition, context, builder, classesByFqn, classesByName)
            : [];
        context.controlTargets = new Set();
        for (const child of node.namedChildren) {
          if (child === condition) continue;
          this.walkFlow(child, context, builder, classesByFqn, classesByName);
        }
        let emitted = 0;
        for (const source of context.controlSources) {
          for (const target of context.controlTargets) {
            if (emitted >= 40) break;
            if (source === target) continue;
            builder.addEdge({
              source,
              target,
              type: 'CONTROL_DEPENDENCY',
              confidence: 'inferred',
              location: locationOf(node, context.module.relpath),
              metadata: { relationship: 'coarse-control-dependence' }
            });
            emitted += 1;
          }
        }
        context.controlSources = previousSources;
        context.controlTargets = previousTargets;
        return;
      }
      case 'method_declaration':
      case 'constructor_declaration':
      case 'class_declaration':
      case 'interface_declaration':
      case 'enum_declaration':
        return;
      default:
        for (const child of node.namedChildren) {
          this.walkFlow(child, context, builder, classesByFqn, classesByName);
        }
    }
  }

  private handleLocalDeclaration(
    node: SyntaxNode,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): void {
    const declaredType = cleanJavaType(node.childForFieldName('type')?.text);
    for (const declarator of node.namedChildren.filter(child => child.type === 'variable_declarator')) {
      const name = declarator.childForFieldName('name')?.text;
      if (!name) continue;
      const value = declarator.childForFieldName('value');
      const inferredType = declaredType ?? (value ? this.resolveExpressionType(value, context) : undefined);
      const target = this.ensureVariable(name, inferredType, context, declarator, builder);
      if (!target || !value) continue;
      const sources = this.analyzeExpression(value, context, builder, classesByFqn, classesByName);
      for (const source of sources) {
        if (source === target) continue;
        builder.addEdge({
          source,
          target,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(node, context.module.relpath),
          metadata: { relationship: 'initializer' }
        });
      }
    }
  }

  private analyzeExpression(
    node: SyntaxNode,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): string[] {
    switch (node.type) {
      case 'identifier': {
        const local = context.locals.get(node.text);
        if (local) {
          this.use(local, node, context, builder);
          return [local];
        }
        const field = this.resolveField(context.classInfo, node.text, classesByFqn, classesByName);
        if (field) {
          this.use(field.id, node, context, builder);
          return [field.id];
        }
        return [];
      }
      case 'this':
      case 'super':
      case 'string_literal':
      case 'decimal_integer_literal':
      case 'decimal_floating_point_literal':
      case 'hex_integer_literal':
      case 'character_literal':
      case 'true':
      case 'false':
      case 'null_literal':
      case 'class_literal':
      case 'method_reference':
        return [];
      case 'field_access':
        return this.handleFieldAccess(node, context, builder, classesByFqn, classesByName);
      case 'method_invocation':
        return this.handleInvocation(node, context, builder, classesByFqn, classesByName);
      case 'object_creation_expression':
        return this.handleObjectCreation(node, context, builder, classesByFqn, classesByName);
      case 'assignment_expression':
        this.handleAssignment(node, context, builder, classesByFqn, classesByName);
        return this.resolveAssignmentTarget(node.childForFieldName('left'), context, builder, classesByFqn, classesByName);
      case 'update_expression': {
        const target = node.namedChildren[0];
        const ids = target ? this.resolveAssignmentTarget(target, context, builder, classesByFqn, classesByName) : [];
        for (const id of ids) {
          builder.addEdge({
            source: id,
            target: id,
            type: 'DATA_DEPENDENCY',
            confidence: 'inferred',
            location: locationOf(node, context.module.relpath),
            metadata: { relationship: 'update' }
          });
        }
        return ids;
      }
      case 'lambda_expression':
        for (const child of node.namedChildren) {
          if (child.type !== 'identifier' && child.type !== 'formal_parameters') {
            this.walkFlow(child, context, builder, classesByFqn, classesByName);
          }
        }
        return [];
      case 'explicit_constructor_invocation': {
        const argumentList = node.namedChildren.find(child => child.type === 'argument_list');
        const argumentNodes = argumentList ? argumentList.namedChildren : [];
        const isSuper = /^\s*super\s*\(/.test(node.text);
        const owner = isSuper && context.classInfo.superName
          ? this.resolveClass(context.classInfo.superName, context.module, classesByFqn, classesByName)
          : context.classInfo;
        let constructor: JavaMethod | undefined;
        if (owner) {
          builder.addEdge({
            source: context.container,
            target: owner.id,
            type: 'CALLS',
            confidence: 'resolved',
            location: locationOf(node, context.module.relpath),
            metadata: { callee: owner.name, relationship: 'constructor' }
          });
          constructor = this.pickMethod(owner, owner.name, argumentNodes.length, classesByFqn, classesByName)?.method;
        }
        for (const [index, argument] of argumentNodes.entries()) {
          const sources = this.analyzeExpression(argument, context, builder, classesByFqn, classesByName);
          const parameter = constructor?.params[index];
          if (!parameter) continue;
          for (const source of sources) {
            if (source === parameter.id) continue;
            builder.addEdge({
              source,
              target: parameter.id,
              type: 'DATA_DEPENDENCY',
              confidence: 'inferred',
              location: locationOf(argument, context.module.relpath),
              metadata: { relationship: 'argument', index: String(index) }
            });
          }
        }
        return [];
      }
      default: {
        const results: string[] = [];
        for (const child of node.namedChildren) {
          results.push(...this.analyzeExpression(child, context, builder, classesByFqn, classesByName));
        }
        return results;
      }
    }
  }

  private use(id: string, node: SyntaxNode, context: FlowContext, builder: ModelBuilder): void {
    builder.addEdge({
      source: context.container,
      target: id,
      type: 'USES',
      confidence: 'resolved',
      location: locationOf(node, context.module.relpath)
    });
  }

  private handleFieldAccess(
    node: SyntaxNode,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): string[] {
    const object = node.childForFieldName('object');
    const fieldName = node.childForFieldName('field')?.text;
    if (!fieldName) return object ? this.analyzeExpression(object, context, builder, classesByFqn, classesByName) : [];
    if (!object) return [];
    if (object.type === 'this' || object.type === 'super') {
      const classInfo =
        object.type === 'super' && context.classInfo.superName
          ? this.resolveClass(context.classInfo.superName, context.module, classesByFqn, classesByName) ?? context.classInfo
          : context.classInfo;
      const field = this.resolveField(classInfo, fieldName, classesByFqn, classesByName);
      if (field) {
        this.use(field.id, node, context, builder);
        return [field.id];
      }
      return [];
    }
    if (object.type === 'identifier') {
      const ownerType = context.localTypes.get(object.text) ?? this.resolveExpressionType(object, context);
      const ownerClass = this.resolveClass(ownerType, context.module, classesByFqn, classesByName);
      if (ownerClass) {
        const field = this.resolveField(ownerClass, fieldName, classesByFqn, classesByName);
        if (field) {
          this.use(field.id, node, context, builder);
          return [field.id];
        }
      }
      const staticOwner = this.resolveClass(object.text, context.module, classesByFqn, classesByName);
      if (staticOwner) {
        const field = this.resolveField(staticOwner, fieldName, classesByFqn, classesByName);
        if (field) {
          this.use(field.id, node, context, builder);
          return [field.id];
        }
      }
      return this.analyzeExpression(object, context, builder, classesByFqn, classesByName);
    }
    return this.analyzeExpression(object, context, builder, classesByFqn, classesByName);
  }

  private handleInvocation(
    node: SyntaxNode,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): string[] {
    const name = node.childForFieldName('name')?.text;
    if (!name) return [];
    const object = node.childForFieldName('object');
    const argumentsNode = node.childForFieldName('arguments');
    const argumentNodes = argumentsNode ? argumentsNode.namedChildren : [];
    const resolution = this.resolveInvocation(
      name,
      object,
      argumentNodes.length,
      node,
      context,
      builder,
      classesByFqn,
      classesByName
    );
    if (resolution && resolution.id) {
      builder.addEdge({
        source: context.container,
        target: resolution.id,
        type: 'CALLS',
        confidence: resolution.confidence,
        location: locationOf(node, context.module.relpath),
        metadata: { callee: name }
      });
      this.recordControlTarget(resolution.id, context);
      const argumentSources: string[] = [];
      argumentNodes.forEach((argument, index) => {
        const sources = this.analyzeExpression(argument, context, builder, classesByFqn, classesByName);
        argumentSources.push(...sources);
        const parameter = resolution.params[index];
        if (!parameter) return;
        for (const source of sources) {
          if (source === parameter.id) continue;
          builder.addEdge({
            source,
            target: parameter.id,
            type: 'DATA_DEPENDENCY',
            confidence: 'inferred',
            location: locationOf(argument, context.module.relpath),
            metadata: { relationship: 'argument', index: String(index) }
          });
        }
      });
      return [resolution.id, ...argumentSources];
    }
    for (const argument of argumentNodes) {
      this.analyzeExpression(argument, context, builder, classesByFqn, classesByName);
    }
    return [];
  }

  private resolveInvocation(
    name: string,
    object: SyntaxNode | null,
    arity: number,
    node: SyntaxNode,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): CallResolution | undefined {
    if (!object) {
      const picked = this.pickMethod(context.classInfo, name, arity, classesByFqn, classesByName);
      if (picked) return { id: picked.method.id, confidence: picked.confidence, params: picked.method.params };
      for (const imported of context.module.imports) {
        if (!imported.isStatic) continue;
        const owner = classesByFqn.get(imported.name.split('.').slice(0, -1).join('.'));
        if (!owner) continue;
        const staticPick = this.pickMethod(owner, name, arity, classesByFqn, classesByName);
        if (staticPick) return { id: staticPick.method.id, confidence: staticPick.confidence, params: staticPick.method.params };
      }
      return this.externalCall(builder, name, node, context);
    }
    if (object.type === 'this') {
      const picked = this.pickMethod(context.classInfo, name, arity, classesByFqn, classesByName);
      if (picked) return { id: picked.method.id, confidence: picked.confidence, params: picked.method.params };
      return this.externalCall(builder, name, node, context);
    }
    if (object.type === 'super') {
      const base = context.classInfo.superName
        ? this.resolveClass(context.classInfo.superName, context.module, classesByFqn, classesByName)
        : undefined;
      if (base) {
        const picked = this.pickMethod(base, name, arity, classesByFqn, classesByName);
        if (picked) return { id: picked.method.id, confidence: picked.confidence, params: picked.method.params };
      }
      return this.externalCall(builder, name, node, context);
    }
    if (object.type === 'identifier') {
      const ownerType = context.localTypes.get(object.text);
      const ownerClass = this.resolveClass(ownerType, context.module, classesByFqn, classesByName);
      if (ownerClass) {
        const picked = this.pickMethod(ownerClass, name, arity, classesByFqn, classesByName);
        if (picked) return { id: picked.method.id, confidence: picked.confidence, params: picked.method.params };
      }
      const staticOwner = this.resolveClass(object.text, context.module, classesByFqn, classesByName);
      if (staticOwner) {
        const picked = this.pickMethod(staticOwner, name, arity, classesByFqn, classesByName);
        if (picked) return { id: picked.method.id, confidence: picked.confidence, params: picked.method.params };
      }
      return this.externalCall(builder, `${object.text}.${name}`, node, context);
    }
    if (object.type === 'field_access') {
      return this.externalCall(builder, `${object.text.replace(/\s+/g, '')}.${name}`, node, context);
    }
    if (object.type === 'object_creation_expression' || object.type === 'parenthesized_expression') {
      const ownerClass = this.resolveClass(
        this.resolveExpressionType(object, context),
        context.module,
        classesByFqn,
        classesByName
      );
      if (ownerClass) {
        const picked = this.pickMethod(ownerClass, name, arity, classesByFqn, classesByName);
        if (picked) return { id: picked.method.id, confidence: 'inferred', params: picked.method.params };
      }
    }
    this.analyzeExpression(object, context, builder, classesByFqn, classesByName);
    return this.externalCall(builder, name, node, context);
  }

  private externalCall(
    builder: ModelBuilder,
    name: string,
    node: SyntaxNode,
    context: FlowContext
  ): CallResolution {
    const external = builder.externalNode('java', name, 'method', context.module.relpath, node.startPosition.row + 1);
    return {
      id: external?.id ?? '',
      confidence: 'unresolved',
      params: []
    };
  }

  private handleObjectCreation(
    node: SyntaxNode,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): string[] {
    const typeName = cleanJavaType(node.childForFieldName('type')?.text);
    const argumentsNode = node.childForFieldName('arguments');
    const argumentNodes = argumentsNode ? argumentsNode.namedChildren : [];
    const classInfo = this.resolveClass(typeName, context.module, classesByFqn, classesByName);
    if (!classInfo) {
      for (const argument of argumentNodes) {
        this.analyzeExpression(argument, context, builder, classesByFqn, classesByName);
      }
      const external = builder.externalNode(
        'java',
        typeName ?? '<anonymous>',
        'class',
        context.module.relpath,
        node.startPosition.row + 1
      );
      if (external) {
        builder.addEdge({
          source: context.container,
          target: external.id,
          type: 'CALLS',
          confidence: 'unresolved',
          location: locationOf(node, context.module.relpath),
          metadata: { callee: typeName ?? '<anonymous>', relationship: 'constructor' }
        });
      }
      return [];
    }
    builder.addEdge({
      source: context.container,
      target: classInfo.id,
      type: 'CALLS',
      confidence: 'resolved',
      location: locationOf(node, context.module.relpath),
      metadata: { callee: classInfo.name, relationship: 'constructor' }
    });
    this.recordControlTarget(classInfo.id, context);
    const constructor = this.pickMethod(classInfo, classInfo.name, argumentNodes.length, classesByFqn, classesByName);
    const argumentSources: string[] = [];
    argumentNodes.forEach((argument, index) => {
      const sources = this.analyzeExpression(argument, context, builder, classesByFqn, classesByName);
      argumentSources.push(...sources);
      const parameter = constructor?.method.params[index];
      if (!parameter) return;
      for (const source of sources) {
        if (source === parameter.id) continue;
        builder.addEdge({
          source,
          target: parameter.id,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(argument, context.module.relpath),
          metadata: { relationship: 'argument', index: String(index) }
        });
      }
    });
    return argumentSources;
  }

  private handleAssignment(
    node: SyntaxNode,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): void {
    const left = node.childForFieldName('left');
    const right = node.childForFieldName('right');
    if (!right) return;
    const sources = this.analyzeExpression(right, context, builder, classesByFqn, classesByName);
    const targets = this.resolveAssignmentTarget(left, context, builder, classesByFqn, classesByName);
    for (const target of targets) {
      this.recordControlTarget(target, context);
      for (const source of sources) {
        if (source === target) continue;
        builder.addEdge({
          source,
          target,
          type: 'DATA_DEPENDENCY',
          confidence: 'inferred',
          location: locationOf(node, context.module.relpath),
          metadata: { relationship: 'assignment' }
        });
      }
    }
  }

  private resolveAssignmentTarget(
    node: SyntaxNode | null,
    context: FlowContext,
    builder: ModelBuilder,
    classesByFqn: Map<string, JavaClassInfo>,
    classesByName: Map<string, JavaClassInfo[]>
  ): string[] {
    if (!node) return [];
    if (node.type === 'identifier') {
      const local = context.locals.get(node.text);
      if (local) return [local];
      const field = this.resolveField(context.classInfo, node.text, classesByFqn, classesByName);
      return field ? [field.id] : [];
    }
    if (node.type === 'field_access') {
      const object = node.childForFieldName('object');
      const fieldName = node.childForFieldName('field')?.text;
      if (!fieldName) return [];
      if (!object || object.type === 'this' || object.type === 'super') {
        const field = this.resolveField(context.classInfo, fieldName, classesByFqn, classesByName);
        return field ? [field.id] : [];
      }
      if (object.type === 'identifier') {
        const ownerClass = this.resolveClass(
          context.localTypes.get(object.text) ?? this.resolveExpressionType(object, context),
          context.module,
          classesByFqn,
          classesByName
        );
        if (ownerClass) {
          const field = this.resolveField(ownerClass, fieldName, classesByFqn, classesByName);
          if (field) return [field.id];
        }
      }
      return [];
    }
    if (node.type === 'array_access') {
      const array = node.namedChildren[0];
      return array ? this.analyzeExpression(array, context, builder, classesByFqn, classesByName) : [];
    }
    return [];
  }

  private recordControlTarget(id: string, context: FlowContext): void {
    if (context.controlSources.length > 0 && id) context.controlTargets.add(id);
  }
}
