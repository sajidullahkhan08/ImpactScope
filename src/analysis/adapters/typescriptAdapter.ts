import * as path from 'node:path';
import * as ts from 'typescript';
import { ModelBuilder, projectRelative } from '../model/builder';
import {
  AnalysisDiagnostic,
  Confidence,
  EdgeType,
  LanguageCapabilities,
  LanguageId,
  NodeKind
} from '../model/types';
import { AdapterOptions, AdapterResult, LanguageAnalyzer } from './types';

interface FlowContext {
  scope: string;
  className?: string;
  classId?: string;
  functionId?: string;
  fileId: string;
}

interface Located {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

const ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken
]);

export class TypeScriptAdapter implements LanguageAnalyzer {
  readonly id: LanguageId = 'typescript';
  readonly languages: readonly LanguageId[] = ['typescript', 'javascript'];
  readonly label = 'TypeScript / JavaScript';
  readonly extensions = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'] as const;

  supports(filePath: string): boolean {
    const lower = filePath.toLowerCase();
    return this.extensions.some((extension) => lower.endsWith(extension));
  }

  async analyzeProject(options: AdapterOptions): Promise<AdapterResult> {
    const started = Date.now();
    const files = options.files.filter((file) => this.supports(file));
    const diagnostics: AnalysisDiagnostic[] = [];
    const unsupported: string[] = [];
    if (files.length === 0) {
      return {
        language: 'typescript',
        filesAnalyzed: 0,
        nodes: [],
        edges: [],
        capabilities: this.capabilities(),
        diagnostics,
        unsupported,
        droppedNodes: 0,
        droppedEdges: 0
      };
    }

    const compilerOptions = this.compilerOptions(options.projectRoot);
    const program = ts.createProgram({
      rootNames: files,
      options: compilerOptions
    });
    const checker = program.getTypeChecker();
    const builder = new ModelBuilder();

    const projectFiles = new Map<string, ts.SourceFile>();
    const fileNodeIds = new Map<string, string>();
    const fileLanguage = new Map<string, LanguageId>();
    for (const sourceFile of program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) continue;
      const key = this.fileKey(sourceFile.fileName);
      if (!files.some((file) => this.fileKey(file) === key)) continue;
      projectFiles.set(key, sourceFile);
      const language = this.languageOf(sourceFile.fileName);
      fileLanguage.set(key, language);
      const relative = projectRelative(options.projectRoot, sourceFile.fileName);
      const fileNode = builder.addFileNode(language, relative);
      if (fileNode) fileNodeIds.set(key, fileNode.id);
    }

    const nodeIdByTs = new Map<ts.Node, string>();
    const parametersByFunction = new Map<string, string[]>();
    let externalCount = 0;
    const externalLimit = 800;

    const languageFor = (node: ts.Node): LanguageId =>
      fileLanguage.get(this.fileKey(node.getSourceFile().fileName)) ?? 'typescript';

    const locate = (node: ts.Node): Located => {
      const sourceFile = node.getSourceFile();
      const start = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
      return {
        startLine: start.line + 1,
        startColumn: start.character + 1,
        endLine: end.line + 1,
        endColumn: end.character + 1
      };
    };

    const relativeOf = (node: ts.Node): string =>
      projectRelative(options.projectRoot, node.getSourceFile().fileName);

    const addNodeFor = (
      node: ts.Node,
      name: string,
      kind: NodeKind,
      scope?: string,
      id?: string
    ): string | undefined => {
      const position = locate(node);
      const filePath = relativeOf(node);
      const created = builder.addNode({
        id,
        name,
        kind,
        language: languageFor(node),
        filePath,
        scope,
        location: {
          filePath,
          startLine: position.startLine,
          startColumn: position.startColumn,
          endLine: position.endLine,
          endColumn: position.endColumn
        }
      });
      if (!created) return undefined;
      nodeIdByTs.set(node, created.id);
      return created.id;
    };

    const addContains = (containerId: string, childId: string, node: ts.Node): void => {
      const position = locate(node);
      builder.addEdge({
        source: containerId,
        target: childId,
        type: 'CONTAINS',
        confidence: 'resolved',
        location: { filePath: relativeOf(node), ...position }
      });
    };

    const aliasDeclaration = (declaration: ts.Declaration | undefined): ts.Declaration | undefined => {
      if (!declaration) return undefined;
      return declaration;
    };

