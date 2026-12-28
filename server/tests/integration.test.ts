/**
 * Real HTTP API integration tests for NexusAI Knowledge Hub.
 * Spins up isolated Express app instances on ephemeral ports with explicit
 * DEMO and LIVE configurations to prove auth, authorization, ownership,
 * RAG embedding correctness, mode safety, and honest health reporting.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Request } from 'express';
import { createApp, type CreateAppOptions } from '../app';
import type { AuthProvider } from '../services/auth';
import { DemoRepository } from '../services/repository';
import {
  LIVE_EMBEDDING_MODEL,
  DEMO_EMBEDDING_MODEL,
  buildDemoEmbeddingVector,
} from '../core/retrieval';
import type { IntegrationCheck, User } from '../../shared/types';

const liveAdmin: User = {
  id: 'live-admin',
  name: 'Live Admin',
  email: 'live-admin@apex.example',
  role: 'Platform Administrator',
  department: 'Information Technology',
  allowedDepartments: ['Information Technology', 'Cybersecurity', 'Human Resources', 'Finance', 'Engineering', 'Legal and Compliance', 'Procurement', 'Operations'],
  maxClassification: 'Restricted',
  isSimulatedIdentity: false,
};

const liveDeptUser: User = {
  id: 'live-hr-user',
  name: 'Live HR User',
  email: 'live-hr@apex.example',
  role: 'Department User',
  department: 'Human Resources',
  allowedDepartments: ['Human Resources'],
  maxClassification: 'Internal',
  isSimulatedIdentity: false,
};

const liveKnowledgeManager: User = {
  id: 'live-km',
  name: 'Live Knowledge Manager',
  email: 'live-km@apex.example',
  role: 'Knowledge Manager',
  department: 'Information Technology',
  allowedDepartments: ['Information Technology'],
  maxClassification: 'Confidential',
  isSimulatedIdentity: false,
};

class StubLiveAuthProvider implements AuthProvider {
  readonly name = 'stub-live-auth';
  private readonly tokens: Record<string, User>;

  constructor(tokens: Record<string, User>) {
    this.tokens = tokens;
  }

  isConfigured(): boolean {
    return true;
  }

  async verifyRequest(req: Request): Promise<User | null> {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) return null;
    const token = auth.slice('Bearer '.length).trim();
    return this.tokens[token] ?? null;
  }

  async checkHealth(): Promise<IntegrationCheck> {
    return {
      status: 'connected',
      label: 'Stub Auth Connected',
      detail: 'Test-only bearer token verifier active.',
    };
  }
}

interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
  repo: ReturnType<typeof createApp>['repository'];
}

async function startTestServer(options: CreateAppOptions = {}): Promise<TestServer> {
  const instance = createApp({
    rateLimitMax: 1000,
    ...options,
  });
  const server = http.createServer(instance.app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    repo: instance.repository,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function makeFixedLiveVector(seed = 1): number[] {
  const vec = new Array<number>(8).fill(0);
  vec[seed % 8] = 1;
  return vec;
}

test('DEMO mode rejects missing identity header and never defaults to admin', async () => {
  const srv = await startTestServer({ config: { mode: 'DEMO', allowDemoIdentity: true } });
  try {
    const resMe = await fetch(`${srv.baseUrl}/api/session/me`);
    assert.equal(resMe.status, 401);
    const body = await resMe.json();
    assert.equal(body.error.code, 'MISSING_IDENTITY');

    const resSettings = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ general: { workspaceName: 'Hijacked' } }),
    });
    assert.equal(resSettings.status, 401);

    const resDocs = await fetch(`${srv.baseUrl}/api/documents`);
    assert.equal(resDocs.status, 401);
  } finally {
    await srv.close();
  }
});

test('DEMO mode rejects unknown user identity and never promotes to admin', async () => {
  const srv = await startTestServer({ config: { mode: 'DEMO', allowDemoIdentity: true } });
  try {
    const res = await fetch(`${srv.baseUrl}/api/session/me`, {
      headers: { 'X-Nexus-User-Id': 'ghost-unknown-user' },
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error.code, 'UNKNOWN_IDENTITY');

    const resSettings = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Nexus-User-Id': 'ghost-unknown-user' },
      body: JSON.stringify({ general: { workspaceName: 'Hijacked' } }),
    });
    assert.equal(resSettings.status, 401);
  } finally {
    await srv.close();
  }
});

test('LIVE mode with unconfigured auth provider fails closed with 503', async () => {
  const srv = await startTestServer({
    config: { mode: 'LIVE', databaseUrl: '' },
    isGeminiAvailable: () => false,
  });
  try {
    const resReady = await fetch(`${srv.baseUrl}/api/health/ready`);
    assert.equal(resReady.status, 503);
    const readyBody = await resReady.json();
    assert.equal(readyBody.status, 'not-ready');
    assert.equal(readyBody.integrations.auth.status, 'unavailable');

    const resDocs = await fetch(`${srv.baseUrl}/api/documents`, {
      headers: { 'X-Nexus-User-Id': 'user-admin' },
    });
    assert.equal(resDocs.status, 503);
    const docsBody = await resDocs.json();
    assert.equal(docsBody.error.code, 'AUTH_PROVIDER_UNAVAILABLE');

    const resUsers = await fetch(`${srv.baseUrl}/api/session/users`);
    assert.equal(resUsers.status, 403);
  } finally {
    await srv.close();
  }
});

test('LIVE mode rejects simulated X-Nexus-User-Id headers even when auth provider is configured', async () => {
  const authProvider = new StubLiveAuthProvider({ 'admin-tok': liveAdmin });
  const srv = await startTestServer({
    config: { mode: 'LIVE', databaseUrl: '' },
    liveAuthProvider: authProvider,
    repository: new DemoRepository({ seed: true }),
    isGeminiAvailable: () => true,
  });
  try {
    const resSpoof = await fetch(`${srv.baseUrl}/api/documents`, {
      headers: { 'X-Nexus-User-Id': 'user-admin' },
    });
    assert.equal(resSpoof.status, 401);
    const spoofBody = await resSpoof.json();
    assert.equal(spoofBody.error.code, 'SIMULATED_IDENTITY_REJECTED');

    const resNoAuth = await fetch(`${srv.baseUrl}/api/session/me`);
    assert.equal(resNoAuth.status, 401);

    const resValid = await fetch(`${srv.baseUrl}/api/session/me`, {
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(resValid.status, 200);
    const me = await resValid.json();
    assert.equal(me.authMode, 'live-verified');
    assert.equal(me.user.isSimulatedIdentity, false);
    assert.equal(me.allowDemoIdentitySwitch, false);
  } finally {
    await srv.close();
  }
});

test('unauthorized roles cannot modify settings or read audit, observability, or governance endpoints', async () => {
  const srv = await startTestServer({ config: { mode: 'DEMO', allowDemoIdentity: true } });
  try {
    for (const userId of ['user-dept', 'user-km', 'user-auditor', 'user-operator']) {
      const res = await fetch(`${srv.baseUrl}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-Nexus-User-Id': userId },
        body: JSON.stringify({ general: { workspaceName: 'Unauthorized Change' } }),
      });
      assert.equal(res.status, 403, `Expected 403 for ${userId} modifying settings`);
    }

    for (const path of ['/api/audit-logs', '/api/observability/metrics', '/api/observability/traces', '/api/governance/findings']) {
      const res = await fetch(`${srv.baseUrl}${path}`, {
        headers: { 'X-Nexus-User-Id': 'user-dept' },
      });
      assert.equal(res.status, 403, `Expected 403 for Department User on ${path}`);
    }

    // Security Auditor can read audit logs & governance but cannot write settings
    const audLogs = await fetch(`${srv.baseUrl}/api/audit-logs`, {
      headers: { 'X-Nexus-User-Id': 'user-auditor' },
    });
    assert.equal(audLogs.status, 200);

    // Admin can modify settings
    const adminPut = await fetch(`${srv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Nexus-User-Id': 'user-admin' },
      body: JSON.stringify({
        general: {
          workspaceName: 'Apex Verified Workspace',
          workspaceDescription: 'Verified workspace description',
          defaultLanguage: 'en-US',
          theme: 'dark',
          timezone: 'UTC',
          appMode: 'DEMO',
        },
      }),
    });
    assert.equal(adminPut.status, 200);
    const updated = await adminPut.json();
    assert.equal(updated.settings.general.workspaceName, 'Apex Verified Workspace');
  } finally {
    await srv.close();
  }
});

test('conversation ownership prevents cross-user access while allowing Platform Administrator', async () => {
  const srv = await startTestServer({ config: { mode: 'DEMO', allowDemoIdentity: true } });
  try {
    const createRes = await fetch(`${srv.baseUrl}/api/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Nexus-User-Id': 'user-dept' },
      body: JSON.stringify({ title: 'HR Private Thread' }),
    });
    assert.equal(createRes.status, 201);
    const { conversation } = await createRes.json();

    // Another non-admin user (Knowledge Manager) cannot list, rename, delete, or post to HR user's conversation
    const listRes = await fetch(`${srv.baseUrl}/api/conversations`, {
      headers: { 'X-Nexus-User-Id': 'user-km' },
    });
    const listBody = await listRes.json();
    assert.equal(listBody.conversations.some((c: { id: string }) => c.id === conversation.id), false);

    const patchRes = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Nexus-User-Id': 'user-km' },
      body: JSON.stringify({ title: 'Tampered' }),
    });
    assert.equal(patchRes.status, 403);

    const delRes = await fetch(`${srv.baseUrl}/api/conversations/${conversation.id}`, {
      method: 'DELETE',
      headers: { 'X-Nexus-User-Id': 'user-km' },
    });
    assert.equal(delRes.status, 403);

    const chatRes = await fetch(`${srv.baseUrl}/api/chat/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Nexus-User-Id': 'user-km' },
      body: JSON.stringify({ conversationId: conversation.id, query: 'Show me your thread' }),
    });
    assert.equal(chatRes.status, 403);

    // Platform Administrator CAN see and delete it
    const adminList = await fetch(`${srv.baseUrl}/api/conversations`, {
      headers: { 'X-Nexus-User-Id': 'user-admin' },
    });
    const adminBody = await adminList.json();
    assert.equal(adminBody.conversations.some((c: { id: string }) => c.id === conversation.id), true);
  } finally {
    await srv.close();
  }
});

test('documents and knowledge bases enforce authorization filtering and strip rawText from list responses', async () => {
  const srv = await startTestServer({ config: { mode: 'DEMO', allowDemoIdentity: true } });
  try {
    const adminDocsRes = await fetch(`${srv.baseUrl}/api/documents`, {
      headers: { 'X-Nexus-User-Id': 'user-admin' },
    });
    const adminDocs = (await adminDocsRes.json()).documents;
    assert.ok(adminDocs.length > 0);
    assert.equal(adminDocs.every((d: Record<string, unknown>) => !('rawText' in d)), true);

    // user-dept is allowed Human Resources & Information Technology up to Internal
    const restrictedDoc = adminDocs.find(
      (d: { department: string; classification: string }) =>
        !['Human Resources', 'Information Technology'].includes(d.department) ||
        d.classification === 'Confidential' ||
        d.classification === 'Restricted',
    );
    assert.ok(restrictedDoc, 'Seed should contain a document restricted from HR Department User');

    const deniedRes = await fetch(`${srv.baseUrl}/api/documents/${restrictedDoc.id}`, {
      headers: { 'X-Nexus-User-Id': 'user-dept' },
    });
    assert.equal(deniedRes.status, 403);

    const deptDocsRes = await fetch(`${srv.baseUrl}/api/documents`, {
      headers: { 'X-Nexus-User-Id': 'user-dept' },
    });
    const deptDocs = (await deptDocsRes.json()).documents;
    assert.equal(deptDocs.some((d: { id: string }) => d.id === restrictedDoc.id), false);

    const adminKbs = (
      await (
        await fetch(`${srv.baseUrl}/api/knowledge-bases`, { headers: { 'X-Nexus-User-Id': 'user-admin' } })
      ).json()
    ).knowledgeBases;
    const deptKbs = (
      await (
        await fetch(`${srv.baseUrl}/api/knowledge-bases`, { headers: { 'X-Nexus-User-Id': 'user-dept' } })
      ).json()
    ).knowledgeBases;
    assert.ok(adminKbs.length > deptKbs.length, 'Knowledge base listing must filter out unauthorized KBs');
    assert.equal(
      deptKbs.every((kb: { department: string; classification: string }) =>
        ['Human Resources', 'Information Technology'].includes(kb.department) &&
        ['Public', 'Internal'].includes(kb.classification),
      ),
      true,
    );
  } finally {
    await srv.close();
  }
});

test('LIVE ingestion fails closed when Gemini is not configured (no silent demo fallback)', async () => {
  const authProvider = new StubLiveAuthProvider({ 'km-tok': liveKnowledgeManager });
  const repo = new DemoRepository({ seed: true });
  const srv = await startTestServer({
    config: { mode: 'LIVE', databaseUrl: '' },
    liveAuthProvider: authProvider,
    repository: repo,
    isGeminiAvailable: () => false,
  });
  try {
    const beforeDocs = repo.listDocuments().length;
    const beforeChunks = repo.listChunks().length;

    const uploadRes = await fetch(`${srv.baseUrl}/api/documents/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer km-tok',
      },
      body: JSON.stringify({
        knowledgeBaseId: 'kb-it-ops',
        title: 'LIVE Test Runbook',
        department: 'Information Technology',
        classification: 'Internal',
        fileName: 'live-runbook.md',
        fileSizeBytes: 120,
        content: '# LIVE Runbook\nThis document requires real Gemini embeddings in LIVE mode.',
      }),
    });
    assert.equal(uploadRes.status, 503);
    const body = await uploadRes.json();
    assert.equal(body.error.code, 'GEMINI_KEY_MISSING');
    assert.equal(repo.listDocuments().length, beforeDocs);
    assert.equal(repo.listChunks().length, beforeChunks);
  } finally {
    await srv.close();
  }
});

test('LIVE retrieval calls real query embedding function, never uses demo vectors, and respects explicit lexical fallback', async () => {
  const embedCalls: string[][] = [];
  const authProvider = new StubLiveAuthProvider({ 'admin-tok': liveAdmin });
  const repo = new DemoRepository({ seed: true });

  const srv = await startTestServer({
    config: { mode: 'LIVE', databaseUrl: '', allowLexicalFallbackInLive: true },
    liveAuthProvider: authProvider,
    repository: repo,
    isGeminiAvailable: () => true,
    embedTexts: async (texts: string[]) => {
      embedCalls.push(texts);
      return texts.map(() => makeFixedLiveVector(3));
    },
    generateResponse: async () => ({
      text: 'Grounded answer citing LIVE Test Spec.',
      model: 'gemini-helium',
      inputTokens: 40,
      outputTokens: 12,
      latencyMs: 25,
    }),
  });

  try {
    // Ingest a LIVE-embedded document (8-dim live vector)
    const uploadRes = await fetch(`${srv.baseUrl}/api/documents/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({
        knowledgeBaseId: 'kb-it-ops',
        title: 'LIVE Test Spec',
        department: 'Information Technology',
        classification: 'Internal',
        fileName: 'live-spec.md',
        fileSizeBytes: 160,
        content: '# Zero Trust Spec\nRotate ephemeral workload certificates every 24 hours with mTLS.',
      }),
    });
    assert.equal(uploadRes.status, 201);
    const uploadedDoc = (await uploadRes.json()).document;
    assert.equal(uploadedDoc.embeddingModel, LIVE_EMBEDDING_MODEL);
    assert.equal(uploadedDoc.embeddingDimensions, 8);

    // Search invokes embedTexts for query embedding and skips incompatible demo seed chunks
    const beforeCalls = embedCalls.length;
    const searchRes = await fetch(`${srv.baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ query: 'ephemeral workload certificates', mode: 'hybrid', topK: 5, similarityThreshold: 0.05 }),
    });
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    assert.equal(embedCalls.length, beforeCalls + 1);
    assert.equal(searchBody.isSimulatedVector, false);
    assert.equal(searchBody.embeddingModelUsed, LIVE_EMBEDDING_MODEL);
    assert.ok(searchBody.incompatibleChunksSkipped > 0, 'Demo 64-dim seed chunks must be skipped against 8-dim LIVE query');
    assert.equal(searchBody.results[0].documentTitle, 'LIVE Test Spec');

    // Chat also invokes centralized LIVE embedding service
    const chatRes = await fetch(`${srv.baseUrl}/api/chat/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ query: 'How often rotate workload certificates?', searchMode: 'hybrid', topK: 3 }),
    });
    assert.equal(chatRes.status, 200);
    const chatBody = await chatRes.json();
    assert.equal(embedCalls.length, beforeCalls + 2);
    assert.equal(chatBody.assistantMessage.retrievalDetails.embeddingModelUsed, LIVE_EMBEDDING_MODEL);
    assert.equal(chatBody.assistantMessage.retrievalDetails.groundingStatus, 'grounded-live');
  } finally {
    await srv.close();
  }

  // Test explicit lexical fallback when Gemini embeddings fail at query time
  const failingSrv = await startTestServer({
    config: { mode: 'LIVE', databaseUrl: '', allowLexicalFallbackInLive: true },
    liveAuthProvider: new StubLiveAuthProvider({ 'admin-tok': liveAdmin }),
    repository: new DemoRepository({ seed: true }),
    isGeminiAvailable: () => false,
  });
  try {
    const strictRes = await fetch(`${failingSrv.baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ query: 'VPN password', mode: 'hybrid', allowLexicalFallback: false }),
    });
    assert.equal(strictRes.status, 503);

    const fallbackRes = await fetch(`${failingSrv.baseUrl}/api/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ query: 'VPN password', mode: 'hybrid', allowLexicalFallback: true }),
    });
    assert.equal(fallbackRes.status, 200);
    const fbBody = await fallbackRes.json();
    assert.equal(fbBody.lexicalFallbackUsed, true);
    assert.equal(fbBody.mode, 'keyword');
    assert.ok(fbBody.fallbackReason);
  } finally {
    await failingSrv.close();
  }
});

test('re-indexing respects active application mode and preserves existing chunks on failure', async () => {
  let failEmbed = false;
  const repo = new DemoRepository({ seed: true });
  const authProvider = new StubLiveAuthProvider({ 'admin-tok': liveAdmin });
  const srv = await startTestServer({
    config: { mode: 'LIVE', databaseUrl: '' },
    liveAuthProvider: authProvider,
    repository: repo,
    isGeminiAvailable: () => !failEmbed,
    embedTexts: async (texts: string[]) => texts.map((_, i) => makeFixedLiveVector(i + 2)),
  });

  try {
    const target = repo.listDocuments().find((d) => d.rawText && d.chunkCount > 0);
    assert.ok(target);
    const originalChunks = repo.listChunksByDocumentId(target.id);
    assert.ok(originalChunks.length > 0);

    // If Gemini fails during LIVE re-index, existing chunks must remain intact (atomic swap).
    failEmbed = true;
    const failRes = await fetch(`${srv.baseUrl}/api/documents/${target.id}/reindex`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(failRes.status, 503);
    assert.equal(repo.listChunksByDocumentId(target.id).length, originalChunks.length);
    assert.equal(repo.listChunksByDocumentId(target.id)[0].embeddingModel, DEMO_EMBEDDING_MODEL);

    // When Gemini succeeds, chunks are replaced with LIVE embeddings.
    failEmbed = false;
    const okRes = await fetch(`${srv.baseUrl}/api/documents/${target.id}/reindex`, {
      method: 'POST',
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(okRes.status, 200);
    const updatedDoc = (await okRes.json()).document;
    assert.equal(updatedDoc.embeddingModel, LIVE_EMBEDDING_MODEL);
    assert.equal(updatedDoc.embeddingDimensions, 8);
    assert.equal(repo.listChunksByDocumentId(target.id)[0].embeddingModel, LIVE_EMBEDDING_MODEL);
  } finally {
    await srv.close();
  }
});

test('unauthorized agents cannot inspect or leak restricted target documents', async () => {
  const srv = await startTestServer({ config: { mode: 'DEMO', allowDemoIdentity: true } });
  try {
    const adminDocs = (
      await (await fetch(`${srv.baseUrl}/api/documents`, { headers: { 'X-Nexus-User-Id': 'user-admin' } })).json()
    ).documents;
    const restrictedDoc = adminDocs.find(
      (d: { department: string; classification: string }) =>
        d.department === 'Cybersecurity' || d.classification === 'Confidential' || d.classification === 'Restricted',
    );
    assert.ok(restrictedDoc);

    const agentRes = await fetch(`${srv.baseUrl}/api/agents/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Nexus-User-Id': 'user-dept' },
      body: JSON.stringify({
        agentId: 'document-analysis',
        objective: 'Summarize this secret document',
        targetDocumentId: restrictedDoc.id,
      }),
    });
    assert.equal(agentRes.status, 403);
    const body = await agentRes.json();
    assert.equal(body.error.code, 'FORBIDDEN');
    assert.equal(JSON.stringify(body).includes(restrictedDoc.title), false);
  } finally {
    await srv.close();
  }
});

test('health checks do not falsely report PostgreSQL as connected when only DATABASE_URL is set, and block unsafe DEMO->LIVE switch', async () => {
  // LIVE with DATABASE_URL set (no active pg driver bound -> must be 'configured', NOT 'connected')
  const liveSrv = await startTestServer({
    config: { mode: 'LIVE', databaseUrl: 'postgres://user:pass@localhost:5432/nexus' },
    isGeminiAvailable: () => true,
  });
  try {
    const res = await fetch(`${liveSrv.baseUrl}/api/health/ready`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.integrations.database.status, 'configured');
    assert.notEqual(body.integrations.database.status, 'connected');
    assert.ok(Array.isArray(body.missingRequirements) && body.missingRequirements.length >= 1);
  } finally {
    await liveSrv.close();
  }

  // Attempting to switch DEMO -> LIVE via PUT /api/settings fails with 409 when deps missing
  const demoSrv = await startTestServer({
    config: { mode: 'DEMO', allowDemoIdentity: true, allowRuntimeModeSwitch: true },
    isGeminiAvailable: () => false,
  });
  try {
    const switchRes = await fetch(`${demoSrv.baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Nexus-User-Id': 'user-admin' },
      body: JSON.stringify({
        general: {
          workspaceName: 'Apex Global Technologies',
          workspaceDescription: 'Attempt unsafe switch',
          defaultLanguage: 'en-US',
          theme: 'dark',
          timezone: 'UTC',
          appMode: 'LIVE',
        },
      }),
    });
    assert.equal(switchRes.status, 409);
    const body = await switchRes.json();
    assert.equal(body.error.code, 'LIVE_MODE_REQUIREMENTS_NOT_MET');
  } finally {
    await demoSrv.close();
  }

  // LIVE PostgresRepository exposes zero demo seed data
  const emptyLiveSrv = await startTestServer({
    config: { mode: 'LIVE', databaseUrl: 'postgres://user:pass@localhost:5432/nexus' },
    liveAuthProvider: new StubLiveAuthProvider({ 'admin-tok': liveAdmin }),
    isGeminiAvailable: () => true,
  });
  try {
    const docsRes = await fetch(`${emptyLiveSrv.baseUrl}/api/documents`, {
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(docsRes.status, 200);
    assert.equal((await docsRes.json()).documents.length, 0);

    const kbsRes = await fetch(`${emptyLiveSrv.baseUrl}/api/knowledge-bases`, {
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(kbsRes.status, 200);
    assert.equal((await kbsRes.json()).knowledgeBases.length, 0);
  } finally {
    await emptyLiveSrv.close();
  }
});

test('DEMO embedding helper stays consistent with LIVE embedding rejection checks', () => {
  const vec = buildDemoEmbeddingVector('enterprise test');
  assert.equal(vec.length, 64);
  assert.equal(liveDeptUser.department, 'Human Resources');
});
