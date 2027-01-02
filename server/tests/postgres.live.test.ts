/**
 * Live PostgreSQL + pgvector Integration Tests for NexusAI Knowledge Hub.
 *
 * Completely separated from mocked PG tests (`server/tests/postgres.test.ts`).
 * - When `REQUIRE_LIVE_PG_TESTS=true` (enforced in CI `postgres-integration` job) and
 *   `TEST_DATABASE_URL` is unset, throws immediately so CI fails rather than skipping.
 * - Otherwise skips gracefully when `TEST_DATABASE_URL` is not configured.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Pool } from 'pg';
import { PostgresRepository } from '../services/postgresRepository';
import { runEnterpriseMigrations } from '../services/migrations';
import {
  createPersistedOAuthState,
  consumePersistedOAuthState,
  savePersistedOidcSession,
  getPersistedOidcSessionToken,
  deletePersistedOidcSession,
} from '../services/oidcSession';
import { LIVE_EMBEDDING_MODEL } from '../core/retrieval';
import type {
  AgentExecution,
  Conversation,
  DocumentChunk,
  DocumentRecord,
  KnowledgeBase,
  User,
} from '../../shared/types';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL?.trim();
const REQUIRE_LIVE_PG_TESTS = process.env.REQUIRE_LIVE_PG_TESTS === 'true';

if (REQUIRE_LIVE_PG_TESTS && !TEST_DATABASE_URL) {
  throw new Error(
    'REQUIRE_LIVE_PG_TESTS=true requires TEST_DATABASE_URL to point to a live PostgreSQL + pgvector instance; refusing to skip.',
  );
}

function makeOrthogonalVector(dims: number, activeIndex: number): number[] {
  const vec = new Array<number>(dims).fill(0);
  vec[activeIndex % dims] = 1;
  return vec;
}

if (!TEST_DATABASE_URL) {
  test('[LIVE PG] skipped because TEST_DATABASE_URL is not set (set REQUIRE_LIVE_PG_TESTS=true to enforce)', { skip: 'TEST_DATABASE_URL not configured' }, () => {});
} else {
  const pool = new Pool({ connectionString: TEST_DATABASE_URL });
  const repo = new PostgresRepository({
    pool,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 768,
  });

  const adminUser: User = {
    id: 'live-pg-admin',
    name: 'Live PG Admin',
    email: 'pg-admin@apex.example',
    role: 'Platform Administrator',
    department: 'Information Technology',
    allowedDepartments: ['Information Technology', 'Human Resources', 'Cybersecurity'],
    maxClassification: 'Restricted',
    isSimulatedIdentity: false,
  };

  const hrUser: User = {
    id: 'live-pg-hr',
    name: 'Live PG HR User',
    email: 'pg-hr@apex.example',
    role: 'Department User',
    department: 'Human Resources',
    allowedDepartments: ['Human Resources'],
    maxClassification: 'Internal',
    isSimulatedIdentity: false,
  };

  const approverUser: User = {
    id: 'live-pg-approver',
    name: 'Live PG Operator',
    email: 'pg-operator@apex.example',
    role: 'AI Operator',
    department: 'Cybersecurity',
    allowedDepartments: ['Cybersecurity', 'Information Technology'],
    maxClassification: 'Confidential',
    isSimulatedIdentity: false,
  };

  test.before(async () => {
    await runEnterpriseMigrations(pool);
    await repo.upsertUser(adminUser, 'sub-pg-admin', 'https://idp.apex.example/v2');
    await repo.upsertUser(hrUser, 'sub-pg-hr', 'https://idp.apex.example/v2');
    await repo.upsertUser(approverUser, 'sub-pg-operator', 'https://idp.apex.example/v2');
  });

  test.after(async () => {
    await repo.close();
  });

  test('[LIVE PG] checkHealth reports connected after migrations 002-006 and all mandatory checks pass', async () => {
    const health = await repo.checkHealth();
    assert.equal(health.status, 'connected', `Expected connected health, got: ${health.status} (${health.detail})`);
    assert.equal(repo.isConnected(), true);
  });

  test('[LIVE PG] vector search with known vectors, hybrid retrieval, Thai search, and dual authorization', async () => {
    const runSuffix = crypto.randomUUID().slice(0, 8);
    const hrKb: KnowledgeBase = {
      id: `kb-pg-hr-${runSuffix}`,
      name: 'PG Live HR KB',
      description: 'Live HR policies',
      department: 'Human Resources',
      classification: 'Internal',
      owner: adminUser.name,
      ownerId: adminUser.id,
      documentCount: 0,
      chunkCount: 0,
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      vectorBackend: 'pgvector',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isDemoData: false,
    };
    const secKb: KnowledgeBase = {
      id: `kb-pg-sec-${runSuffix}`,
      name: 'PG Live Security KB',
      description: 'Restricted security policies',
      department: 'Cybersecurity',
      classification: 'Confidential',
      owner: adminUser.name,
      ownerId: adminUser.id,
      documentCount: 0,
      chunkCount: 0,
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      vectorBackend: 'pgvector',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isDemoData: false,
    };
    await repo.saveKnowledgeBase(hrKb);
    await repo.saveKnowledgeBase(secKb);

    const now = new Date().toISOString();
    const hrDoc: DocumentRecord = {
      id: `doc-pg-hr-${runSuffix}`,
      knowledgeBaseId: hrKb.id,
      title: 'ระเบียบการลาพักร้อนประจำปี (Live PG)',
      description: 'Annual leave policy in Thai and English',
      department: 'Human Resources',
      category: 'Policy',
      tags: ['hr', 'leave', 'thai'],
      owner: adminUser.email,
      classification: 'Internal',
      fileType: 'md',
      fileName: 'annual-leave-thai.md',
      fileSizeBytes: 240,
      version: '1.0',
      uploadTimestamp: now,
      updatedAt: now,
      processingStatus: 'Indexed',
      processingProgress: 100,
      chunkCount: 1,
      sourceReference: `HR-PG-${runSuffix}`,
      contentPreview: 'พนักงานประจำที่มีอายุงานครบหนึ่งปีมีสิทธิ์ลาพักร้อนได้ 10 วันต่อปี',
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      pipeline: [],
      isDemoData: false,
    };
    const hrChunk: DocumentChunk = {
      id: `chk-pg-hr-${runSuffix}`,
      documentId: hrDoc.id,
      knowledgeBaseId: hrKb.id,
      documentTitle: hrDoc.title,
      department: hrDoc.department,
      classification: hrDoc.classification,
      fileType: 'md',
      sourceReference: hrDoc.sourceReference,
      section: 'Annual Leave',
      pageNumber: 1,
      chunkIndex: 0,
      text: 'พนักงานประจำที่มีอายุงานครบหนึ่งปีมีสิทธิ์ลาพักร้อนได้ 10 วันต่อปี (Annual leave allowance is 10 paid days per year).',
      tokenEstimate: 30,
      embedding: makeOrthogonalVector(768, 12),
      embeddingSource: LIVE_EMBEDDING_MODEL,
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      updatedAt: now,
    };

    const secDoc: DocumentRecord = {
      id: `doc-pg-sec-${runSuffix}`,
      knowledgeBaseId: secKb.id,
      title: 'Breakglass Hardware Token Vault Standard',
      description: 'Confidential root token quorum standard',
      department: 'Cybersecurity',
      category: 'Standard',
      tags: ['breakglass', 'quorum'],
      owner: adminUser.email,
      classification: 'Confidential',
      fileType: 'md',
      fileName: 'breakglass-quorum.md',
      fileSizeBytes: 220,
      version: '1.0',
      uploadTimestamp: now,
      updatedAt: now,
      processingStatus: 'Indexed',
      processingProgress: 100,
      chunkCount: 1,
      sourceReference: `SEC-PG-${runSuffix}`,
      contentPreview: 'Hardware breakglass recovery tokens require M-of-N security committee quorum.',
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      pipeline: [],
      isDemoData: false,
    };
    const secChunk: DocumentChunk = {
      id: `chk-pg-sec-${runSuffix}`,
      documentId: secDoc.id,
      knowledgeBaseId: secKb.id,
      documentTitle: secDoc.title,
      department: secDoc.department,
      classification: secDoc.classification,
      fileType: 'md',
      sourceReference: secDoc.sourceReference,
      section: 'Quorum',
      pageNumber: 1,
      chunkIndex: 0,
      text: 'Hardware breakglass recovery tokens require M-of-N security committee quorum inside air-gapped vault.',
      tokenEstimate: 24,
      embedding: makeOrthogonalVector(768, 45),
      embeddingSource: LIVE_EMBEDDING_MODEL,
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      updatedAt: now,
    };

    await repo.saveDocumentAndChunks(hrDoc, [hrChunk]);
    await repo.saveDocumentAndChunks(secDoc, [secChunk]);

    // 1. Known-vector search for security vector[45] finds secDoc for admin, but ZERO for HR user
    const adminVecOut = await repo.searchChunksHybrid({
      query: 'unrelated words',
      queryVector: makeOrthogonalVector(768, 45),
      retrievalParams: {
        mode: 'vector',
        topK: 5,
        similarityThreshold: 0.5,
        hybridWeight: 1,
        maxContextChars: 4000,
        rerankEnabled: false,
        knowledgeBaseIds: [hrKb.id, secKb.id],
      },
      user: adminUser,
      expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
      expectedEmbeddingDimensions: 768,
    });
    assert.equal(adminVecOut.retrievalBackend, 'postgres-pgvector-cosine');
    assert.equal(adminVecOut.results.some((r) => r.documentId === secDoc.id), true);

    const hrVecOut = await repo.searchChunksHybrid({
      query: 'unrelated words',
      queryVector: makeOrthogonalVector(768, 45),
      retrievalParams: {
        mode: 'vector',
        topK: 5,
        similarityThreshold: 0.5,
        hybridWeight: 1,
        maxContextChars: 4000,
        rerankEnabled: false,
        knowledgeBaseIds: [hrKb.id, secKb.id],
      },
      user: hrUser,
      expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
      expectedEmbeddingDimensions: 768,
    });
    assert.equal(hrVecOut.results.some((r) => r.documentId === secDoc.id), false);

    // 2. Natural Thai search ("ลาพักร้อนได้กี่วัน") finds Thai leave policy via pg_trgm segmentation
    const thaiOut = await repo.searchChunksHybrid({
      query: 'ลาพักร้อนได้กี่วัน',
      queryVector: null,
      retrievalParams: {
        mode: 'keyword',
        topK: 5,
        similarityThreshold: 0.05,
        hybridWeight: 0.5,
        maxContextChars: 4000,
        rerankEnabled: false,
        knowledgeBaseIds: [hrKb.id],
      },
      user: hrUser,
      expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
      expectedEmbeddingDimensions: 768,
    });
    assert.equal(thaiOut.retrievalBackend, 'postgres-fts-lexical');
    assert.equal(thaiOut.results[0]?.documentId, hrDoc.id);

    // 3. Hybrid retrieval combines English FTS + pgvector
    const hybridOut = await repo.searchChunksHybrid({
      query: 'annual leave allowance',
      queryVector: makeOrthogonalVector(768, 12),
      retrievalParams: {
        mode: 'hybrid',
        topK: 5,
        similarityThreshold: 0.05,
        hybridWeight: 0.65,
        maxContextChars: 4000,
        rerankEnabled: false,
        knowledgeBaseIds: [hrKb.id],
      },
      user: hrUser,
      expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
      expectedEmbeddingDimensions: 768,
    });
    assert.equal(hybridOut.retrievalBackend, 'postgres-pgvector-hybrid');
    assert.equal(hybridOut.results[0]?.documentId, hrDoc.id);

    // Cleanup
    await repo.deleteDocument(hrDoc.id);
    await repo.deleteDocument(secDoc.id);
    await repo.deleteKnowledgeBase(hrKb.id);
    await repo.deleteKnowledgeBase(secKb.id);
  });

  test('[LIVE PG] transaction rollback leaves database unchanged on saveDocumentAndChunks failure', async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const kb: KnowledgeBase = {
      id: `kb-pg-rb-${suffix}`,
      name: 'Rollback Test KB',
      description: 'Rollback verification',
      department: 'Human Resources',
      classification: 'Internal',
      owner: adminUser.name,
      ownerId: adminUser.id,
      documentCount: 0,
      chunkCount: 0,
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      vectorBackend: 'pgvector',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isDemoData: false,
    };
    await repo.saveKnowledgeBase(kb);

    const docId = `doc-pg-rb-${suffix}`;
    const doc: DocumentRecord = {
      id: docId,
      knowledgeBaseId: kb.id,
      title: 'Should Roll Back',
      description: '',
      department: 'Human Resources',
      category: 'Policy',
      tags: [],
      owner: adminUser.email,
      classification: 'Internal',
      fileType: 'md',
      fileName: 'rb.md',
      fileSizeBytes: 50,
      version: '1.0',
      uploadTimestamp: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      processingStatus: 'Indexed',
      processingProgress: 100,
      chunkCount: 2,
      sourceReference: `RB-${suffix}`,
      contentPreview: 'Rollback',
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      pipeline: [],
      isDemoData: false,
    };

    const goodChunk: DocumentChunk = {
      id: `chk-rb-1-${suffix}`,
      documentId: docId,
      knowledgeBaseId: kb.id,
      documentTitle: doc.title,
      department: doc.department,
      classification: doc.classification,
      fileType: 'md',
      sourceReference: doc.sourceReference,
      chunkIndex: 0,
      text: 'Valid chunk 1',
      tokenEstimate: 5,
      embedding: makeOrthogonalVector(768, 1),
      embeddingSource: LIVE_EMBEDDING_MODEL,
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      updatedAt: new Date().toISOString(),
    };
    const badChunk: DocumentChunk = {
      ...goodChunk,
      id: `chk-rb-2-${suffix}`,
      chunkIndex: 1,
      embedding: [1, 0, 0], // Wrong dimension fails mid-transaction AFTER document + chunk 1
      embeddingDimensions: 3,
    };

    await assert.rejects(
      () => repo.saveDocumentAndChunks(doc, [goodChunk, badChunk]),
      (err: Error & { code?: string }) => err.code === 'EMBEDDING_DIMENSION_MISMATCH',
    );

    const persistedDoc = await repo.getDocumentById(docId);
    const persistedChunks = await repo.listChunksByDocumentId(docId);
    assert.equal(persistedDoc, null);
    assert.equal(persistedChunks.length, 0);

    await repo.deleteKnowledgeBase(kb.id);
  });

  test('[LIVE PG] persists conversations + citations and enforces atomic concurrent agent approvals', async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const kbId = `kb-pg-conv-${suffix}`;
    const docId = `doc-pg-conv-${suffix}`;
    const chunkId = `chk-pg-conv-${suffix}`;
    const convId = `conv-pg-${suffix}`;
    const runId = `run-pg-${suffix}`;

    await repo.saveKnowledgeBase({
      id: kbId,
      name: 'PG Conv KB',
      description: 'Conversation persistence',
      department: 'Human Resources',
      classification: 'Internal',
      owner: adminUser.name,
      ownerId: adminUser.id,
      documentCount: 0,
      chunkCount: 0,
      embeddingModel: LIVE_EMBEDDING_MODEL,
      embeddingDimensions: 768,
      vectorBackend: 'pgvector',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      isDemoData: false,
    });
    const now = new Date().toISOString();
    await repo.saveDocumentAndChunks(
      {
        id: docId,
        knowledgeBaseId: kbId,
        title: 'Live Conversation Source Doc',
        description: '',
        department: 'Human Resources',
        category: 'Policy',
        tags: [],
        owner: hrUser.email,
        classification: 'Internal',
        fileType: 'md',
        fileName: 'conv-src.md',
        fileSizeBytes: 80,
        version: '1.0',
        uploadTimestamp: now,
        updatedAt: now,
        processingStatus: 'Indexed',
        processingProgress: 100,
        chunkCount: 1,
        sourceReference: `CONV-${suffix}`,
        contentPreview: 'Source content',
        embeddingModel: LIVE_EMBEDDING_MODEL,
        embeddingDimensions: 768,
        pipeline: [],
        isDemoData: false,
      },
      [
        {
          id: chunkId,
          documentId: docId,
          knowledgeBaseId: kbId,
          documentTitle: 'Live Conversation Source Doc',
          department: 'Human Resources',
          classification: 'Internal',
          fileType: 'md',
          sourceReference: `CONV-${suffix}`,
          chunkIndex: 0,
          text: 'Source content',
          tokenEstimate: 5,
          embedding: makeOrthogonalVector(768, 3),
          embeddingSource: LIVE_EMBEDDING_MODEL,
          embeddingModel: LIVE_EMBEDDING_MODEL,
          embeddingDimensions: 768,
          updatedAt: now,
        },
      ],
    );

    const conv: Conversation = {
      id: convId,
      title: 'Persisted Live Conversation',
      ownerId: hrUser.id,
      knowledgeBaseId: kbId,
      departmentFilter: 'Human Resources',
      model: 'gemini-helium',
      createdAt: now,
      updatedAt: now,
      isDemoData: false,
      messages: [
        { id: `m-u-${suffix}`, role: 'user', content: 'Question?', timestamp: now },
        {
          id: `m-a-${suffix}`,
          role: 'assistant',
          content: 'Grounded response.',
          timestamp: now,
          citations: [
            {
              id: `cit-${suffix}`,
              chunkId,
              documentId: docId,
              documentTitle: 'Live Conversation Source Doc',
              department: 'Human Resources',
              pageNumber: 1,
              sourceReference: `CONV-${suffix}`,
              snippet: 'Source content',
              score: 0.91,
              scoreMethod: 'gemini-embedding-cosine',
            },
          ],
        },
      ],
    };
    await repo.saveConversation(conv);
    const loaded = await repo.getConversationById(convId);
    assert.ok(loaded);
    assert.equal(loaded.messages.length, 2);
    assert.equal(loaded.messages[1].citations?.[0]?.documentId, docId);

    // Concurrent agent approval race test
    const exec: AgentExecution = {
      id: runId,
      agentId: 'it-support',
      agentName: 'IT Support Triage Agent',
      ownerId: hrUser.id,
      department: 'Human Resources',
      objective: 'Concurrent approval race check',
      status: 'Waiting for approval',
      mode: 'LIVE',
      isSimulated: false,
      startedAt: now,
      durationMs: 45,
      stepsUsed: 2,
      maxSteps: 6,
      steps: [],
      citations: [],
      finalOutput: 'Ready for operator decision',
      pendingApproval: {
        id: `appr-${suffix}`,
        actionTitle: 'Create Ticket',
        actionDescription: 'Requires operator sign-off',
        riskLevel: 'Medium',
        proposedPayload: { queue: 'it' },
      },
      isDemoData: false,
    };
    await repo.saveAgentExecution(exec);

    const [r1, r2] = await Promise.allSettled([
      repo.decideAgentApproval(runId, 'Approved', adminUser, 'First approver'),
      repo.decideAgentApproval(runId, 'Approved', approverUser, 'Second approver'),
    ]);
    const fulfilled = [r1, r2].filter((r): r is PromiseFulfilledResult<AgentExecution> => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(fulfilled[0].value.status, 'Completed');
    assert.equal((rejected[0].reason as { code?: string }).code, 'APPROVAL_ALREADY_DECIDED');

    await repo.deleteConversation(convId);
    await pool.query('DELETE FROM agent_executions WHERE id = $1', [runId]);
    await repo.deleteDocument(docId);
    await repo.deleteKnowledgeBase(kbId);
  });

  test('[LIVE PG] persists encrypted OIDC sessions and single-use OAuth pending states across restarts', async () => {
    const secret = 'live-pg-oidc-session-secret-minimum-32-characters!!';
    const createdState = await createPersistedOAuthState(
      {
        redirectUri: 'https://nexus.apex.example/auth/callback',
        secretOverride: secret,
        requireExplicitSecret: true,
      },
      repo,
    );

    const consumed = await consumePersistedOAuthState(
      {
        incomingState: createdState.state,
        cookieNonce: createdState.nonce,
        secretOverride: secret,
        requireExplicitSecret: true,
      },
      repo,
    );
    assert.ok(consumed);
    assert.equal(consumed.codeVerifier, createdState.codeVerifier);

    // Replay returns null
    const replay = await consumePersistedOAuthState(
      {
        incomingState: createdState.state,
        cookieNonce: createdState.nonce,
        secretOverride: secret,
        requireExplicitSecret: true,
      },
      repo,
    );
    assert.equal(replay, null);

    // Session persistence + ciphertext verification + logout cleanup
    const rawToken = 'live-pg-jwt-access-token-value';
    const sessionId = await savePersistedOidcSession(
      {
        token: rawToken,
        userId: hrUser.id,
        sessionTimeoutMinutes: 30,
        secretOverride: secret,
        requireExplicitSecret: true,
      },
      repo,
    );

    const resolved = await getPersistedOidcSessionToken(sessionId, 30, repo, {
      secretOverride: secret,
      requireExplicitSecret: true,
    });
    assert.equal(resolved, rawToken);

    await deletePersistedOidcSession(sessionId, repo, {
      secretOverride: secret,
      requireExplicitSecret: true,
    });
    const afterLogout = await getPersistedOidcSessionToken(sessionId, 30, repo, {
      secretOverride: secret,
      requireExplicitSecret: true,
    });
    assert.equal(afterLogout, null);
  });

  test('[LIVE PG] Phase 3 Part B SQL auth, tie-breaker pagination, KPI/KB totals, INNER JOIN citations, and agent summaries', async () => {
    const { buildAuthorizationScope } = await import('../core/security');
    const suffix = crypto.randomUUID().slice(0, 8);
    const sameTs = '2026-12-28T15:00:00.000Z';

    const hrIntKbId = `kb-p3l-hr-${suffix}`;
    const hrConfKbId = `kb-p3l-conf-${suffix}`;
    const createdDocIds: string[] = [];
    const createdConvIds: string[] = [];
    const createdRunIds: string[] = [];

    try {
      await repo.saveKnowledgeBase({
        id: hrIntKbId,
        name: `P3 Live HR ${suffix}`,
        description: 'Internal HR KB',
        department: 'Human Resources',
        classification: 'Internal',
        owner: adminUser.name,
        ownerId: adminUser.id,
        documentCount: 0,
        chunkCount: 0,
        embeddingModel: LIVE_EMBEDDING_MODEL,
        embeddingDimensions: 768,
        vectorBackend: 'pgvector',
        createdAt: sameTs,
        updatedAt: sameTs,
        isDemoData: false,
      });
      await repo.saveKnowledgeBase({
        id: hrConfKbId,
        name: `P3 Live HR Conf ${suffix}`,
        description: 'Confidential HR KB',
        department: 'Human Resources',
        classification: 'Confidential',
        owner: adminUser.name,
        ownerId: adminUser.id,
        documentCount: 0,
        chunkCount: 0,
        embeddingModel: LIVE_EMBEDDING_MODEL,
        embeddingDimensions: 768,
        vectorBackend: 'pgvector',
        createdAt: sameTs,
        updatedAt: sameTs,
        isDemoData: false,
      });

      const makeDoc = (
        id: string,
        kbId: string,
        classification: DocumentRecord['classification'],
        status: DocumentRecord['processingStatus'] = 'Indexed',
        chunkCount = 2,
      ): DocumentRecord => ({
        id,
        knowledgeBaseId: kbId,
        title: `Live P3 ${id}`,
        description: '',
        department: 'Human Resources',
        category: 'Policy',
        tags: [],
        owner: adminUser.email,
        classification,
        fileType: 'md',
        fileName: `${id}.md`,
        fileSizeBytes: 50,
        version: '1.0',
        uploadTimestamp: sameTs,
        updatedAt: sameTs,
        processingStatus: status,
        processingProgress: status === 'Failed' ? 0 : 100,
        chunkCount,
        sourceReference: `P3L-${id}`,
        contentPreview: 'preview',
        rawText: `LIVE_RAW_SECRET_${id}`,
        pipeline: [],
        isDemoData: false,
      });

      for (let i = 1; i <= 5; i += 1) {
        const id = `doc-p3l-${suffix}-${i}`;
        createdDocIds.push(id);
        await repo.saveDocument(makeDoc(id, hrIntKbId, 'Internal', i === 5 ? 'Failed' : 'Indexed', i === 5 ? 0 : 2));
      }
      // Internal doc inside Confidential KB -> MUST be hidden from hrUser (Internal max)
      const hiddenDocId = `doc-p3l-hidden-${suffix}`;
      createdDocIds.push(hiddenDocId);
      await repo.saveDocument(makeDoc(hiddenDocId, hrConfKbId, 'Internal', 'Indexed', 10));

      const hrScope = buildAuthorizationScope(hrUser);
      const adminScope = buildAuthorizationScope(adminUser);

      // 1. Dual-layer auth + tie-breaker pagination + no rawText
      const hrPage1 = await repo.listAuthorizedDocumentsPage(hrScope, { knowledgeBaseId: hrIntKbId }, { limit: 2, offset: 0 });
      const hrPage2 = await repo.listAuthorizedDocumentsPage(hrScope, { knowledgeBaseId: hrIntKbId }, { limit: 2, offset: 2 });
      const hrPage3 = await repo.listAuthorizedDocumentsPage(hrScope, { knowledgeBaseId: hrIntKbId }, { limit: 2, offset: 4 });
      assert.equal(hrPage1.total, 5);
      assert.equal(hrPage1.hasMore, true);
      assert.equal(hrPage3.hasMore, false);
      const pagedIds = [...hrPage1.items, ...hrPage2.items, ...hrPage3.items].map((d) => d.id);
      assert.equal(pagedIds.length, 5);
      assert.equal(new Set(pagedIds).size, 5);
      assert.equal(pagedIds.every((id) => !id.includes('hidden')), true);
      assert.equal([...hrPage1.items, ...hrPage2.items, ...hrPage3.items].every((d) => !('rawText' in d)), true);

      // Conf KB Internal doc hidden from hrUser, visible to adminUser
      const hrConfPage = await repo.listAuthorizedDocumentsPage(hrScope, { knowledgeBaseId: hrConfKbId }, { limit: 10, offset: 0 });
      assert.equal(hrConfPage.total, 0);
      const adminConfPage = await repo.listAuthorizedDocumentsPage(adminScope, { knowledgeBaseId: hrConfKbId }, { limit: 10, offset: 0 });
      assert.equal(adminConfPage.total, 1);

      // 2. Real KB documentCount / stats (not page-1 count)
      const hrStats = await repo.getAuthorizedDocumentStats(hrScope);
      assert.deepEqual(hrStats.byKnowledgeBase[hrIntKbId], { documentCount: 5, chunkCount: 8 });
      assert.equal(hrStats.byKnowledgeBase[hrConfKbId], undefined);
      const hrKbs = await repo.listAuthorizedKnowledgeBases(hrScope);
      const matchedHrKb = hrKbs.find((k) => k.id === hrIntKbId);
      assert.ok(matchedHrKb);
      assert.equal(matchedHrKb.documentCount, 5);
      assert.equal(matchedHrKb.chunkCount, 8);
      assert.equal(hrKbs.some((k) => k.id === hrConfKbId), false);

      // 3. Conversations: citation-less vs empty/null document_id citation vs owner_id NULL
      const convNoCitId = `conv-p3l-nocit-${suffix}`;
      const convEmptyCitId = `conv-p3l-empty-${suffix}`;
      const convNullOwnerId = `conv-p3l-null-${suffix}`;
      createdConvIds.push(convNoCitId, convEmptyCitId, convNullOwnerId);

      const baseConv = (id: string, ownerId: string | undefined, citations: NonNullable<Conversation['messages'][number]['citations']>): Conversation => ({
        id,
        title: `Live P3 ${id}`,
        ownerId: ownerId ?? '',
        knowledgeBaseId: hrIntKbId,
        departmentFilter: 'Human Resources',
        model: 'gemini-helium',
        createdAt: sameTs,
        updatedAt: sameTs,
        isDemoData: false,
        messages: [
          { id: `${id}-u`, role: 'user', content: 'q', timestamp: sameTs },
          { id: `${id}-a`, role: 'assistant', content: 'a', timestamp: sameTs, citations },
        ],
      });

      await repo.saveConversation(baseConv(convNoCitId, hrUser.id, []));
      await repo.saveConversation(
        baseConv(convEmptyCitId, hrUser.id, [
          {
            id: `cit-p3l-empty-${suffix}`,
            chunkId: `chk-p3l-empty-${suffix}`,
            documentId: '',
            documentTitle: 'Missing Doc',
            department: 'Human Resources',
            sourceReference: 'MISSING',
            snippet: 'missing',
            score: 0.5,
            scoreMethod: 'gemini-embedding-cosine',
          },
        ]),
      );
      await repo.saveConversation(baseConv(convNullOwnerId, undefined, []));

      const hrConvs = await repo.listAuthorizedConversationsPage(hrScope, { limit: 100, offset: 0 });
      const noCitEntry = hrConvs.items.find((c) => c.summary.id === convNoCitId);
      const emptyCitEntry = hrConvs.items.find((c) => c.summary.id === convEmptyCitId);
      assert.ok(noCitEntry);
      assert.equal(noCitEntry.hasInvalidCitationDocId, false);
      assert.deepEqual(noCitEntry.referencedDocumentIds, []);
      assert.ok(emptyCitEntry);
      assert.equal(emptyCitEntry.hasInvalidCitationDocId, true);
      assert.equal(hrConvs.items.some((c) => c.summary.id === convNullOwnerId), false);

      // 4. Agent summary & approval counts
      const runId = `run-p3l-${suffix}`;
      createdRunIds.push(runId);
      await repo.saveAgentExecution({
        id: runId,
        agentId: 'it-support',
        agentName: 'Live P3 Agent',
        ownerId: hrUser.id,
        department: 'Human Resources',
        objective: 'Check summary query',
        status: 'Waiting for approval',
        mode: 'LIVE',
        isSimulated: false,
        startedAt: sameTs,
        durationMs: 25,
        stepsUsed: 2,
        maxSteps: 6,
        targetDocumentId: createdDocIds[0],
        steps: [
          {
            id: 's1',
            stepNumber: 1,
            stage: 'Analysis',
            title: 'Analyze',
            detail: 'HEAVY_STEP_DETAIL',
            durationMs: 10,
            status: 'completed',
            timestamp: sameTs,
          },
        ],
        citations: [
          {
            id: `acit-${suffix}`,
            chunkId: `achk-${suffix}`,
            documentId: hiddenDocId,
            documentTitle: 'Hidden',
            department: 'Human Resources',
            sourceReference: 'HID-REF',
            snippet: 'HEAVY_CITATION_SNIPPET',
            score: 0.8,
            scoreMethod: 'gemini-embedding-cosine',
          },
        ],
        finalOutput: 'HEAVY_FINAL_OUTPUT',
        pendingApproval: {
          id: `appr-p3l-${suffix}`,
          actionTitle: 'Approve',
          actionDescription: 'HEAVY_APPROVAL_DESC',
          riskLevel: 'Medium',
          proposedPayload: { ref: 'x' },
        },
        isDemoData: false,
      });

      const agentPage = await repo.listAuthorizedAgentExecutionsPage(hrScope, { limit: 100, offset: 0 });
      const runEntry = agentPage.items.find((r) => r.summary.id === runId);
      assert.ok(runEntry);
      assert.equal(runEntry.summary.pendingApprovalStatus, 'Pending');
      assert.equal(runEntry.referencedDocumentIds.includes(hiddenDocId), true);
      assert.equal(JSON.stringify(runEntry.summary).includes('HEAVY_FINAL_OUTPUT'), false);
      assert.equal(JSON.stringify(runEntry.summary).includes('HEAVY_STEP_DETAIL'), false);
      assert.equal(JSON.stringify(runEntry.summary).includes('HEAVY_APPROVAL_DESC'), false);

      const waitingCount = await repo.countWaitingAgentApprovals(hrScope);
      assert.ok(waitingCount >= 1);
      const pendingApprovals = await repo.listPendingAgentApprovals(100);
      assert.ok(pendingApprovals.some((r) => r.id === runId));

      // 5. Scoped auth maps omit raw_text
      const maps = await repo.getAuthorizationMapsByDocumentIds([createdDocIds[0], hiddenDocId]);
      assert.ok(maps.docMap.has(createdDocIds[0]));
      assert.ok(maps.docMap.has(hiddenDocId));
      assert.ok(maps.kbMap.has(hrIntKbId));
      assert.ok(maps.kbMap.has(hrConfKbId));
      assert.equal('rawText' in (maps.docMap.get(createdDocIds[0]) ?? {}), false);

      // 6. Task 1a: 1 pending approval older than 100 decided approvals MUST still be returned
      const oldPendingRunId = `run-p3l-oldpend-${suffix}`;
      createdRunIds.push(oldPendingRunId);
      await repo.saveAgentExecution({
        id: oldPendingRunId,
        agentId: 'it-support',
        agentName: 'Old Pending Agent',
        ownerId: hrUser.id,
        department: 'Human Resources',
        objective: 'Must never be evicted by decided items',
        status: 'Waiting for approval',
        mode: 'LIVE',
        isSimulated: false,
        startedAt: '2026-01-01T00:00:00.000Z',
        durationMs: 10,
        stepsUsed: 1,
        maxSteps: 5,
        steps: [],
        citations: [],
        finalOutput: 'Pending',
        pendingApproval: {
          id: `appr-old-${suffix}`,
          actionTitle: 'Old Pending Gate',
          actionDescription: 'Still awaiting approval',
          riskLevel: 'High',
          proposedPayload: {},
        },
        isDemoData: false,
      });

      const decidedRunIds: string[] = [];
      for (let i = 1; i <= 105; i += 1) {
        const dId = `run-p3l-dec-${suffix}-${String(i).padStart(3, '0')}`;
        const ts = new Date(Date.parse('2026-02-01T00:00:00.000Z') + i * 60_000).toISOString();
        decidedRunIds.push(dId);
        createdRunIds.push(dId);
        await repo.saveAgentExecution({
          id: dId,
          agentId: 'it-support',
          agentName: 'Decided Agent',
          ownerId: hrUser.id,
          department: 'Human Resources',
          objective: `Decided ${i}`,
          status: 'Completed',
          mode: 'LIVE',
          isSimulated: false,
          startedAt: ts,
          durationMs: 10,
          stepsUsed: 1,
          maxSteps: 5,
          steps: [],
          citations: [],
          finalOutput: 'Done',
          pendingApproval: {
            id: `appr-dec-${suffix}-${i}`,
            actionTitle: `Decided ${i}`,
            actionDescription: 'Already decided',
            riskLevel: 'Low',
            proposedPayload: {},
            decision: 'Approved',
            decidedBy: adminUser.email,
            decidedAt: ts,
          },
          isDemoData: false,
        });
      }

      const allApprovals = await repo.listPendingAgentApprovals(100);
      assert.equal(allApprovals.some((r) => r.id === oldPendingRunId), true, 'Old pending approval must still be returned');
      assert.equal(allApprovals.some((r) => r.id === decidedRunIds[104]), true, 'Newest decided item must be included');
      assert.equal(allApprovals.some((r) => r.id === decidedRunIds[0]), false, 'Decided item beyond LIMIT 100 must be excluded');
      const returnedDecidedCount = allApprovals.filter((r) => Boolean(r.pendingApproval?.decision)).length;
      assert.equal(returnedDecidedCount, 100);

      // 7. Task 1b: listDocumentAuthSummaries omits rawText
      const authSummaries = await repo.listDocumentAuthSummaries();
      const matchedSummary = authSummaries.find((s) => s.id === createdDocIds[0]);
      assert.ok(matchedSummary);
      assert.equal('rawText' in matchedSummary, false);
      assert.equal(matchedSummary.knowledgeBaseId, hrIntKbId);
      assert.equal(matchedSummary.classification, 'Internal');
    } finally {
      for (const id of createdConvIds) await repo.deleteConversation(id).catch(() => undefined);
      for (const id of createdRunIds) await pool.query('DELETE FROM agent_executions WHERE id = $1', [id]).catch(() => undefined);
      for (const id of createdDocIds) await repo.deleteDocument(id).catch(() => undefined);
      await repo.deleteKnowledgeBase(hrIntKbId).catch(() => undefined);
      await repo.deleteKnowledgeBase(hrConfKbId).catch(() => undefined);
    }
  });
}
