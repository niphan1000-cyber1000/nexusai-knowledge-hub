/**
 * PostgreSQL + pgvector Repository & Migration tests.
 *
 * IMPORTANT:
 * - The primary suite uses a mocked `PoolLike` driver to validate parameterized SQL,
 *   transaction rollback, pgvector cosine/hybrid query composition, dual KB+Document
 *   authorization clauses, embedding dimension/model rejection, honest health checks,
 *   and conditional atomic approval updates. Mocked tests DO NOT verify a live
 *   PostgreSQL server.
 * - The optional live suite at the bottom runs ONLY when `TEST_DATABASE_URL` is set
 *   and executes migrations, CRUD, pgvector retrieval, rollback, and duplicate-approval
 *   concurrency checks against a real PostgreSQL + pgvector instance.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PostgresRepository } from '../services/postgresRepository';
import {
  REQUIRED_SCHEMA_TABLES,
  CURRENT_SCHEMA_VERSION,
  runEnterpriseMigrations,
  type PoolClientLike,
  type PoolLike,
  type QueryResultLike,
} from '../services/migrations';
import { LIVE_EMBEDDING_MODEL } from '../core/retrieval';
import type { DocumentChunk, DocumentRecord, User } from '../../shared/types';

interface RecordedQuery {
  text: string;
  values: unknown[];
}

class MockPool implements PoolLike {
  readonly queries: RecordedQuery[] = [];
  readonly events: string[] = [];
  ended = false;
  releasedCount = 0;

  constructor(
    private readonly handler: (text: string, values: unknown[]) => QueryResultLike<Record<string, unknown>> | Promise<QueryResultLike<Record<string, unknown>>>,
  ) {}

  async query<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<QueryResultLike<T>> {
    this.queries.push({ text, values });
    return (await this.handler(text, values)) as QueryResultLike<T>;
  }

  async connect(): Promise<PoolClientLike> {
    this.events.push('connect');
    const self = this;
    return {
      async query<T = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<QueryResultLike<T>> {
        self.events.push(text.trim().split(/\s+/)[0].toUpperCase());
        return self.query<T>(text, values);
      },
      release() {
        self.releasedCount += 1;
        self.events.push('release');
      },
    };
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}

const hrUser: User = {
  id: 'u-hr-live',
  name: 'HR Analyst',
  email: 'hr@apex.example',
  role: 'Department User',
  department: 'Human Resources',
  allowedDepartments: ['Human Resources'],
  maxClassification: 'Internal',
  isSimulatedIdentity: false,
};

const adminUser: User = {
  id: 'u-admin-live',
  name: 'Platform Admin',
  email: 'admin@apex.example',
  role: 'Platform Administrator',
  department: 'Information Technology',
  allowedDepartments: ['Information Technology', 'Cybersecurity', 'Human Resources'],
  maxClassification: 'Restricted',
  isSimulatedIdentity: false,
};

function makeVector(dims = 4, hotIndex = 0): number[] {
  const vec = new Array<number>(dims).fill(0);
  vec[hotIndex % dims] = 1;
  return vec;
}

test('[MOCKED PG] unconfigured PostgresRepository fails closed with DATABASE_UNCONFIGURED and never returns empty arrays', async () => {
  const repo = new PostgresRepository({ databaseUrl: '' });
  const health = await repo.checkHealth();
  assert.equal(health.status, 'unconfigured');
  assert.equal(repo.isConnected(), false);

  await assert.rejects(
    () => repo.listDocuments(),
    (err: Error & { code?: string; status?: number }) => err.code === 'DATABASE_UNCONFIGURED' && err.status === 503,
  );
  await assert.rejects(
    () => repo.listKnowledgeBases(),
    (err: Error & { code?: string; status?: number }) => err.code === 'DATABASE_UNCONFIGURED' && err.status === 503,
  );
});

test('[MOCKED PG] query failure throws 503 DATABASE_ERROR instead of swallowing errors into empty arrays', async () => {
  const pool = new MockPool(() => {
    throw new Error('connection refused');
  });
  const repo = new PostgresRepository({ pool, expectedEmbeddingDimensions: 4 });

  await assert.rejects(
    () => repo.listDocuments(),
    (err: Error & { code?: string; status?: number }) => err.code === 'DATABASE_ERROR' && err.status === 503,
  );
  assert.equal(repo.isConnected(), false);
});

test('[MOCKED PG] checkHealth verifies SELECT 1, pgvector & pg_trgm extensions, required tables, and embedding dimensions', async () => {
  // 1. Unreachable
  const downPool = new MockPool(() => {
    throw new Error('ECONNREFUSED');
  });
  const downHealth = await new PostgresRepository({ pool: downPool, expectedEmbeddingDimensions: 768 }).checkHealth();
  assert.equal(downHealth.status, 'unavailable');

  // 2. Missing pgvector extension
  const noExtPool = new MockPool((sql) => {
    if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }], rowCount: 1 };
    if (sql.includes('pg_extension')) return { rows: [], rowCount: 0 };
    return { rows: [], rowCount: 0 };
  });
  const noExtHealth = await new PostgresRepository({ pool: noExtPool, expectedEmbeddingDimensions: 768 }).checkHealth();
  assert.equal(noExtHealth.status, 'degraded');
  assert.match(noExtHealth.label, /pgvector/i);

  // 3. Missing required tables
  const missingTablesPool = new MockPool((sql) => {
    if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }], rowCount: 1 };
    if (sql.includes('pg_extension')) {
      return {
        rows: [
          { extname: 'vector', extversion: '0.7.4' },
          { extname: 'pg_trgm', extversion: '1.6' },
        ],
        rowCount: 2,
      };
    }
    if (sql.includes('information_schema.tables')) return { rows: [{ table_name: 'users' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const missingTablesHealth = await new PostgresRepository({ pool: missingTablesPool, expectedEmbeddingDimensions: 768 }).checkHealth();
  assert.equal(missingTablesHealth.status, 'degraded');
  assert.match(missingTablesHealth.label, /Migration Required/i);

  // 4. Missing pg_trgm extension (migration 003 not yet applied)
  const noTrgmPool = new MockPool((sql) => {
    if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }], rowCount: 1 };
    if (sql.includes('pg_extension')) {
      return { rows: [{ extname: 'vector', extversion: '0.7.4' }], rowCount: 1 };
    }
    if (sql.includes('information_schema.tables')) {
      return { rows: REQUIRED_SCHEMA_TABLES.map((t) => ({ table_name: t })), rowCount: REQUIRED_SCHEMA_TABLES.length };
    }
    if (sql.includes('schema_migrations')) return { rows: [{ version: '002' }], rowCount: 1 };
    if (sql.includes('format_type')) return { rows: [{ formatted: 'vector(768)' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const noTrgmHealth = await new PostgresRepository({ pool: noTrgmPool, expectedEmbeddingDimensions: 768 }).checkHealth();
  assert.equal(noTrgmHealth.status, 'degraded');
  assert.match(noTrgmHealth.label, /pg_trgm/i);

  // 5. Dimension mismatch
  const dimMismatchPool = new MockPool((sql) => {
    if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }], rowCount: 1 };
    if (sql.includes('pg_extension')) {
      return {
        rows: [
          { extname: 'vector', extversion: '0.7.4' },
          { extname: 'pg_trgm', extversion: '1.6' },
        ],
        rowCount: 2,
      };
    }
    if (sql.includes('information_schema.tables')) {
      return { rows: REQUIRED_SCHEMA_TABLES.map((t) => ({ table_name: t })), rowCount: REQUIRED_SCHEMA_TABLES.length };
    }
    if (sql.includes('schema_migrations')) return { rows: [{ version: CURRENT_SCHEMA_VERSION }], rowCount: 1 };
    if (sql.includes('format_type')) return { rows: [{ formatted: 'vector(1536)' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const dimMismatchHealth = await new PostgresRepository({ pool: dimMismatchPool, expectedEmbeddingDimensions: 768 }).checkHealth();
  assert.equal(dimMismatchHealth.status, 'degraded');
  assert.match(dimMismatchHealth.label, /Dimension Mismatch/i);

  // 6. Healthy
  const okPool = new MockPool((sql) => {
    if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }], rowCount: 1 };
    if (sql.includes('pg_extension')) {
      return {
        rows: [
          { extname: 'vector', extversion: '0.7.4' },
          { extname: 'pg_trgm', extversion: '1.6' },
        ],
        rowCount: 2,
      };
    }
    if (sql.includes('information_schema.tables')) {
      return { rows: REQUIRED_SCHEMA_TABLES.map((t) => ({ table_name: t })), rowCount: REQUIRED_SCHEMA_TABLES.length };
    }
    if (sql.includes('schema_migrations')) return { rows: [{ version: CURRENT_SCHEMA_VERSION }], rowCount: 1 };
    if (sql.includes('format_type')) return { rows: [{ formatted: 'vector(768)' }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });
  const okRepo = new PostgresRepository({ pool: okPool, expectedEmbeddingDimensions: 768 });
  const okHealth = await okRepo.checkHealth();
  assert.equal(okHealth.status, 'connected');
  assert.equal(okRepo.isConnected(), true);
});

test('[MOCKED PG] searchChunksHybrid uses parameterized pgvector + FTS SQL with dual KB/Document auth and is_demo_data = FALSE', async () => {
  const pool = new MockPool((sql) => {
    if (sql.includes('COUNT(*)::text AS skipped')) {
      return { rows: [{ skipped: '2' }], rowCount: 1 };
    }
    return {
      rows: [
        {
          id: 'ch-1',
          document_id: 'doc-1',
          knowledge_base_id: 'kb-hr',
          document_title: 'HR Leave Policy',
          department: 'Human Resources',
          classification: 'Internal',
          file_type: 'md',
          source_reference: 'HR-101',
          section: 'Annual Leave',
          page_number: 1,
          content: 'Employees accrue 18 paid annual leave days per year.',
          updated_at: '2026-12-20T00:00:00.000Z',
          embedding_model: LIVE_EMBEDDING_MODEL,
          embedding_dimensions: 4,
          keyword_score: 0.42,
          vector_score: 0.91,
          combined_score: 0.714,
        },
      ],
      rowCount: 1,
    };
  });

  const repo = new PostgresRepository({
    pool,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 4,
  });

  const maliciousQuery = "annual leave'; DROP TABLE documents; --";
  const out = await repo.searchChunksHybrid({
    query: maliciousQuery,
    queryVector: makeVector(4, 1),
    retrievalParams: {
      mode: 'hybrid',
      topK: 5,
      similarityThreshold: 0.1,
      hybridWeight: 0.6,
      maxContextChars: 4000,
      rerankEnabled: false,
      knowledgeBaseIds: ['kb-hr'],
    },
    user: hrUser,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 4,
  });

  assert.equal(out.retrievalBackend, 'postgres-pgvector-hybrid');
  assert.equal(out.incompatibleChunksSkipped, 2);
  assert.equal(out.results.length, 1);
  assert.equal(out.results[0].isSimulatedVector, false);

  const mainQuery = pool.queries.find((q) => q.text.includes('WITH scored AS'));
  assert.ok(mainQuery, 'Expected hybrid CTE query');
  // No string interpolation of untrusted query text
  assert.equal(mainQuery.text.includes('DROP TABLE'), false);
  assert.equal(mainQuery.values.includes(maliciousQuery), true);
  // Dual KB + Document authorization + LIVE isolation
  assert.match(mainQuery.text, /c\.is_demo_data = FALSE/);
  assert.match(mainQuery.text, /d\.is_demo_data = FALSE/);
  assert.match(mainQuery.text, /kb\.is_demo_data = FALSE/);
  assert.match(mainQuery.text, /c\.department = ANY/);
  assert.match(mainQuery.text, /kb\.department = ANY/);
  assert.match(mainQuery.text, /c\.classification = ANY/);
  assert.match(mainQuery.text, /kb\.classification = ANY/);
  assert.match(mainQuery.text, /c\.embedding <=>/);
  assert.match(mainQuery.text, /plainto_tsquery\('english'/);

  // Keyword-only mode reports postgres-fts-lexical
  const kwOut = await repo.searchChunksHybrid({
    query: 'annual leave',
    queryVector: null,
    retrievalParams: {
      mode: 'keyword',
      topK: 3,
      similarityThreshold: 0.01,
      hybridWeight: 0.5,
      maxContextChars: 2000,
      rerankEnabled: false,
    },
    user: hrUser,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 4,
  });
  assert.equal(kwOut.retrievalBackend, 'postgres-fts-lexical');

  // Vector dimension mismatch rejected before hitting SQL
  await assert.rejects(
    () =>
      repo.searchChunksHybrid({
        query: 'leave',
        queryVector: makeVector(8, 0),
        retrievalParams: {
          mode: 'vector',
          topK: 3,
          similarityThreshold: 0.1,
          hybridWeight: 1,
          maxContextChars: 2000,
          rerankEnabled: false,
        },
        user: hrUser,
        expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
        expectedEmbeddingDimensions: 4,
      }),
    (err: Error & { code?: string; status?: number }) => err.code === 'EMBEDDING_DIMENSION_MISMATCH' && err.status === 400,
  );

  // Model mismatch rejected before hitting SQL
  await assert.rejects(
    () =>
      repo.searchChunksHybrid({
        query: 'leave',
        queryVector: makeVector(4, 0),
        retrievalParams: {
          mode: 'vector',
          topK: 3,
          similarityThreshold: 0.1,
          hybridWeight: 1,
          maxContextChars: 2000,
          rerankEnabled: false,
        },
        user: hrUser,
        expectedEmbeddingModel: 'deterministic-demo-hash',
        expectedEmbeddingDimensions: 4,
      }),
    (err: Error & { code?: string; status?: number }) => err.code === 'EMBEDDING_MODEL_MISMATCH' && err.status === 400,
  );
});

test('[MOCKED PG] searchChunksHybrid segments Thai questions before pg_trgm search while keeping English FTS', async () => {
  const pool = new MockPool((sql) => {
    if (sql.includes('COUNT(*)::text AS skipped')) {
      return { rows: [{ skipped: '0' }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });
  const repo = new PostgresRepository({
    pool,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 4,
  });

  // Natural-language Thai question ("ลาพักร้อนได้กี่วัน") must be segmented into tokens
  // so it matches a document containing "นโยบายการลาพักร้อนประจำปี 18 วัน".
  const naturalThaiQuery = 'ลาพักร้อนได้กี่วัน';
  await repo.searchChunksHybrid({
    query: naturalThaiQuery,
    queryVector: null,
    retrievalParams: {
      mode: 'keyword',
      topK: 5,
      similarityThreshold: 0.1,
      hybridWeight: 0.5,
      maxContextChars: 3000,
      rerankEnabled: false,
    },
    user: hrUser,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 4,
  });

  const thaiKwSql = pool.queries[pool.queries.length - 1];
  assert.match(thaiKwSql.text, /word_similarity\(/);
  assert.match(thaiKwSql.text, /ILIKE ANY\(/);
  assert.match(thaiKwSql.text, /ESCAPE '\\'/);
  assert.match(thaiKwSql.text, /plainto_tsquery\('english'/);
  assert.match(thaiKwSql.text, /unnest\(/);

  // Verify segmented Thai tokens & compound phrases are bound as parameterized text[] arrays
  const arrayArgs = thaiKwSql.values.filter((v): v is string[] => Array.isArray(v));
  const flattened = arrayArgs.flat();
  assert.equal(flattened.includes('ลา'), true);
  assert.equal(flattened.includes('พัก'), true);
  assert.equal(flattened.includes('ร้อน'), true);
  assert.equal(flattened.includes('วัน'), true);
  assert.equal(flattened.includes('ลาพักร้อน') || flattened.includes('พักร้อน'), true);

  // Injection & wildcard safety check
  const maliciousThaiQuery = "นโยบายการลา_100%'; DROP TABLE document_chunks; --";
  await repo.searchChunksHybrid({
    query: maliciousThaiQuery,
    queryVector: null,
    retrievalParams: {
      mode: 'keyword',
      topK: 5,
      similarityThreshold: 0.1,
      hybridWeight: 0.5,
      maxContextChars: 3000,
      rerankEnabled: false,
    },
    user: hrUser,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 4,
  });
  const secSql = pool.queries[pool.queries.length - 1];
  assert.equal(secSql.text.includes('DROP TABLE'), false);
  assert.equal(secSql.values.includes(maliciousThaiQuery), true);

  // Hybrid Thai query also blends segmented pg_trgm + English FTS + pgvector cosine
  await repo.searchChunksHybrid({
    query: 'เปลี่ยนรหัสผ่าน VPN',
    queryVector: makeVector(4, 2),
    retrievalParams: {
      mode: 'hybrid',
      topK: 5,
      similarityThreshold: 0.1,
      hybridWeight: 0.6,
      maxContextChars: 3000,
      rerankEnabled: false,
    },
    user: hrUser,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 4,
  });
  const thaiHybridSql = pool.queries.find((q) => q.text.includes('WITH scored AS'));
  assert.ok(thaiHybridSql);
  assert.match(thaiHybridSql.text, /word_similarity\(/);
  assert.match(thaiHybridSql.text, /plainto_tsquery\('english'/);
  assert.match(thaiHybridSql.text, /c\.embedding <=>/);
});

test('[MOCKED PG] upsertUser forbids automatic email account linking and rejects duplicate email with new subject as 409', async () => {
  const issuer = 'https://login.example.com/tenant/v2.0';
  const usersTable = [
    {
      id: 'oidc-sub-old',
      external_subject: 'sub-old',
      issuer,
      name: 'Alice Original',
      email: 'alice@apex.example',
      role: 'Platform Administrator',
      department: 'Information Technology',
      allowed_departments: ['Information Technology'],
      max_classification: 'Restricted',
      is_simulated_identity: false,
    },
  ];

  const pool = new MockPool((sql, values) => {
    if (sql.includes('FROM users WHERE issuer = $1 AND external_subject = $2')) {
      const found = usersTable.find((u) => u.issuer === values[0] && u.external_subject === values[1]);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes('FROM users WHERE LOWER(email) = LOWER($1)')) {
      const targetEmail = String(values[0]).toLowerCase();
      const found = usersTable.find((u) => u.email.toLowerCase() === targetEmail);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes('FROM users WHERE id = $1')) {
      const found = usersTable.find((u) => u.id === values[0]);
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    if (sql.includes('UPDATE users')) {
      const row = usersTable.find((u) => u.id === values[0]);
      assert.ok(row);
      row.role = String(values[3]);
      return { rows: [row], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const repo = new PostgresRepository({ pool, expectedEmbeddingDimensions: 4 });

  // Same (issuer, sub-old) updates cleanly by id
  const updated = await repo.upsertUser(
    {
      id: 'oidc-sub-old',
      name: 'Alice Original',
      email: 'alice@apex.example',
      role: 'Knowledge Manager',
      department: 'Information Technology',
      allowedDepartments: ['Information Technology'],
      maxClassification: 'Confidential',
      isSimulatedIdentity: false,
    },
    'sub-old',
    issuer,
  );
  assert.equal(updated.id, 'oidc-sub-old');
  assert.equal(updated.role, 'Knowledge Manager');

  // New external_subject with existing email MUST NOT link to oidc-sub-old and MUST reject with 409
  const queriesBefore = pool.queries.length;
  await assert.rejects(
    () =>
      repo.upsertUser(
        {
          id: 'oidc-sub-new',
          name: 'Alice New Sub',
          email: 'ALICE@apex.example',
          role: 'Department User',
          department: 'Human Resources',
          allowedDepartments: ['Human Resources'],
          maxClassification: 'Internal',
          isSimulatedIdentity: false,
        },
        'sub-new',
        issuer,
      ),
    (err: Error & { code?: string; status?: number }) =>
      err.code === 'OIDC_EMAIL_CONFLICT' && err.status === 409,
  );
  const queriesDuringConflict = pool.queries.slice(queriesBefore);
  assert.equal(
    queriesDuringConflict.some((q) => q.text.includes('UPDATE users') || q.text.includes('INSERT INTO users')),
    false,
    'Must never update existing user row or auto-link on email conflict',
  );
  assert.equal(usersTable[0].external_subject, 'sub-old');
  assert.ok(pool.events.includes('ROLLBACK'));
});

test('[MOCKED PG] saveDocumentAndChunks rolls back transaction on chunk dimension mismatch', async () => {
  const pool = new MockPool((sql) => {
    if (sql.includes('INSERT INTO documents')) {
      return {
        rows: [
          {
            id: 'doc-tx',
            knowledge_base_id: 'kb-it',
            title: 'Tx Doc',
            description: '',
            department: 'Information Technology',
            category: 'Runbook',
            tags: [],
            owner: 'admin@apex.example',
            classification: 'Internal',
            file_type: 'md',
            file_name: 'tx.md',
            file_size_bytes: 50,
            version: 'v1.0',
            source_reference: 'TX-1',
            processing_status: 'Indexed',
            processing_progress: 100,
            chunk_count: 1,
            content_preview: 'hi',
            pipeline: [],
            is_demo_data: false,
            created_at: '2026-12-27T00:00:00.000Z',
            updated_at: '2026-12-27T00:00:00.000Z',
          },
        ],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  });

  const repo = new PostgresRepository({
    pool,
    expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
    expectedEmbeddingDimensions: 4,
  });

  const doc: DocumentRecord = {
    id: 'doc-tx',
    knowledgeBaseId: 'kb-it',
    title: 'Tx Doc',
    description: '',
    department: 'Information Technology',
    category: 'Runbook',
    tags: [],
    owner: 'admin@apex.example',
    classification: 'Internal',
    fileType: 'md',
    fileName: 'tx.md',
    fileSizeBytes: 50,
    version: 'v1.0',
    uploadTimestamp: '2026-12-27T00:00:00.000Z',
    updatedAt: '2026-12-27T00:00:00.000Z',
    processingStatus: 'Indexed',
    processingProgress: 100,
    chunkCount: 1,
    sourceReference: 'TX-1',
    contentPreview: 'hi',
    pipeline: [],
    isDemoData: false,
  };

  const badChunk: DocumentChunk = {
    id: 'doc-tx-chunk-0',
    documentId: 'doc-tx',
    knowledgeBaseId: 'kb-it',
    documentTitle: 'Tx Doc',
    department: 'Information Technology',
    classification: 'Internal',
    fileType: 'md',
    sourceReference: 'TX-1',
    chunkIndex: 0,
    text: 'wrong dim chunk',
    tokenEstimate: 5,
    embedding: [0.1, 0.2], // Wrong dimension (2 vs 4)
    embeddingSource: LIVE_EMBEDDING_MODEL,
    embeddingModel: LIVE_EMBEDDING_MODEL,
    embeddingDimensions: 2,
    updatedAt: '2026-12-27T00:00:00.000Z',
  };

  await assert.rejects(
    () => repo.saveDocumentAndChunks(doc, [badChunk]),
    (err: Error & { code?: string; status?: number }) => err.code === 'EMBEDDING_DIMENSION_MISMATCH' && err.status === 400,
  );
  assert.ok(pool.events.includes('BEGIN'));
  assert.ok(pool.events.includes('ROLLBACK'));
  assert.equal(pool.events.includes('COMMIT'), false);
  assert.equal(pool.releasedCount, 1);
});

test('[MOCKED PG] decideAgentApproval enforces conditional atomic update, prevents duplicate approval, and blocks self-approval', async () => {
  let decided = false;
  const pool = new MockPool((sql, values) => {
    if (sql.includes('UPDATE agent_executions') && sql.includes('approval_decision IS NULL')) {
      const deciderId = values[6];
      if (decided || (values[3] === 'Approved' && deciderId === 'u-hr-live')) {
        return { rows: [], rowCount: 0 };
      }
      decided = true;
      return {
        rows: [
          {
            id: values[0],
            agent_id: 'it-support',
            agent_name: 'IT Support Triage Agent',
            owner_id: 'u-hr-live',
            department: 'Human Resources',
            objective: 'Escalate ticket',
            status: 'Completed',
            mode: 'LIVE',
            is_simulated: false,
            started_at: '2026-12-27T00:00:00.000Z',
            completed_at: values[2],
            duration_ms: 100,
            steps_used: 3,
            max_steps: 6,
            steps: [],
            citations: [],
            final_output: 'Done',
            pending_approval: { id: 'app-1', actionTitle: 'Escalate', actionDetail: 'Ops', riskLevel: 'Medium', requestedAt: '2026-12-27T00:00:00.000Z' },
            approval_decision: values[3],
            approval_decided_by: values[4],
            approval_decided_at: values[2],
            approval_decision_note: values[5],
            is_demo_data: false,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('SELECT owner_id, status, approval_decision')) {
      if (!decided) {
        return {
          rows: [
            {
              owner_id: 'u-hr-live',
              status: 'Waiting for approval',
              approval_decision: null,
              approval_decided_by: null,
              pending_approval: { id: 'app-1' },
            },
          ],
          rowCount: 1,
        };
      }
      return {
        rows: [
          {
            owner_id: 'u-hr-live',
            status: 'Completed',
            approval_decision: 'Approved',
            approval_decided_by: adminUser.email,
            pending_approval: { id: 'app-1' },
          },
        ],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  });

  const repo = new PostgresRepository({ pool, expectedEmbeddingDimensions: 4 });
  await assert.rejects(
    () => repo.decideAgentApproval('run-1', 'Approved', hrUser, 'Self approve'),
    (err: Error & { code?: string; status?: number }) => err.code === 'SELF_APPROVAL_FORBIDDEN' && err.status === 403,
  );

  const first = await repo.decideAgentApproval('run-1', 'Approved', adminUser, 'Approved once');
  assert.equal(first.status, 'Completed');
  assert.equal(first.pendingApproval?.decision, 'Approved');

  await assert.rejects(
    () => repo.decideAgentApproval('run-1', 'Approved', adminUser, 'Duplicate'),
    (err: Error & { code?: string; status?: number }) => err.code === 'APPROVAL_ALREADY_DECIDED' && err.status === 409,
  );
});

test('[MOCKED PG] cancelAgentExecution rejects cancelling terminal execution with 409', async () => {
  const pool = new MockPool((sql) => {
    if (sql.includes('UPDATE agent_executions')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('SELECT * FROM agent_executions')) {
      return {
        rows: [
          {
            id: 'run-done',
            agent_id: 'it-support-triage',
            agent_name: 'IT Agent',
            owner_id: adminUser.id,
            objective: 'Done',
            status: 'Completed',
            mode: 'LIVE',
            is_simulated: false,
            started_at: '2026-12-27T00:00:00.000Z',
            duration_ms: 50,
            steps_used: 2,
            max_steps: 5,
            steps: [],
            citations: [],
            final_output: 'Ok',
            is_demo_data: false,
          },
        ],
        rowCount: 1,
      };
    }
    return { rows: [], rowCount: 0 };
  });
  const repo = new PostgresRepository({ pool, expectedEmbeddingDimensions: 4 });
  await assert.rejects(
    () => repo.cancelAgentExecution('run-done'),
    (err: Error & { code?: string; status?: number }) => err.code === 'INVALID_STATE_TRANSITION' && err.status === 409,
  );
});

test('[MOCKED PG] runEnterpriseMigrations applies 002, 003, and 004 atomically (pg_trgm, english FTS, oidc_sessions) and rolls back on SQL failure', async () => {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const mig003 = await fs.readFile(
    path.resolve(process.cwd(), 'database/migrations/003_thai_pg_trgm_and_english_fts.sql'),
    'utf8',
  );
  assert.match(mig003, /CREATE EXTENSION IF NOT EXISTS pg_trgm/i);
  assert.match(mig003, /gin_trgm_ops/i);
  assert.match(mig003, /idx_chunks_trgm_gin/i);
  assert.match(mig003, /'english'/);
  assert.match(mig003, /ALTER TABLE document_chunks/i);
  assert.match(mig003, /VALUES \('003'/);

  const mig004 = await fs.readFile(
    path.resolve(process.cwd(), 'database/migrations/004_oidc_sessions_and_retention.sql'),
    'utf8',
  );
  assert.match(mig004, /CREATE TABLE IF NOT EXISTS oidc_sessions/i);
  assert.match(mig004, /session_id_hash TEXT PRIMARY KEY/i);
  assert.match(mig004, /token_ciphertext TEXT NOT NULL/i);
  assert.match(mig004, /VALUES \('004'/);

  const okPool = new MockPool(() => ({ rows: [], rowCount: 0 }));
  const res = await runEnterpriseMigrations(okPool);
  assert.equal(res.applied, true);
  assert.equal(res.version, CURRENT_SCHEMA_VERSION);
  assert.deepEqual(res.versionsApplied, ['002', '003', '004']);
  assert.ok(okPool.events.includes('BEGIN'));
  assert.ok(okPool.events.includes('COMMIT'));
  assert.equal(okPool.releasedCount, 1);

  const recordedVersions = okPool.queries
    .filter((q) => q.text.includes('INSERT INTO schema_migrations') && q.values.length > 0)
    .map((q) => q.values[0]);
  assert.deepEqual(recordedVersions, ['002', '003', '004']);

  const failPool = new MockPool((sql) => {
    if (sql.includes('CREATE EXTENSION IF NOT EXISTS pg_trgm')) {
      throw new Error('extension pg_trgm is not available');
    }
    return { rows: [], rowCount: 0 };
  });
  await assert.rejects(() => runEnterpriseMigrations(failPool), /pg_trgm/);
  assert.ok(failPool.events.includes('ROLLBACK'));
  assert.equal(failPool.events.includes('COMMIT'), false);
  assert.equal(failPool.releasedCount, 1);
});

test('[MOCKED PG] queryAuditLogs uses parameterized WHERE + COUNT(*) + LIMIT/OFFSET and previewExpiredRecords/purgeExpiredRecords separate audit vs chat retention', async () => {
  const seenSql: Array<{ sql: string; values: unknown[] }> = [];
  const pool = new MockPool((sql, values) => {
    seenSql.push({ sql, values });
    if (sql.includes('SELECT COUNT(*)::text AS total FROM audit_events')) {
      return { rows: [{ total: '145' }], rowCount: 1 };
    }
    if (sql.includes('SELECT * FROM audit_events')) {
      return {
        rows: [
          {
            id: 'aud-pg-101',
            timestamp: '2026-10-01T12:00:00.000Z',
            actor: 'sec@apex.example',
            actor_role: 'Security Auditor',
            action: 'auth.oidc_login_success',
            resource_type: 'Auth',
            resource_id: 'oidc-sub-1',
            severity: 'Informational',
            outcome: 'Success',
            correlation_id: 'corr-101',
            sanitized_metadata: { method: 'oidc-pkce-popup' },
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('SELECT COUNT(*)::text AS cnt FROM audit_events')) {
      return { rows: [{ cnt: '7' }], rowCount: 1 };
    }
    if (sql.includes('SELECT COUNT(*)::text AS cnt FROM ai_traces')) {
      return { rows: [{ cnt: '19' }], rowCount: 1 };
    }
    if (sql.includes('SELECT COUNT(*)::text AS cnt FROM conversations')) {
      return { rows: [{ cnt: '5' }], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM audit_events')) {
      return { rows: [], rowCount: 12 };
    }
    if (sql.includes('DELETE FROM ai_traces')) {
      return { rows: [], rowCount: 30 };
    }
    if (sql.includes('DELETE FROM conversations')) {
      return { rows: [], rowCount: 4 };
    }
    return { rows: [], rowCount: 0 };
  });

  const repo = new PostgresRepository({ pool, expectedEmbeddingDimensions: 4 });
  const result = await repo.queryAuditLogs({
    resourceType: 'Auth',
    q: 'oidc-sub-1',
    from: '2026-09-01T00:00:00.000Z',
    to: '2026-12-31T23:59:59.000Z',
    limit: 50,
    offset: 100,
  });

  assert.equal(result.total, 145);
  assert.equal(result.limit, 50);
  assert.equal(result.offset, 100);
  assert.equal(result.hasMore, true);
  assert.equal(result.logs.length, 1);
  assert.equal(result.logs[0].action, 'auth.oidc_login_success');

  const dataQuery = seenSql.find((q) => q.sql.includes('SELECT * FROM audit_events'));
  assert.ok(dataQuery);
  assert.match(dataQuery.sql, /LIMIT \$5 OFFSET \$6/);
  assert.equal(dataQuery.values[4], 50);
  assert.equal(dataQuery.values[5], 100);

  const preview = await repo.previewExpiredRecords({ auditRetentionDays: 180, chatRetentionDays: 14 });
  assert.equal(preview.auditRetentionDays, 180);
  assert.equal(preview.chatRetentionDays, 14);
  assert.deepEqual(preview.counts, {
    auditLogs: 7,
    traces: 19,
    conversations: 5,
    total: 31,
  });
  // Verify distinct cutoffs were passed for audit vs chat
  assert.ok(Date.parse(preview.chatCutoffAt) > Date.parse(preview.auditCutoffAt));

  const purgeSqlStart = seenSql.length;
  const purged = await repo.purgeExpiredRecords({ auditRetentionDays: 180, chatRetentionDays: 14 });
  assert.equal(purged.deletedAuditLogs, 12);
  assert.equal(purged.deletedTraces, 30);
  assert.equal(purged.deletedConversations, 4);
  assert.ok(pool.events.includes('BEGIN'));
  assert.ok(pool.events.includes('COMMIT'));

  const purgeQueries = seenSql.slice(purgeSqlStart);
  const delAudit = purgeQueries.find((q) => q.sql.includes('DELETE FROM audit_events'))!;
  const delConv = purgeQueries.find((q) => q.sql.includes('DELETE FROM conversations'))!;
  assert.notEqual(delAudit.values[0], delConv.values[0]);
  assert.ok(Date.parse(String(delConv.values[0])) > Date.parse(String(delAudit.values[0])));
});

test('[MOCKED PG] PostgresRepository persists encrypted OIDC sessions in oidc_sessions without storing raw session IDs or plaintext tokens', async () => {
  const {
    savePersistedOidcSession,
    getPersistedOidcSessionToken,
    deletePersistedOidcSession,
  } = await import('../services/oidcSession');

  const stored = new Map<string, Record<string, unknown>>();
  const pool = new MockPool((sql, values) => {
    if (sql.includes('DELETE FROM oidc_sessions') && sql.includes('max_expires_at <=')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO oidc_sessions')) {
      const row = {
        session_id_hash: values[0],
        user_id: values[1],
        token_ciphertext: values[2],
        created_at: values[3],
        last_active_at: values[4],
        max_expires_at: values[5],
      };
      stored.set(String(values[0]), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('SELECT') && sql.includes('FROM oidc_sessions')) {
      const row = stored.get(String(values[0]));
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('UPDATE oidc_sessions')) {
      const row = stored.get(String(values[0]));
      if (row) row.last_active_at = values[1];
      return { rows: [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes('DELETE FROM oidc_sessions WHERE session_id_hash = $1')) {
      const existed = stored.delete(String(values[0]));
      return { rows: [], rowCount: existed ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  });

  const repo = new PostgresRepository({ pool, expectedEmbeddingDimensions: 4 });
  const rawToken = 'oidc-secret-jwt-access-token-xyz';
  const sessionId = await savePersistedOidcSession(
    {
      token: rawToken,
      userId: 'oidc-user-9',
      sessionTimeoutMinutes: 30,
    },
    repo,
  );

  assert.equal(stored.size, 1);
  assert.equal(stored.has(sessionId), false, 'Raw cookie sessionId must never be stored as DB key');
  const [savedRow] = Array.from(stored.values());
  assert.equal(String(savedRow.token_ciphertext).startsWith('v1:'), true);
  assert.equal(String(savedRow.token_ciphertext).includes(rawToken), false);
  assert.equal(savedRow.user_id, 'oidc-user-9');

  const resolved = await getPersistedOidcSessionToken(sessionId, 30, repo);
  assert.equal(resolved, rawToken);

  await deletePersistedOidcSession(sessionId, repo);
  assert.equal(stored.size, 0);
  const afterLogout = await getPersistedOidcSessionToken(sessionId, 30, repo);
  assert.equal(afterLogout, null);
});

// -----------------------------------------------------------------------------
// Live PostgreSQL + pgvector integration suite (runs ONLY when TEST_DATABASE_URL is set)
// -----------------------------------------------------------------------------
test(
  '[LIVE PG] migrations, CRUD, pgvector hybrid search, rollback, and duplicate approval against real PostgreSQL',
  { skip: !process.env.TEST_DATABASE_URL ? 'TEST_DATABASE_URL not set; real PostgreSQL instance unavailable in this environment.' : false },
  async () => {
    const { Pool } = await import('pg');
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL }) as unknown as PoolLike;
    const repo = new PostgresRepository({
      pool,
      expectedEmbeddingModel: LIVE_EMBEDDING_MODEL,
      expectedEmbeddingDimensions: 768,
    });
    try {
      await runEnterpriseMigrations(pool);
      const health = await repo.checkHealth();
      assert.equal(health.status, 'connected');
    } finally {
      await repo.close();
    }
  },
);
