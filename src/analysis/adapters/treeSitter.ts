import * as path from 'path';

export interface Point {
  row: number;
  column: number;
}

export interface SyntaxNode {
  type: string;
  text: string;
  startPosition: Point;
  endPosition: Point;
  readonly parent: SyntaxNode | null;
  readonly namedChildren: SyntaxNode[];
  readonly children: SyntaxNode[];
  childForFieldName(name: string): SyntaxNode | null;
}

export interface SyntaxTree {
  readonly rootNode: SyntaxNode;
  delete?: () => void;
}

export interface ParserInstance {
  parse(source: string): SyntaxTree;
  setLanguage(language: unknown): void;
  delete?: () => void;
}

interface RuntimeModule {
  Parser: {
    init(options?: { locateFile?: (file: string) => string }): Promise<void>;
    new (): ParserInstance;
  };
  Language: {
    load(filePath: string): Promise<unknown>;
  };
}

// The wasm package ships a web-tree-sitter build without TypeScript declarations.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const runtime = require('@vscode/tree-sitter-wasm') as RuntimeModule;

let initPromise: Promise<string> | undefined;
const languageCache = new Map<string, Promise<unknown>>();

function wasmDirectory(): string {
  const entry = require.resolve('@vscode/tree-sitter-wasm');
  return path.dirname(entry);
}

async function ensureInitialized(): Promise<string> {
  if (!initPromise) {
    const directory = wasmDirectory();
    initPromise = runtime.Parser.init({
      locateFile: (file: string) => path.join(directory, file)
    }).then(() => directory);
  }
  return initPromise;
}

export async function createParser(grammarFile: string): Promise<ParserInstance> {
  const directory = await ensureInitialized();
  let languagePromise = languageCache.get(grammarFile);
  if (!languagePromise) {
    languagePromise = runtime.Language.load(path.join(directory, grammarFile));
    languageCache.set(grammarFile, languagePromise);
  }
  const language = await languagePromise;
  const parser = new runtime.Parser();
  parser.setLanguage(language);
  return parser;
}