    const resolveSymbolDeclaration = (symbol: ts.Symbol | undefined): ts.Declaration | undefined => {
      if (!symbol) return undefined;
      let resolved = symbol;
      if ((resolved.flags & ts.SymbolFlags.Alias) !== 0) {
        try {
          resolved = checker.getAliasedSymbol(resolved);
        } catch {
          return symbol.valueDeclaration ?? symbol.declarations?.[0];
        }
      }
      return aliasDeclaration(resolved.valueDeclaration ?? resolved.declarations?.[0]);
    };

    const resolveDeclId = (declaration: ts.Declaration | undefined): string | undefined => {
      if (!declaration) return undefined;
      const direct = nodeIdByTs.get(declaration);
      if (direct) return direct;
      if (ts.isVariableDeclaration(declaration)) {
        if (ts.isIdentifier(declaration.name)) {
          const id = nodeIdByTs.get(declaration.name);
          if (id) return id;
        }
        return nodeIdByTs.get(declaration) ?? nodeIdByTs.get(declaration.name);
      }
      if (ts.isBindingElement(declaration) && ts.isIdentifier(declaration.name)) {
        return nodeIdByTs.get(declaration.name);
      }
      if (ts.isBindingElement(declaration)) {
        return nodeIdByTs.get(declaration);
      }
      if (ts.isConstructorDeclaration(declaration)) {
        const classNode = declaration.parent;
        return classNode ? nodeIdByTs.get(classNode) : undefined;
      }
      return undefined;
    };

    const resolveVariableNode = (identifier: ts.Node): string | undefined => {
      const symbol = checker.getSymbolAtLocation(identifier);
      if (!symbol) return undefined;
      const declaration = resolveSymbolDeclaration(symbol);
      if (!declaration) return undefined;
      const id = resolveDeclId(declaration);
      if (!id) return undefined;
      const node = builder.getNode(id);
      if (!node) return undefined;
      if (node.kind === 'variable' || node.kind === 'parameter' || node.kind === 'field') {
        return id;
      }
      return undefined;
    };

    const addExternal = (
      node: ts.Node,
      name: string,
      kind: NodeKind = 'function'
    ): string | undefined => {
      if (externalCount >= externalLimit) return undefined;
      const position = locate(node);
      const external = builder.externalNode(
        languageFor(node),
        name,
        kind,
        relativeOf(node),
        position.startLine
      );
      if (external) externalCount += 1;
      return external?.id;
    };

    const exportIfNeeded = (node: ts.Node, id: string, fileId: string): void => {
      const flags = ts.getCombinedModifierFlags(node as ts.Declaration);
      if ((flags & ts.ModifierFlags.Export) !== 0) {
        builder.addEdge({
          source: fileId,
          target: id,
          type: 'EXPORTS',
          confidence: 'resolved',
          location: { filePath: relativeOf(node), ...locate(node) }
        });
      }
    };

    const declareParameters = (
      declaration: ts.SignatureDeclaration,
      functionId: string,
      scope: string
    ): string[] => {
      const parameterIds: string[] = [];
      for (const parameter of declaration.parameters) {
        let firstId: string | undefined;
        const names = this.bindingNames(parameter.name);
        for (const nameNode of names) {
          const name = nameNode.getText(nameNode.getSourceFile());
          const id = addNodeFor(nameNode, name, 'parameter', scope);
          if (id) {
            addContains(functionId, id, nameNode);
            if (!firstId) firstId = id;
          }
        }
        if (firstId) parameterIds.push(firstId);
        if (parameter.initializer) {
          for (const readId of this.collectReadNodes(parameter.initializer, resolveVariableNode)) {
            builder.addEdge({
              source: readId,
              target: firstId ?? functionId,
              type: 'DATA_DEPENDENCY',
              confidence: 'inferred',
              location: { filePath: relativeOf(parameter), ...locate(parameter) },
              metadata: { relationship: 'default-parameter' }
            });
          }
        }
      }
      parametersByFunction.set(functionId, parameterIds);
      return parameterIds;
    };

    const declareHeritage = (
      node: ts.ClassDeclaration | ts.ClassExpression | ts.InterfaceDeclaration,
      classId: string
    ): void => {
      if (!node.heritageClauses) return;
      for (const clause of node.heritageClauses) {
        const edgeType: EdgeType =
          clause.token === ts.SyntaxKind.ImplementsKeyword ? 'IMPLEMENTS' : 'INHERITS';
        for (const type of clause.types) {
          const symbol = checker.getSymbolAtLocation(type.expression);
          const declaration = resolveSymbolDeclaration(symbol);
          let target = resolveDeclId(declaration);
          if (!target) {
            const name = type.expression.getText(node.getSourceFile()).slice(0, 80);
            target = addExternal(
              type,
              name,
              edgeType === 'IMPLEMENTS' ? 'interface' : 'class'
            );
          }
          if (!target) continue;
          builder.addEdge({
            source: classId,
            target,
            type: edgeType,
            confidence: target && builder.getNode(target)?.external ? 'unresolved' : 'resolved',
            location: { filePath: relativeOf(node), ...locate(node) }
          });
        }
      }
    };

