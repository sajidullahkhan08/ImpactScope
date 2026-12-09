import * as assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AiService, buildPrompt } from '../../ai/aiService';
import { MockAiProvider } from '../../ai/mockProvider';
import { OpenAiCompatibleProvider } from '../../ai/openaiProvider';
import { AiSuggestionRequest } from '../../ai/types';

const REQUEST: AiSuggestionRequest = {
  question: 'Can this loop be simplified?',
  element: {
    name: 'buildReport',
    kind: 'method',
    language: 'typescript',
    filePath: 'src/report.ts',
    startLine: 4,
    endLine: 12
  },
  codeSnippet: 'for (const row of rows) { text += row; }',
  evidence: [
    { id: 'e1', kind: 'verified', statement: 'buildReport is called by main.', source: 'impact graph' },
    { id: 'e2', kind: 'inference', statement: 'rows is probably small.' }
  ],
  consent: { sendSourceCode: true, sendFilePaths: true, sendDependencySummary: true }
};

const RESPONSE_JSON = JSON.stringify({
  summary: 'Collect parts and join once.',
  suggestions: [
    {
      title: 'Use an array accumulator',
      rationale: 'The verified call site does not observe intermediate strings.',
      confidence: 'medium',
      changes: [
        {
          filePath: 'src/report.ts',
          startLine: 5,
          endLine: 7,
          before: 'text += row;',
          after: 'parts.push(String(row));'
        }
      ],
      evidenceRefs: ['e1'],
      risks: ['Changes intermediate observability.']
    }
  ],
  notes: ['No benchmark was run.']
});

describe('AI prompt construction', () => {
  it('includes approved code and verified facts only when consent allows', () => {
    const allowed = buildPrompt(REQUEST);
    assert.equal(allowed.codeIncluded, true);
    assert.ok(allowed.userPrompt.includes('text += row'));
    assert.ok(allowed.userPrompt.includes('[e1] buildReport is called by main.'));
    assert.ok(allowed.userPrompt.includes('INFERENCES AND SPECULATION'));
    assert.deepEqual(allowed.evidenceIds, ['e1', 'e2']);
    assert.ok(allowed.userPrompt.length <= 24_000);
  });

  it('withholds code, paths, and dependency facts without consent', () => {
    const withheld = buildPrompt({
      ...REQUEST,
      consent: { sendSourceCode: false, sendFilePaths: false, sendDependencySummary: false }
    });
    assert.equal(withheld.codeIncluded, false);
    assert.ok(!withheld.userPrompt.includes('text += row'));
    assert.ok(!withheld.userPrompt.includes('src/report.ts'));
    assert.ok(!withheld.userPrompt.includes('buildReport is called by main'));
    assert.ok(withheld.userPrompt.includes('withheld by user consent'));
  });
});

