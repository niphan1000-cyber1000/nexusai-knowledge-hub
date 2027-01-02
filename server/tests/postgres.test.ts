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
  CURRENT_SCHEMA_VERSION,
  REQUIRED_SCHEMA_INDEXES,
  REQUIRED_SCHEMA_TABLES,
  REQUIRED_SCHEMA_VERSIONS,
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

test('[MOCKED PG] checkHealth verifies SELECT 1, extensions, tables, migrations 004/005, required indexes, and non-null embedding dimension', async () => {
  const buildHealthMock = (overrides: {
    extensions?: Array<{ extname: string; extversion: string }>;
    tables?: string[];
    indexes?: string[];
    migrations?: string[];
    formattedDim?: string | null;
  }) =>
    new MockPool((sql) => {
      if (sql.includes('SELECT 1')) return { rows: [{ ok: 1 }], rowCount: 1 };
      if (sql.includes('pg_extension')) {
        const rows = overrides.extensions ?? [
          { extname: 'vector', extversion: '0.7.4' },
          { extname: 'pg_trgm', extversion: '1.6' },
        ];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('information_schema.tables')) {
        const list = overrides.tables ?? REQUIRED_SCHEMA_TABLES;
        return { rows: list.map((t) => ({ table_name: t })), rowCount: list.length };
      }
      if (sql.includes('pg_indexes')) {
        const list = overrides.indexes ?? REQUIRED_SCHEMA_INDEXES;
        return { rows: list.map((i) => ({ indexname: i })), rowCount: list.length };
      }
      if (sql.includes('schema_migrations')) {
        const list = overrides.migrations ?? REQUIRED_SCHEMA_VERSIONS;
        return { rows: list.map((v) => ({ version: v })), rowCount: list.length };
      }
      if (sql.includes('format_type')) {
        if (overrides.formattedDim === null) return { rows: [], rowCount: 0 };
        return { rows: [{ formatted: overrides.formattedDim ?? 'vector(768)' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });

  // 1. Unreachable
  const downPool = new MockPool(() => {
    throw new Error('ECONNREFUSED');
  });
  const downRepo = new PostgresRepository({ pool: downPool, expectedEmbeddingDimensions: 768 });
  const downHealth = await downRepo.checkHealth();
  assert.equal(downHealth.status, 'unavailable');
  assert.equal(downRepo.isConnected(), false);

  // 2. Missing pgvector extension
  const noExtRepo = new PostgresRepository({ pool: buildHealthMock({ extensions: [] }), expectedEmbeddingDimensions: 768 });
  const noExtHealth = await noExtRepo.checkHealth();
  assert.equal(noExtHealth.status, 'degraded');
  assert.equal(noExtRepo.isConnected(), false);
  assert.match(noExtHealth.label, /pgvector/i);

  // 3. Missing required tables
  const missingTablesRepo = new PostgresRepository({ pool: buildHealthMock({ tables: ['users'] }), expectedEmbeddingDimensions: 768 });
  const missingTablesHealth = await missingTablesRepo.checkHealth();
  assert.equal(missingTablesHealth.status, 'degraded');
  assert.equal(missingTablesRepo.isConnected(), false);
  assert.match(missingTablesHealth.label, /Migration Required/i);

  // 4. Missing pg_trgm extension
  const noTrgmRepo = new PostgresRepository({
    pool: buildHealthMock({ extensions: [{ extname: 'vector', extversion: '0.7.4' }] }),
    expectedEmbeddingDimensions: 768,
  });
  const noTrgmHealth = await noTrgmRepo.checkHealth();
  assert.equal(noTrgmHealth.status, 'degraded');
  assert.equal(noTrgmRepo.isConnected(), false);
  assert.match(noTrgmHealth.label, /pg_trgm/i);

  // 5. Missing migration 004
  const missing004Repo = new PostgresRepository({
    pool: buildHealthMock({ migrations: ['002', '003'] }),
    expectedEmbeddingDimensions: 768,
  });
  const missing004Health = await missing004Repo.checkHealth();
  assert.equal(missing004Health.status, 'degraded');
  assert.equal(missing004Repo.isConnected(), false);
  assert.match(missing004Health.label, /Migration Required|Migration Version Missing/i);
  assert.match(missing004Health.detail, /004/);

  // 6. Missing migration 005
  const missing005Repo = new PostgresRepository({
    pool: buildHealthMock({ migrations: ['002', '003', '004'] }),
    expectedEmbeddingDimensions: 768,
  });
  const missing005Health = await missing005Repo.checkHealth();
  assert.equal(missing005Health.status, 'degraded');
  assert.equal(missing005Repo.isConnected(), false);
  assert.match(missing005Health.label, /Migration Required|Migration Version Missing/i);
  assert.match(missing005Health.detail, /005/);

  // 7. Missing required indexes
  const missingIdxRepo = new PostgresRepository({
    pool: buildHealthMock({ indexes: ['idx_chunks_embedding_hnsw'] }),
    expectedEmbeddingDimensions: 768,
  });
  const missingIdxHealth = await missingIdxRepo.checkHealth();
  assert.equal(missingIdxHealth.status, 'degraded');
  assert.equal(missingIdxRepo.isConnected(), false);
  assert.match(missingIdxHealth.label, /Index/i);

  // 8. Null / unreadable embedding dimension
  const nullDimRepo = new PostgresRepository({
    pool: buildHealthMock({ formattedDim: null }),
    expectedEmbeddingDimensions: 768,
  });
  const nullDimHealth = await nullDimRepo.checkHealth();
  assert.equal(nullDimHealth.status, 'degraded');
  assert.equal(nullDimRepo.isConnected(), false);
  assert.match(nullDimHealth.label, /Dimension/i);

  // 9. Dimension mismatch
  const dimMismatchRepo = new PostgresRepository({
    pool: buildHealthMock({ formattedDim: 'vector(1536)' }),
    expectedEmbeddingDimensions: 768,
  });
  const dimMismatchHealth = await dimMismatchRepo.checkHealth();
  assert.equal(dimMismatchHealth.status, 'degraded');
  assert.equal(dimMismatchRepo.isConnected(), false);
  assert.match(dimMismatchHealth.label, /Dimension Mismatch/i);

  // 10. Healthy only when every check passes
  const okRepo = new PostgresRepository({ pool: buildHealthMock({}), expectedEmbeddingDimensions: 768 });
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

test('[MOCKED PG] runEnterpriseMigrations applies 002, 003, 004, and 005 atomically and rolls back on SQL failure', async () => {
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

  const mig005 = await fs.readFile(
    path.resolve(process.cwd(), 'database/migrations/005_oauth_pending_states_and_agent_lifecycle.sql'),
    'utf8',
  );
  assert.match(mig005, /CREATE TABLE IF NOT EXISTS oauth_pending_states/i);
  assert.match(mig005, /state_hash TEXT PRIMARY KEY/i);
  assert.match(mig005, /code_verifier_ciphertext TEXT NOT NULL/i);
  assert.match(mig005, /failure_reason TEXT/i);
  assert.match(mig005, /VALUES \('005'/);

  const okPool = new MockPool(() => ({ rows: [], rowCount: 0 }));
  const res = await runEnterpriseMigrations(okPool);
  assert.equal(res.applied, true);
  assert.equal(res.version, CURRENT_SCHEMA_VERSION);
  assert.deepEqual(res.versionsApplied, ['002', '003', '004', '005', '006']);
  assert.ok(okPool.events.includes('BEGIN'));
  assert.ok(okPool.events.includes('COMMIT'));
  assert.equal(okPool.releasedCount, 1);

  const recordedVersions = okPool.queries
    .filter((q) => q.text.includes('INSERT INTO schema_migrations') && q.values.length > 0)
    .map((q) => q.values[0]);
  assert.deepEqual(recordedVersions, ['002', '003', '004', '005', '006']);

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

test('[MOCKED PG] PostgresRepository persists encrypted single-use OAuth pending state in oauth_pending_states', async () => {
  const {
    createPersistedOAuthState,
    consumePersistedOAuthState,
  } = await import('../services/oidcSession');

  const states = new Map<string, Record<string, unknown>>();
  const pool = new MockPool((sql, values) => {
    if (sql.includes('DELETE FROM oauth_pending_states WHERE expires_at <=')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INSERT INTO oauth_pending_states')) {
      const row = {
        state_hash: values[0],
        nonce_hash: values[1],
        code_verifier_ciphertext: values[2],
        oidc_nonce: values[3],
        redirect_uri: values[4],
        expires_at: values[5],
        created_at: values[6] ?? new Date().toISOString(),
      };
      states.set(String(values[0]), row);
      return { rows: [row], rowCount: 1 };
    }
    if (sql.includes('DELETE FROM oauth_pending_states') && sql.includes('WHERE state_hash = $1')) {
      const key = String(values[0]);
      const row = states.get(key);
      if (!row) return { rows: [], rowCount: 0 };
      states.delete(key);
      return { rows: [row], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const repo = new PostgresRepository({ pool, expectedEmbeddingDimensions: 4 });
  const secret = 'test-distributed-oidc-session-secret-32-chars!!';
  const created = await createPersistedOAuthState(
    {
      redirectUri: 'https://nexus.example.com/auth/callback',
      secretOverride: secret,
      requireExplicitSecret: true,
    },
    repo,
  );

  assert.equal(states.size, 1);
  assert.equal(states.has(created.state), false, 'Raw state must be hashed in DB');
  const [row] = Array.from(states.values());
  assert.equal(String(row.code_verifier_ciphertext).includes(created.codeVerifier), false);
  assert.ok(typeof row.created_at === 'string' && !Number.isNaN(Date.parse(row.created_at)), 'created_at must be a non-null valid ISO timestamp');

  const consumed = await consumePersistedOAuthState(
    {
      incomingState: created.state,
      cookieNonce: created.nonce,
      secretOverride: secret,
      requireExplicitSecret: true,
    },
    repo,
  );
  assert.ok(consumed);
  assert.equal(consumed.codeVerifier, created.codeVerifier);
  assert.equal(consumed.redirectUri, 'https://nexus.example.com/auth/callback');
  assert.equal(states.size, 0);

  // Replay attempt must return null (single-use atomic DELETE RETURNING)
  const replay = await consumePersistedOAuthState(
    {
      incomingState: created.state,
      cookieNonce: created.nonce,
      secretOverride: secret,
      requireExplicitSecret: true,
    },
    repo,
  );
  assert.equal(replay, null);
});

test('[MOCKED PG] Phase 3 Part B SQL contracts omit raw_text/evidence_redacted/heavy agent columns, enforce INNER JOINs, and sort deterministically', async () => {
  const { buildAuthorizationScope } = await import('../core/security');
  const pool = new MockPool((sql) => {
    if (sql.includes("status = 'Waiting for approval'") && sql.includes('COUNT(*)::int AS total')) {
      return { rows: [{ total: 2 }], rowCount: 1 };
    }
    if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 1 }], rowCount: 1 };
    if (sql.includes('GROUP BY d.knowledge_base_id')) {
      return {
        rows: [{ knowledge_base_id: 'kb-hr', document_count: 3, chunk_count: 12, failed_documents: 1 }],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM knowledge_bases kb') && sql.includes('LEFT JOIN documents d')) {
      return { rows: [], rowCount: 0 };
    }
    if (sql.includes('INNER JOIN citations ci')) {
      return {
        rows: [{ conversation_id: 'c-1', referenced_document_ids: ['doc-1'], has_invalid_citation_doc_id: true }],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM conversations c')) {
      return {
        rows: [
          {
            id: 'c-1',
            title: 'Conv 1',
            owner_id: hrUser.id,
            knowledge_base_id: 'kb-hr',
            department_filter: 'All',
            model: 'gemini-helium',
            created_at: '2026-12-28T00:00:00.000Z',
            updated_at: '2026-12-28T00:00:00.000Z',
            is_demo_data: false,
            message_count: 2,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM agent_executions a')) {
      return {
        rows: [
          {
            id: 'run-1',
            agent_id: 'it-support',
            agent_name: 'Agent',
            owner_id: hrUser.id,
            department: 'Human Resources',
            objective: 'Obj',
            status: 'Waiting for approval',
            mode: 'LIVE',
            is_simulated: false,
            started_at: '2026-12-28T00:00:00.000Z',
            completed_at: null,
            duration_ms: 10,
            steps_used: 1,
            max_steps: 5,
            target_document_id: 'doc-1',
            pending_approval_status: 'Pending',
            referenced_document_ids: ['doc-1'],
            is_demo_data: false,
          },
        ],
        rowCount: 1,
      };
    }
    if (sql.includes('FROM documents d')) return { rows: [], rowCount: 0 };
    if (sql.includes('FROM documents WHERE')) return { rows: [], rowCount: 0 };
    if (sql.includes('SELECT COUNT(*)::int AS cnt')) return { rows: [{ cnt: 2 }], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  });

  const repo = new PostgresRepository({ pool, expectedEmbeddingDimensions: 4 });
  const scope = buildAuthorizationScope(hrUser);

  // 1. Empty docIds short-circuits with zero DB queries
  const beforeEmpty = pool.queries.length;
  const emptyMaps = await repo.getAuthorizationMapsByDocumentIds([]);
  assert.equal(pool.queries.length, beforeEmpty);
  assert.equal(emptyMaps.docMap.size, 0);
  assert.equal(emptyMaps.kbMap.size, 0);

  // 2. Non-empty docIds omits raw_text and uses parameterized ANY($1::text[])
  await repo.getAuthorizationMapsByDocumentIds(['doc-1', 'doc-1', 'doc-2']);
  const docMapQuery = pool.queries[pool.queries.length - 1];
  assert.equal(/\braw_text\b/i.test(docMapQuery.text), false);
  assert.match(docMapQuery.text, /ANY\(\$1::text\[\]\)/);
  assert.deepEqual(docMapQuery.values[0], ['doc-1', 'doc-2']);

  // 3. Knowledge bases LEFT JOIN keeps auth predicates in ON clause and sorts deterministically
  await repo.listAuthorizedKnowledgeBases(scope);
  const kbQuery = pool.queries[pool.queries.length - 1];
  assert.match(kbQuery.text, /LEFT JOIN documents d/i);
  assert.match(kbQuery.text, /ORDER BY kb\.updated_at DESC, kb\.id DESC/i);
  assert.equal(/\braw_text\b/i.test(kbQuery.text), false);

  // 4. Documents page uses INNER JOIN knowledge_bases (fail-closed), no raw_text, deterministic ORDER BY, ESCAPE '\'
  await repo.listAuthorizedDocumentsPage(scope, { q: '100%_test', classification: 'Internal' }, { limit: 10, offset: 20 });
  const docQueries = pool.queries.slice(-2);
  for (const q of docQueries) {
    assert.match(q.text, /INNER JOIN knowledge_bases kb/i);
    assert.equal(/\braw_text\b/i.test(q.text), false);
    assert.match(q.text, /ESCAPE '\\'/);
  }
  const docDataQuery = docQueries.find((q) => q.text.includes('ORDER BY'));
  assert.ok(docDataQuery);
  assert.match(docDataQuery.text, /ORDER BY d\.updated_at DESC, d\.id DESC/i);
  assert.match(docDataQuery.text, /LIMIT \$\d+ OFFSET \$\d+/i);

  // 5. Document stats uses INNER JOIN knowledge_bases and GROUP BY
  const stats = await repo.getAuthorizedDocumentStats(scope);
  assert.equal(stats.totalDocuments, 3);
  assert.equal(stats.indexedChunks, 12);
  assert.equal(stats.failedDocuments, 1);
  assert.deepEqual(stats.byKnowledgeBase['kb-hr'], { documentCount: 3, chunkCount: 12 });
  const statsQuery = pool.queries[pool.queries.length - 1];
  assert.match(statsQuery.text, /INNER JOIN knowledge_bases kb/i);
  assert.equal(/\braw_text\b/i.test(statsQuery.text), false);

  // 6. Conversations page uses INNER JOIN citations (never LEFT JOIN), no evidence_redacted, deterministic ORDER BY
  const convPage = await repo.listAuthorizedConversationsPage(scope, { limit: 5, offset: 0 });
  assert.equal(convPage.items.length, 1);
  assert.equal(convPage.items[0].hasInvalidCitationDocId, true);
  assert.deepEqual(convPage.items[0].referencedDocumentIds, ['doc-1']);
  const convQueries = pool.queries.slice(-3);
  assert.ok(convQueries.some((q) => /ORDER BY c\.updated_at DESC, c\.id DESC/i.test(q.text)));
  const citQuery = convQueries.find((q) => q.text.includes('citations ci'));
  assert.ok(citQuery);
  assert.match(citQuery.text, /INNER JOIN citations ci/i);
  assert.equal(/LEFT JOIN citations/i.test(citQuery.text), false);
  assert.equal(/evidence_redacted/i.test(citQuery.text), false);

  // 7. Agent executions summary omits steps, final_output, full citations & pending_approval body
  const agentPage = await repo.listAuthorizedAgentExecutionsPage(scope, { limit: 4, offset: 0 });
  assert.equal(agentPage.items.length, 1);
  assert.deepEqual(agentPage.items[0].referencedDocumentIds, ['doc-1']);
  const agentDataQuery = pool.queries.slice(-2).find((q) => q.text.includes('ORDER BY'));
  assert.ok(agentDataQuery);
  assert.match(agentDataQuery.text, /ORDER BY a\.started_at DESC, a\.id DESC/i);
  const selectClause = agentDataQuery.text.split(/FROM agent_executions/i)[0];
  const topLevelSelect = selectClause
    .replace(/ARRAY\([\s\S]*?\)\s*AS\s+referenced_document_ids/i, '')
    .replace(/CASE[\s\S]*?END\s*AS\s+pending_approval_status/i, '');
  assert.equal(/\ba\.steps\b/i.test(selectClause), false);
  assert.equal(/\ba\.final_output\b/i.test(selectClause), false);
  assert.equal(/\ba\.citations\b/i.test(topLevelSelect), false);
  assert.equal(/\ba\.pending_approval\b/i.test(topLevelSelect), false);
  assert.match(selectClause, /referenced_document_ids/i);
  assert.match(selectClause, /pending_approval_status/i);

  // 8. Approval count, listPendingAgentApprovals (ALL undecided + LIMIT decided), and listDocumentAuthSummaries (no raw_text)
  const waitingCount = await repo.countWaitingAgentApprovals(scope);
  assert.equal(waitingCount, 2);
  await repo.listPendingAgentApprovals(100);
  const pendingQuery = pool.queries[pool.queries.length - 1];
  assert.match(pendingQuery.text, /pending_approval IS NOT NULL/i);
  assert.match(pendingQuery.text, /UNION ALL/i);
  assert.match(pendingQuery.text, /approval_decision IS NULL/i);
  assert.match(pendingQuery.text, /pending_approval->>'decision' IS NULL/i);
  assert.match(pendingQuery.text, /LIMIT \$1/i);
  assert.equal(pendingQuery.values[0], 100);

  await repo.listDocumentAuthSummaries();
  const docAuthQuery = pool.queries[pool.queries.length - 1];
  assert.equal(/\braw_text\b/i.test(docAuthQuery.text), false);
  assert.equal(/SELECT \*/i.test(docAuthQuery.text), false);
  assert.match(docAuthQuery.text, /SELECT id, knowledge_base_id, title, department, classification/i);
});