    const declareNode = (node: ts.Node, containerId: string, context: FlowContext): void => {
      if (options.signal?.isCancellationRequested) throw new Error('Analysis cancelled');
      const language = languageFor(node);
      let handled = false;

      if (ts.isFunctionDeclaration(node)) {
        const name = node.name?.getText(node.getSourceFile()) ?? '<anonymous>';
        const scope = context.scope;
        const id = addNodeFor(node, name, 'function', scope);
        if (id) {
          if (node.name) nodeIdByTs.set(node.name, id);
          addContains(containerId, id, node);
          exportIfNeeded(node, id, context.fileId);
          declareParameters(node, id, name);
          if (node.body) {
            declareNode(node.body, id, {
              ...context,
              scope: name,
              className: undefined,
              classId: undefined,
              functionId: id
            });
          }
        }
        handled = true;
      } else if (ts.isMethodDeclaration(node) || ts.isGetAccessor(node) || ts.isSetAccessor(node) || ts.isMethodSignature(node)) {
        const name = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)
          ? node.name.text
          : node.name.getText(node.getSourceFile());
        const className = context.className;
        if (className && context.classId) {
          const id = addNodeFor(node, name, 'method', className);
          if (id) {
            addContains(context.classId, id, node);
            declareParameters(node, id, `${className}.${name}`);
            const body = (node as ts.MethodDeclaration).body;
            if (body) {
              declareNode(body, id, {
                ...context,
                scope: `${className}.${name}`,
                className,
                classId: context.classId,
                functionId: id
              });
            }
          }
        }
        handled = true;
      } else if (ts.isConstructorDeclaration(node)) {
        if (context.classId) {
          nodeIdByTs.set(node, context.classId);
          declareParameters(node, context.classId, context.className ?? context.scope);
          if (node.body) {
            declareNode(node.body, context.classId, {
              ...context,
              scope: context.className ?? context.scope,
              functionId: context.classId
            });
          }
        }
        handled = true;
      } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
        const explicit = node.name?.getText(node.getSourceFile());
        const name = explicit ?? '<anonymous-class>';
        const id = addNodeFor(node, name, 'class', context.scope);
        if (id) {
          if (node.name) nodeIdByTs.set(node.name, id);
          addContains(containerId, id, node);
          if (ts.isClassDeclaration(node)) exportIfNeeded(node, id, context.fileId);
          declareHeritage(node, id);
          for (const member of node.members) {
            declareNode(member, id, {
              ...context,
              scope: name,
              className: name,
              classId: id,
              functionId: undefined
            });
          }
        }
        handled = true;
      } else if (ts.isInterfaceDeclaration(node)) {
        const name = node.name.text;
        const id = addNodeFor(node, name, 'interface', context.scope);
        if (id) {
          nodeIdByTs.set(node.name, id);
          addContains(containerId, id, node);
          exportIfNeeded(node, id, context.fileId);
          declareHeritage(node, id);
          for (const member of node.members) {
            declareNode(member, id, {
              ...context,
              scope: name,
              className: name,
              classId: id,
              functionId: undefined
            });
          }
        }
        handled = true;
      } else if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
        if (context.classId) {
          const names = this.propertyNames(node.name);
          for (const nameNode of names) {
            const name = nameNode.getText(nameNode.getSourceFile());
            const id = addNodeFor(nameNode, name, 'field', context.className);
            if (id) {
              nodeIdByTs.set(node, id);
              if (node.name === nameNode) nodeIdByTs.set(node.name, id);
              addContains(context.classId, id, node);
            }
          }
        }
        handled = true;
      } else if (ts.isVariableDeclaration(node)) {
        const names = this.bindingNames(node.name);
        const initializer = node.initializer;
        const isFunctionInitializer =
          initializer &&
          (ts.isArrowFunction(initializer) ||
            ts.isFunctionExpression(initializer) ||
            ts.isClassExpression(initializer));

        if (isFunctionInitializer && ts.isClassExpression(initializer)) {
          const name = names[0]?.getText(node.getSourceFile()) ?? '<anonymous-class>';
          const id = addNodeFor(node, name, 'class', context.scope);
          if (id) {
            nodeIdByTs.set(initializer, id);
            addContains(containerId, id, node);
            const classContext: FlowContext = {
              ...context,
              scope: name,
              className: name,
              classId: id,
              functionId: undefined
            };
            for (const member of initializer.members) declareNode(member, id, classContext);
          }
        } else if (
          isFunctionInitializer &&
          (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
        ) {
          const name = names[0]?.getText(node.getSourceFile()) ?? '<anonymous>';
          const id = addNodeFor(node, name, 'function', context.scope);
          if (id) {
            nodeIdByTs.set(initializer, id);
            addContains(containerId, id, node);
            exportIfNeeded(node, id, context.fileId);
            declareParameters(initializer, id, name);
            if (ts.isArrowFunction(initializer) && initializer.body) {
              declareNode(initializer.body, id, {
                ...context,
                scope: name,
                className: undefined,
                classId: undefined,
                functionId: id
              });
            } else if (ts.isFunctionExpression(initializer) && initializer.body) {
              declareNode(initializer.body, id, {
                ...context,
                scope: name,
                className: undefined,
                classId: undefined,
                functionId: id
              });
            }
          }
        } else {
          for (const nameNode of names) {
            const name = nameNode.getText(nameNode.getSourceFile());
            const id = addNodeFor(nameNode, name, 'variable', context.scope);
            if (id) {
              nodeIdByTs.set(node, id);
              if (node.name === nameNode) nodeIdByTs.set(node.name, id);
              addContains(containerId, id, node);
              exportIfNeeded(node, id, context.fileId);
            }
          }
          if (initializer) {
            ts.forEachChild(node, (child) => {
              if (child === node.name) return;
              declareNode(child, containerId, context);
            });
          }
        }
        handled = true;
      } else if (ts.isEnumDeclaration(node)) {
        const name = node.name.text;
        const id = addNodeFor(node, name, 'enum', context.scope);
        if (id) {
          nodeIdByTs.set(node.name, id);
          addContains(containerId, id, node);
          exportIfNeeded(node, id, context.fileId);
        }
        handled = true;
      } else if (ts.isTypeAliasDeclaration(node)) {
        const id = addNodeFor(node, node.name.text, 'type', context.scope);
        if (id) {
          nodeIdByTs.set(node.name, id);
          addContains(containerId, id, node);
        }
        handled = true;
      } else if (ts.isModuleDeclaration(node)) {
        const name = node.name.getText(node.getSourceFile());
        const id = addNodeFor(node, name, 'namespace', context.scope);
        if (id) {
          addContains(containerId, id, node);
          if (node.body) {
            if (ts.isModuleBlock(node.body)) {
              for (const statement of node.body.statements) {
                declareNode(statement, id, { ...context, scope: name, functionId: undefined });
              }
            } else {
              declareNode(node.body, id, { ...context, scope: name, functionId: undefined });
            }
          }
        }
        handled = true;
      } else if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node)) {
        handled = true;
      }

      if (!handled) {
        ts.forEachChild(node, (child) => declareNode(child, containerId, context));
      }
    };

    for (const [key, sourceFile] of projectFiles) {
      const fileId = fileNodeIds.get(key);
      if (!fileId) continue;
      const context: FlowContext = { scope: 'module', fileId };
      for (const statement of sourceFile.statements) {
        declareNode(statement, fileId, context);
      }
    }

    // ------------------------------------------------------------------
    // Second pass: imports/exports, calls, data and control dependencies.
    // ------------------------------------------------------------------
    const fileIdFor = (node: ts.Node): string | undefined =>
      fileNodeIds.get(this.fileKey(node.getSourceFile().fileName));

    const targetIdForCall = (
      call: ts.CallExpression | ts.NewExpression
    ): { id?: string; name: string; confidence: Confidence } => {
      const expression = call.expression;
      const name = ts.isPropertyAccessExpression(expression)
        ? expression.name.getText(expression.getSourceFile())
        : ts.isElementAccessExpression(expression)
          ? expression.argumentExpression.getText(expression.getSourceFile())
          : expression.getText(expression.getSourceFile()).slice(0, 80);

      if (ts.isNewExpression(call)) {
        const symbol = checker.getSymbolAtLocation(expression);
        const declaration = resolveSymbolDeclaration(symbol);
        const id = resolveDeclId(declaration);
        if (id) return { id, name: builder.getNode(id)?.name ?? name, confidence: 'resolved' };
        const external = addExternal(call, name, 'class');
        return { id: external, name, confidence: 'unresolved' };
      }

      const signature = checker.getResolvedSignature(call);
      const signatureId = resolveDeclId(signature?.declaration);
      if (signatureId) {
        return { id: signatureId, name: builder.getNode(signatureId)?.name ?? name, confidence: 'resolved' };
      }

      const symbolAtExpression = ts.isPropertyAccessExpression(expression)
        ? checker.getSymbolAtLocation(expression.name)
        : checker.getSymbolAtLocation(expression);
      const declaration = resolveSymbolDeclaration(symbolAtExpression);
      const id = resolveDeclId(declaration);
      if (id) return { id, name: builder.getNode(id)?.name ?? name, confidence: 'inferred' };
      const external = addExternal(call, name, 'function');
      return { id: external, name, confidence: 'unresolved' };
    };

    const nearestFlowContainer = (node: ts.Node, fallbackFileId: string): string => {
      let current: ts.Node | undefined = node;
      while (current) {
        const id = nodeIdByTs.get(current);
        if (id) {
          const container = builder.getNode(id);
          if (
            container &&
            (container.kind === 'function' ||
              container.kind === 'method' ||
              container.kind === 'class' ||
              container.kind === 'file')
          ) {
            return id;
          }
        }
        current = current.parent;
      }
      return fallbackFileId;
    };

    const collectTargetsIn = (node: ts.Node, output: Set<string>): void => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isClassDeclaration(node) ||
        ts.isClassExpression(node)
      ) {
        return;
      }
      if (ts.isVariableDeclaration(node) && node.initializer) {
        for (const nameNode of this.bindingNames(node.name)) {
          const id = nodeIdByTs.get(nameNode);
          if (id) output.add(id);
        }
        for (const call of this.collectCalls(node.initializer)) {
          const target = targetIdForCall(call);
          if (target.id) output.add(target.id);
        }
      }
      if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
        const target = resolveVariableNode(node.left);
        if (target) output.add(target);
        for (const readId of this.collectReadNodes(node.right, resolveVariableNode)) output.add(readId);
        for (const call of this.collectCalls(node.right)) {
          const resolved = targetIdForCall(call);
          if (resolved.id) output.add(resolved.id);
        }
      }
      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        const target = resolveVariableNode(node.operand);
        if (target) output.add(target);
      }
      ts.forEachChild(node, (child) => collectTargetsIn(child, output));
    };

    const addControlDependencies = (
      condition: ts.Expression,
      controlled: ts.Node | undefined,
      owner: ts.Node
    ): void => {
      if (!controlled) return;
      const reads = Array.from(this.collectReadNodes(condition, resolveVariableNode));
      if (reads.length === 0) return;
      const targets = new Set<string>();
      collectTargetsIn(controlled, targets);
      let count = 0;
      for (const source of reads) {
        for (const target of targets) {
          if (source === target) continue;
          builder.addEdge({
            source,
            target,
            type: 'CONTROL_DEPENDENCY',
            confidence: 'inferred',
            location: { filePath: relativeOf(owner), ...locate(owner) },
            metadata: { relationship: 'coarse-control-dependence' }
          });
          count += 1;
          if (count >= 40) return;
        }
      }
    };

    const processFlowNode = (node: ts.Node, fileId: string): void => {
      if (options.signal?.isCancellationRequested) throw new Error('Analysis cancelled');
      const owner = nearestFlowContainer(node, fileId);

      if (ts.isVariableDeclaration(node) && node.initializer) {
        const targets = this.bindingNames(node.name)
          .map((nameNode) => nodeIdByTs.get(nameNode))
          .filter((id): id is string => Boolean(id));
        if (targets.length > 0) {
          for (const readId of this.collectReadNodes(node.initializer, resolveVariableNode)) {
            for (const target of targets) {
              if (readId === target) continue;
              builder.addEdge({
                source: readId,
                target,
                type: 'DATA_DEPENDENCY',
                confidence: 'inferred',
                location: { filePath: relativeOf(node), ...locate(node) },
                metadata: { relationship: 'initializer' }
              });
            }
          }
          for (const call of this.collectCalls(node.initializer)) {
            const resolved = targetIdForCall(call);
            if (!resolved.id) continue;
            for (const target of targets) {
              builder.addEdge({
                source: resolved.id,
                target,
                type: 'DATA_DEPENDENCY',
                confidence: resolved.confidence === 'resolved' ? 'inferred' : 'unresolved',
                location: { filePath: relativeOf(node), ...locate(node) },
                metadata: { relationship: 'return-value' }
              });
            }
          }
        }
      }

      if (ts.isBinaryExpression(node) && ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)) {
        const target = resolveVariableNode(node.left);
        if (target) {
          const reads = this.collectReadNodes(node.right, resolveVariableNode);
          if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
            const selfRead = resolveVariableNode(node.left);
            if (selfRead) reads.add(selfRead);
          }
          for (const readId of reads) {
            if (readId === target) continue;
            builder.addEdge({
              source: readId,
              target,
              type: 'DATA_DEPENDENCY',
              confidence: 'inferred',
              location: { filePath: relativeOf(node), ...locate(node) },
              metadata: { relationship: 'assignment' }
            });
          }
          for (const call of this.collectCalls(node.right)) {
            const resolved = targetIdForCall(call);
            if (!resolved.id) continue;
            builder.addEdge({
              source: resolved.id,
              target,
              type: 'DATA_DEPENDENCY',
              confidence: 'inferred',
              location: { filePath: relativeOf(node), ...locate(node) },
              metadata: { relationship: 'return-value' }
            });
          }
        }
      }

      if (
        (ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        const target = resolveVariableNode(node.operand);
        if (target) {
          builder.addEdge({
            source: target,
            target,
            type: 'DATA_DEPENDENCY',
            confidence: 'inferred',
            location: { filePath: relativeOf(node), ...locate(node) },
            metadata: { relationship: 'increment' }
          });
        }
      }

      if ((ts.isCallExpression(node) || ts.isNewExpression(node)) && node.arguments) {
        const resolved = targetIdForCall(node);
        const parameterIds = resolved.id ? parametersByFunction.get(resolved.id) ?? [] : [];
        for (let index = 0; index < node.arguments.length; index += 1) {
          const argument = node.arguments[index]!;
          const parameterId = parameterIds[index];
          if (!parameterId) continue;
          for (const readId of this.collectReadNodes(argument, resolveVariableNode)) {
            builder.addEdge({
              source: readId,
              target: parameterId,
              type: 'DATA_DEPENDENCY',
              confidence: 'inferred',
              location: { filePath: relativeOf(argument), ...locate(argument) },
              metadata: { relationship: 'argument', index: String(index) }
            });
          }
        }
      }

      if (ts.isIdentifier(node)) {
        const variable = resolveVariableNode(node);
        if (variable && variable !== owner) {
          builder.addEdge({
            source: owner,
            target: variable,
            type: 'USES',
            confidence: 'resolved',
            location: { filePath: relativeOf(node), ...locate(node) }
          });
        }
      }

      if (ts.isReturnStatement(node) && node.expression) {
        const functionNode = owner;
        const ownerNode = builder.getNode(owner);
        if (ownerNode && (ownerNode.kind === 'function' || ownerNode.kind === 'method')) {
          for (const readId of this.collectReadNodes(node.expression, resolveVariableNode)) {
            builder.addEdge({
              source: readId,
              target: functionNode,
              type: 'DATA_DEPENDENCY',
              confidence: 'inferred',
              location: { filePath: relativeOf(node), ...locate(node) },
              metadata: { relationship: 'return-value-source' }
            });
          }
        }
      }

      if (ts.isIfStatement(node)) {
        addControlDependencies(node.expression, node.thenStatement, node);
        addControlDependencies(node.expression, node.elseStatement, node);
      } else if (ts.isWhileStatement(node) || ts.isDoStatement(node)) {
        addControlDependencies(node.expression, node.statement, node);
      } else if (ts.isForStatement(node)) {
        if (node.condition) {
          addControlDependencies(node.condition, node.statement, node);
        } else if (node.initializer && !ts.isVariableDeclarationList(node.initializer)) {
          addControlDependencies(node.initializer, node.statement, node);
        }
      } else if (ts.isForOfStatement(node) || ts.isForInStatement(node)) {
        addControlDependencies(node.expression, node.statement, node);
      } else if (ts.isSwitchStatement(node)) {
        for (const clause of node.caseBlock.clauses) {
          addControlDependencies(node.expression, clause, node);
        }
      }

      ts.forEachChild(node, (child) => processFlowNode(child, fileId));
    };

    for (const [key, sourceFile] of projectFiles) {
      const fileId = fileNodeIds.get(key);
      if (!fileId) continue;
      const sourceRelative = projectRelative(options.projectRoot, sourceFile.fileName);

      for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement) && statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
          const moduleName = statement.moduleSpecifier.text;
          const resolved = ts.resolveModuleName(
            moduleName,
            sourceFile.fileName,
            compilerOptions,
            ts.sys
          ).resolvedModule;
          if (resolved) {
            const targetFile = projectFiles.get(this.fileKey(resolved.resolvedFileName));
            const targetFileId = targetFile ? fileNodeIds.get(this.fileKey(targetFile.fileName)) : undefined;
            if (targetFileId) {
              builder.addEdge({
                source: fileId,
                target: targetFileId,
                type: 'IMPORTS',
                confidence: 'resolved',
                location: { filePath: sourceRelative, ...locate(statement) },
                metadata: { module: moduleName }
              });
            }
          }
          if (statement.importClause) {
            const bindings: ts.Node[] = [];
            if (statement.importClause.name) bindings.push(statement.importClause.name);
            if (statement.importClause.namedBindings) {
              if (ts.isNamedImports(statement.importClause.namedBindings)) {
                for (const element of statement.importClause.namedBindings.elements) bindings.push(element.name);
              } else {
                bindings.push(statement.importClause.namedBindings.name);
              }
            }
            for (const binding of bindings) {
              const symbol = checker.getSymbolAtLocation(binding);
              const declaration = resolveSymbolDeclaration(symbol);
              const target = resolveDeclId(declaration);
              if (target) {
                builder.addEdge({
                  source: fileId,
                  target,
                  type: 'REFERENCES',
                  confidence: 'resolved',
                  location: { filePath: sourceRelative, ...locate(binding) },
                  metadata: { module: moduleName }
                });
              }
            }
          }
        } else if (
          ts.isExportDeclaration(statement) &&
          statement.moduleSpecifier &&
          ts.isStringLiteral(statement.moduleSpecifier)
        ) {
          const resolved = ts.resolveModuleName(
            statement.moduleSpecifier.text,
            sourceFile.fileName,
            compilerOptions,
            ts.sys
          ).resolvedModule;
          if (resolved) {
            const targetFile = projectFiles.get(this.fileKey(resolved.resolvedFileName));
            const targetFileId = targetFile ? fileNodeIds.get(this.fileKey(targetFile.fileName)) : undefined;
            if (targetFileId) {
              builder.addEdge({
                source: fileId,
                target: targetFileId,
                type: 'EXPORTS',
                confidence: 'resolved',
                location: { filePath: sourceRelative, ...locate(statement) },
                metadata: { reexport: statement.moduleSpecifier.text }
              });
            }
          }
        }
      }

      const visitCalls = (node: ts.Node): void => {
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          const resolved = targetIdForCall(node);
          if (resolved.id) {
            const source = nearestFlowContainer(node, fileId);
            builder.addEdge({
              source,
              target: resolved.id,
              type: 'CALLS',
              confidence: resolved.confidence,
              location: { filePath: relativeOf(node), ...locate(node) },
              metadata: {
                callee: resolved.name,
                site: `${relativeOf(node)}:${locate(node).startLine}`
              }
            });
          }
        }
        ts.forEachChild(node, visitCalls);
      };
      visitCalls(sourceFile);

      processFlowNode(sourceFile, fileId);
      options.onProgress?.(`TypeScript analysis: ${sourceRelative}`);
    }

    const syntactic = program
      .getSyntacticDiagnostics()
      .filter((diagnostic) => projectFiles.has(this.fileKey(diagnostic.file?.fileName ?? '')));
    for (const diagnostic of syntactic.slice(0, 25)) {
      const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ');
      diagnostics.push({
        severity: diagnostic.category === ts.DiagnosticCategory.Error ? 'error' : 'warning',
        message,
        code: `TS${diagnostic.code}`,
        filePath: diagnostic.file ? projectRelative(options.projectRoot, diagnostic.file.fileName) : undefined,
        line: diagnostic.file
          ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1
          : undefined
      });
    }
    unsupported.push(
      'Dynamic property access and eval-based dispatch are reported as unresolved.',
      'Interface and type-only declarations have no runtime call edges.',
      'Data dependencies are variable-level (def-use), not SSA-level.'
    );

    const finalized = builder.finalize({ maxNodes: options.maxNodes });
    if (finalized.droppedNodes > 0) {
      diagnostics.push({
        severity: 'warning',
        message: `Graph node limit reached; ${finalized.droppedNodes} nodes were omitted.`,
        code: 'IMPACTSCOPE_NODE_LIMIT'
      });
    }
    if (finalized.droppedEdges > 0) {
      diagnostics.push({
        severity: 'warning',
        message: `${finalized.droppedEdges} edges were omitted due to graph limits.`,
        code: 'IMPACTSCOPE_EDGE_LIMIT'
      });
    }

    diagnostics.push({
      severity: 'info',
      message: `Analyzed ${projectFiles.size} TypeScript/JavaScript files in ${Date.now() - started} ms.`,
      code: 'IMPACTSCOPE_TS_SUMMARY'
    });

    const languagesPresent = new Set<LanguageId>();
    for (const sourceFile of projectFiles.values()) languagesPresent.add(this.languageOf(sourceFile.fileName));
    if (languagesPresent.has('javascript')) {
      unsupported.push('JavaScript files are analyzed with allowJs; type-dependent edges are inferred.');
    }

    return {
      language: 'typescript',
      languages: Array.from(languagesPresent).sort(),
      filesAnalyzed: projectFiles.size,
      nodes: finalized.nodes,
      edges: finalized.edges,
      capabilities: this.capabilities(),
      diagnostics,
      unsupported,
      droppedNodes: finalized.droppedNodes,
      droppedEdges: finalized.droppedEdges
    };
  }

  private compilerOptions(projectRoot: string): ts.CompilerOptions {
    const base: ts.CompilerOptions = {
      allowJs: true,
      checkJs: false,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      jsx: ts.JsxEmit.Preserve,
      skipLibCheck: true,
      esModuleInterop: true,
      resolveJsonModule: true,
      maxNodeModuleJsDepth: 0,
      types: []
    };
    const configPath = ts.findConfigFile(projectRoot, ts.sys.fileExists, 'tsconfig.json');
    if (!configPath) return base;
    try {
      const read = ts.readConfigFile(configPath, ts.sys.readFile);
      if (read.error) return base;
      const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, projectRoot);
      // Project options win (module, resolution, jsx, paths); only the flags
      // required for a read-only analysis program are forced.
      return {
        ...base,
        ...parsed.options,
        noEmit: true,
        allowJs: true,
        skipLibCheck: true
      };
    } catch {
      return base;
    }
  }

  private languageOf(fileName: string): LanguageId {
    const lower = fileName.toLowerCase();
    if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) {
      return 'javascript';
    }
    return 'typescript';
  }

  private fileKey(fileName: string): string {
    return path.resolve(fileName).replace(/\\/g, '/').toLowerCase();
  }

  private propertyNames(name: ts.PropertyName): ts.Node[] {
    if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      return [name];
    }
    return [];
  }

  private bindingNames(name: ts.BindingName): ts.Identifier[] {
    if (ts.isIdentifier(name)) return [name];
    const result: ts.Identifier[] = [];
    for (const element of name.elements) {
      if (ts.isOmittedExpression(element)) continue;
      result.push(...this.bindingNames(element.name));
    }
    return result;
  }

  private collectReadNodes(
    node: ts.Node,
    resolveVariableNode: (node: ts.Node) => string | undefined
  ): Set<string> {
    const result = new Set<string>();
    const visit = (current: ts.Node, root: boolean): void => {
      if (!root && (ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current) || ts.isArrowFunction(current) || ts.isClassDeclaration(current) || ts.isClassExpression(current))) {
        return;
      }
      if (ts.isIdentifier(current)) {
        const id = resolveVariableNode(current);
        if (id) {
          result.add(id);
          return;
        }
      }
      ts.forEachChild(current, (child) => visit(child, false));
    };
    visit(node, true);
    return result;
  }

  private collectCalls(node: ts.Node): Array<ts.CallExpression | ts.NewExpression> {
    const result: Array<ts.CallExpression | ts.NewExpression> = [];
    const visit = (current: ts.Node, root: boolean): void => {
      if (!root && (ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current) || ts.isArrowFunction(current) || ts.isClassDeclaration(current) || ts.isClassExpression(current))) {
        return;
      }
      if (ts.isCallExpression(current) || ts.isNewExpression(current)) result.push(current);
      ts.forEachChild(current, (child) => visit(child, false));
    };
    visit(node, true);
    return result;
  }

  private capabilities(): LanguageCapabilities {
    return {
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
        'Calls are resolved with the TypeScript checker, including cross-file imports.',
        'Data dependencies are variable-level def-use edges; SSA precision is not claimed.',
        'Control dependencies are coarse: condition variables to assignments/calls inside controlled regions.',
        'Unresolved and library calls become external nodes with unresolved confidence.'
      ]
    };
  }
}