describe('AI response validation', () => {
  it('accepts a well-formed response from a mock provider', async () => {
    const provider = new MockAiProvider(() => RESPONSE_JSON);
    const result = await new AiService(provider).analyze(REQUEST);
    assert.equal(result.ok, true);
    assert.equal(result.response?.suggestions.length, 1);
    assert.equal(result.response?.suggestions[0]?.changes[0]?.after, 'parts.push(String(row));');
    assert.equal(result.issues.filter(issue => issue.severity === 'error').length, 0);
    assert.equal(provider.requests.length, 1);
    assert.ok(provider.requests[0]!.userPrompt.includes('text += row'));
  });

  it('never sends source code when consent is disabled', async () => {
    const provider = new MockAiProvider(() => RESPONSE_JSON);
    await new AiService(provider).analyze({
      ...REQUEST,
      consent: { sendSourceCode: false, sendFilePaths: true, sendDependencySummary: true }
    });
    const sent = provider.requests[0]!;
    assert.ok(!sent.userPrompt.includes('text += row'));
    assert.ok(sent.systemPrompt.length > 0);
  });

  it('rejects non-JSON output instead of guessing', async () => {
    const provider = new MockAiProvider(() => 'I think you should refactor this.');
    const result = await new AiService(provider).analyze(REQUEST);
    assert.equal(result.ok, false);
    assert.equal(result.response, undefined);
    assert.ok(result.issues.some(issue => issue.code === 'INVALID_JSON'));
  });

  it('drops changes to files outside the approved context', async () => {
    const provider = new MockAiProvider(() =>
      JSON.stringify({
        summary: 'Touch unrelated files.',
        suggestions: [
          {
            title: 'Rewrite everything',
            rationale: 'Guess.',
            confidence: 'high',
            changes: [
              { filePath: 'src/other.ts', startLine: 1, endLine: 1, before: 'a', after: 'b' }
            ],
            evidenceRefs: ['e1'],
            risks: []
          }
        ],
        notes: []
      })
    );
    const result = await new AiService(provider).analyze(REQUEST);
    assert.equal(result.response?.suggestions[0]?.changes.length, 0);
    assert.ok(result.issues.some(issue => issue.code === 'UNAPPROVED_FILE'));
  });

  it('flags unknown evidence references and unverified changes', async () => {
    const provider = new MockAiProvider(() =>
      JSON.stringify({
        summary: 'Suggestion without support.',
        suggestions: [
          {
            title: 'Unsupported change',
            rationale: 'Trust me.',
            confidence: 'low',
            changes: [
              { filePath: 'src/report.ts', startLine: 5, endLine: 5, before: 'a', after: 'b' }
            ],
            evidenceRefs: ['missing'],
            risks: []
          }
        ],
        notes: []
      })
    );
    const result = await new AiService(provider).analyze(REQUEST);
    const codes = result.issues.map(issue => issue.code);
    assert.ok(codes.includes('UNKNOWN_EVIDENCE_REF'));
    assert.ok(codes.includes('UNVERIFIED_CHANGE'));
  });

  it('flags unmeasured performance claims', async () => {
    const provider = new MockAiProvider(() =>
      JSON.stringify({
        summary: 'Faster loop.',
        suggestions: [
          {
            title: 'Speed up',
            rationale: 'This is 40% faster in my experience.',
            confidence: 'high',
            changes: [],
            evidenceRefs: ['e1'],
            risks: []
          }
        ],
        notes: []
      })
    );
    const result = await new AiService(provider).analyze(REQUEST);
    assert.ok(result.issues.some(issue => issue.code === 'UNVERIFIED_PERFORMANCE_CLAIM'));
  });

  it('refuses to run without a configured provider', async () => {
    await assert.rejects(new AiService(undefined).analyze(REQUEST), /No AI provider is configured/);
  });
});

describe('OpenAI-compatible provider', () => {
  it('sends the configured model and key without leaking the key in errors', async () => {
    let captured: { url: string; init?: RequestInit } | undefined;
    const fetchImpl = (async (url: string | URL | Request, init?: RequestInit) => {
      captured = { url: String(url), init };
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ choices: [{ message: { content: RESPONSE_JSON } }], model: 'test-model' })
      } as unknown as Response;
    }) as typeof fetch;
    const provider = new OpenAiCompatibleProvider(
      { id: 'openai-compatible', baseUrl: 'https://example.invalid/v1/', model: 'test-model' },
      'secret-key-value',
      fetchImpl
    );
    const response = await provider.complete({ systemPrompt: 's', userPrompt: 'u', jsonMode: true });
    assert.equal(response.text, RESPONSE_JSON);
    assert.equal(captured?.url, 'https://example.invalid/v1/chat/completions');
    const headers = captured?.init?.headers as Record<string, string>;
    assert.equal(headers.Authorization, 'Bearer secret-key-value');
    const body = JSON.parse(String(captured?.init?.body));
    assert.equal(body.model, 'test-model');
    assert.deepEqual(body.response_format, { type: 'json_object' });

    const failingFetch = (async () =>
      ({ ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({}) }) as unknown as Response) as typeof fetch;
    const failing = new OpenAiCompatibleProvider(
      { id: 'openai-compatible', baseUrl: 'https://example.invalid/v1', model: 'test-model' },
      'secret-key-value',
      failingFetch
    );
    await assert.rejects(failing.complete({ systemPrompt: 's', userPrompt: 'u', jsonMode: true }), error => {
      assert.ok(!String((error as Error).message).includes('secret-key-value'));
      assert.ok(String((error as Error).message).includes('HTTP 401'));
      return true;
    });
  });
});
